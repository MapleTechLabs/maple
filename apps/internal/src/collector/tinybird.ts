/**
 * Tinybird's SQL API over Effect `HttpClient`. Transient failures (408, 429, 5xx, transport, an
 * attempt past its timeout) are retried with backoff; anything else fails at once. Rows are
 * returned undecoded.
 */
import { Duration, Effect, Redacted, Schedule, Schema, String as Str } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"

export class TinybirdError extends Schema.TaggedError<TinybirdError>()("@maple/internal/TinybirdError", {
	message: Schema.String,
	status: Schema.NullOr(Schema.Number),
	retryable: Schema.Boolean,
}) {}

export interface TinybirdTarget {
	readonly host: string
	readonly token: Redacted.Redacted
}

export interface TinybirdQueryOptions {
	/** First retry delay; doubles after each attempt. */
	readonly retryBase?: Duration.Input | undefined
	readonly retries?: number
	/** Per attempt, inside the retry. */
	readonly attemptTimeout?: Duration.Input | undefined
	/** Span attributes describing what the query collects. */
	readonly attributes?: Record<string, string | number>
}

const JsonResult = Schema.Struct({ data: Schema.Array(Schema.Unknown) })
const decodeResult = Schema.decodeUnknownEffect(JsonResult)

/** One attempt: a stalled query must not hold a fire until the runtime kills it. */
export const ATTEMPT_TIMEOUT: Duration.Input = "30 seconds"

const isTransient = (status: number): boolean => status === 408 || status === 429 || status >= 500

const trimHost = (host: string): string => (Str.endsWith("/")(host) ? Str.slice(0, -1)(host) : host)

const snippet = (text: string): string => Str.slice(0, 300)(text)

const attempt = (target: TinybirdTarget, sql: string) =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient
		const request = HttpClientRequest.post(`${trimHost(target.host)}/v0/sql`).pipe(
			HttpClientRequest.bearerToken(target.token),
			HttpClientRequest.bodyUrlParams({ q: `${sql} FORMAT JSON` }),
		)
		const response = yield* client
			.execute(request)
			.pipe(
				Effect.mapError(
					(error) => new TinybirdError({ message: error.message, status: null, retryable: true }),
				),
			)
		yield* Effect.annotateCurrentSpan({ "http.response.status_code": response.status })
		if (response.status !== 200) {
			const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""))
			return yield* new TinybirdError({
				message: `Tinybird answered ${response.status}: ${snippet(body)}`,
				status: response.status,
				retryable: isTransient(response.status),
			})
		}
		const json = yield* response.json.pipe(
			Effect.mapError(
				(error) => new TinybirdError({ message: error.message, status: 200, retryable: false }),
			),
		)
		const decoded = yield* decodeResult(json).pipe(
			Effect.mapError(
				(error) => new TinybirdError({ message: error.message, status: 200, retryable: false }),
			),
		)
		return decoded.data
	})

/** Run one SQL query (without `FORMAT`) and return its JSON rows. */
export const tinybirdQuery = (
	target: TinybirdTarget,
	sql: string,
	options?: TinybirdQueryOptions,
): Effect.Effect<ReadonlyArray<unknown>, TinybirdError, HttpClient.HttpClient> =>
	attempt(target, sql).pipe(
		Effect.timeoutOrElse({
			duration: options?.attemptTimeout ?? ATTEMPT_TIMEOUT,
			orElse: () =>
				Effect.fail(
					new TinybirdError({
						message: "Tinybird did not answer before the attempt timeout",
						status: null,
						retryable: true,
					}),
				),
		}),
		Effect.retry({
			schedule: Schedule.exponential(options?.retryBase ?? "1 second"),
			times: options?.retries ?? 2,
			while: (error: TinybirdError) => error.retryable,
		}),
		Effect.tap((rows) => Effect.annotateCurrentSpan({ "maple.internal.rows": rows.length })),
		Effect.withSpan("internal.tinybird.query", {
			kind: "client",
			attributes: {
				"db.system.name": "clickhouse",
				"server.address": Str.replace(/^https?:\/\//, "")(trimHost(target.host)),
				...options?.attributes,
			},
		}),
	)
