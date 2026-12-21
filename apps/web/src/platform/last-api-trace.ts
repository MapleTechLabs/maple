/**
 * Records the most recent API request's W3C trace ID, endpoint path, duration and status so the
 * command palette can jump straight to its trace (`PRODUCT.md` Principle 5).
 *
 * Scoped per active organization: switching orgs or signing out clears the held trace and bumps a
 * scope generation so in-flight responses from a previous org never write into the next one.
 */
import { Clock, Context, Effect, Number as Num, Option, Queue, Schema, Stream, String as Str } from "effect"
import { type Headers, HttpClient, HttpClientError, HttpTraceContext } from "effect/http"
import { apiBaseUrl } from "./api-base-url"

const ZERO_TRACE_ID = "00000000000000000000000000000000"
const W3C_TRACE_ID = /^[0-9a-f]{32}$/u

export const LastApiTrace = Schema.Struct({
	traceId: Schema.String,
	method: Schema.String,
	path: Schema.String,
	durationMs: Schema.Number,
	status: Schema.NullOr(Schema.Number),
})
export type LastApiTrace = typeof LastApiTrace.Type

/**
 * Set to `false` on background or palette-owned requests whose trace should not overwrite the
 * page's last API request.
 */
export const RecordLastApiTrace = Context.Reference<boolean>("@maple/web/RecordLastApiTrace", {
	defaultValue: () => true,
})

type Listener = (trace: LastApiTrace | null) => void

let activeOrgId: string | null = null
let scopeVersion = 0
let latest: LastApiTrace | null = null
const listeners = new Set<Listener>()

const notify = (trace: LastApiTrace | null): void => {
	listeners.forEach((listener) => listener(trace))
}

const normalizeTraceId = (raw: string | undefined): Option.Option<string> => {
	if (raw === undefined) return Option.none()
	const normalized = Str.toLowerCase(Str.trim(raw))
	return W3C_TRACE_ID.test(normalized) && normalized !== ZERO_TRACE_ID
		? Option.some(normalized)
		: Option.none()
}

/** Extracts a valid non-zero 32-hex W3C trace ID from `traceparent`/`b3` or `x-trace-id`. */
export const traceIdFromHeaders = (headers: Headers.Headers): Option.Option<string> =>
	Option.orElse(
		Option.flatMap(HttpTraceContext.fromHeaders(headers), (context) => normalizeTraceId(context.traceId)),
		() => normalizeTraceId(headers["x-trace-id"]),
	)

const parseUrl = Option.liftThrowable((raw: string) => new URL(raw, "http://maple.invalid"))

const basePathOf = (baseUrl: string): string =>
	Option.match(parseUrl(baseUrl), {
		onNone: () => "",
		onSome: (parsed) => {
			const trimmed = Str.replace(/\/+$/u, "")(parsed.pathname)
			return trimmed === "/" ? "" : trimmed
		},
	})

/**
 * The API endpoint path with the proxy prefix (`/_api`) stripped and query/hash removed so filters
 * or credentials in query parameters are never kept.
 */
export const apiPathOf = (url: string, baseUrl: string = apiBaseUrl): string =>
	Option.match(parseUrl(url), {
		onNone: () => "/",
		onSome: (parsed) => {
			const prefix = basePathOf(baseUrl)
			const pathname =
				prefix !== "" && (parsed.pathname === prefix || Str.startsWith(`${prefix}/`)(parsed.pathname))
					? Str.slice(prefix.length)(parsed.pathname)
					: parsed.pathname
			return pathname === "" ? "/" : pathname
		},
	})

/** The last API request trace recorded for the current org scope, or `null` if none. */
export const getLastApiTrace = (): LastApiTrace | null => latest

/**
 * Scopes trace capture to `orgId`. Moving to a different org clears any previous org's trace and
 * invalidates in-flight requests from before the switch.
 */
export const scopeLastApiTraceTo = (orgId: string): void => {
	if (activeOrgId === orgId) return
	activeOrgId = orgId
	scopeVersion = Num.increment(scopeVersion)
	latest = null
	notify(null)
}

/** Clears the held trace and org scope (sign-out or test reset). */
export const clearLastApiTrace = (): void => {
	activeOrgId = null
	scopeVersion = Num.increment(scopeVersion)
	latest = null
	notify(null)
}

const recordForScope = (expectedScope: number, trace: LastApiTrace): void => {
	if (scopeVersion !== expectedScope) return
	latest = trace
	notify(trace)
}

/** Emits the current trace for `orgId` and every subsequent change while subscribed. */
export const lastApiTraceStream = (orgId: string): Stream.Stream<LastApiTrace | null> =>
	Stream.callback<LastApiTrace | null>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				scopeLastApiTraceTo(orgId)
				const listener: Listener = (trace) => {
					Queue.offerUnsafe(queue, trace)
				}
				listeners.add(listener)
				Queue.offerUnsafe(queue, latest)
				return listener
			}),
			(listener) =>
				Effect.sync(() => {
					listeners.delete(listener)
				}),
		),
	)

const spanTraceId = Effect.map(Effect.option(Effect.currentSpan), (maybeSpan) =>
	Option.flatMap(maybeSpan, (span) => normalizeTraceId(span.traceId)),
)

const recordOutcome = (
	expectedScope: number,
	startedAtMs: number,
	method: string,
	path: string,
	status: number | null,
	preferredTraceId: Option.Option<string>,
): Effect.Effect<void> =>
	Effect.gen(function* () {
		const traceId = Option.isSome(preferredTraceId) ? preferredTraceId : yield* spanTraceId
		if (Option.isNone(traceId)) return
		const endedAtMs = yield* Clock.currentTimeMillis
		const durationMs = Num.ReducerMax.combine(0, Num.round(Num.subtract(endedAtMs, startedAtMs), 0))
		recordForScope(expectedScope, {
			traceId: traceId.value,
			method,
			path,
			durationMs,
			status,
		})
	})

/**
 * Wraps an `HttpClient` to record the latest API request's trace ID, path, duration and status
 * for requests targeting `baseUrl`.
 */
export const withLastApiTrace = <E, R>(
	client: HttpClient.HttpClient.With<E, R>,
	baseUrl: string = apiBaseUrl,
): HttpClient.HttpClient.With<E, R> =>
	HttpClient.transform(client, (effect, request) => {
		if (!Str.startsWith(baseUrl)(request.url)) return effect
		return Effect.gen(function* () {
			const shouldRecord = yield* RecordLastApiTrace
			if (!shouldRecord) return yield* effect
			const expectedScope = scopeVersion
			const startedAtMs = yield* Clock.currentTimeMillis
			const path = apiPathOf(request.url, baseUrl)
			return yield* effect.pipe(
				Effect.tap((response) =>
					recordOutcome(
						expectedScope,
						startedAtMs,
						request.method,
						path,
						response.status,
						Option.orElse(traceIdFromHeaders(response.headers), () =>
							traceIdFromHeaders(response.request.headers),
						),
					),
				),
				Effect.tapError((error) =>
					HttpClientError.isHttpClientError(error)
						? recordOutcome(
								expectedScope,
								startedAtMs,
								request.method,
								path,
								error.reason._tag === "StatusCodeError" ? error.reason.response.status : null,
								traceIdFromHeaders(error.request.headers),
							)
						: Effect.void,
				),
			)
		})
	})
