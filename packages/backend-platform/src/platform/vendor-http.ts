/**
 * One HTTP wrapper for every vendor API client: status classification, a timeout per attempt,
 * transient retries, `retry-after` on a 429, no redirects, paging, and a Client span that records
 * only the URL path. Each client maps {@link VendorHttpError} to its own errors through `toError`.
 */
import {
	Number as Num,
	Clock,
	Duration,
	Effect,
	Option,
	Redacted,
	Result,
	Schedule,
	Schema,
	Stream,
	type Tracer,
	String as Str,
} from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http"
import { parseDeltaSeconds, parseRetryAfterSeconds, VENDOR_TRANSIENT_RETRY } from "./vendor-retry"

export const VendorFailureKind = Schema.Literals([
	"unauthorized",
	"forbidden",
	"not_found",
	"rate_limited",
	"upstream",
	"timeout",
	"invalid_response",
])
export type VendorFailureKind = typeof VendorFailureKind.Type

/** Error bodies kept on a failure, for the client's own message. */
const MAX_ERROR_BODY_CHARS = 2000

export class VendorHttpError extends Schema.TaggedError<VendorHttpError>()(
	"@maple/backend/integrations/VendorHttpError",
	{
		message: Schema.String,
		kind: VendorFailureKind,
		peerService: Schema.String,
		/** What the caller was doing, e.g. `listing projects`. */
		operation: Schema.optionalKey(Schema.String),
		status: Schema.optionalKey(Schema.Number),
		retryAfterSeconds: Schema.optionalKey(Schema.Number),
		/** The answer's body, cut to {@link MAX_ERROR_BODY_CHARS} characters. */
		body: Schema.optionalKey(Schema.String),
		/** The vendor's own message, read from the whole body by the client's `detail`. */
		detail: Schema.optionalKey(Schema.String),
		/** A 3xx answer's `location`, which the kit never follows. */
		location: Schema.optionalKey(Schema.String),
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

/** A non-2xx answer as the classifier sees it. */
export interface VendorRefusal {
	readonly status: number
	readonly headers: Readonly<Record<string, string | undefined>>
	readonly body: string
}

export type VendorAuth = (request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.HttpClientRequest

export const bearer =
	(token: string | Redacted.Redacted): VendorAuth =>
	(request) =>
		HttpClientRequest.bearerToken(request, Redacted.isRedacted(token) ? Redacted.value(token) : token)

export const noAuth: VendorAuth = (request) => request

export interface VendorHttpOptions<E> {
	readonly httpClient: HttpClient.HttpClient
	/** The `peer.service` registry name, e.g. `vercel`. */
	readonly peerService: string
	readonly baseUrl: string
	readonly auth: VendorAuth
	/** Sent with every request, e.g. `accept`. */
	readonly headers?: Readonly<Record<string, string>>
	/** Overrides the default kind of a non-2xx answer; `undefined` keeps the default. */
	readonly classify?: (refusal: VendorRefusal) => VendorFailureKind | undefined
	readonly toError: (error: VendorHttpError) => E
	/** Reads the vendor's message from a refusal's whole body, before the body is cut. */
	readonly detail?: (body: string) => string | undefined
	/** Per attempt: the answer's headers and, for `json` and `text`, its whole body. */
	readonly timeout: Duration.Input
	/** Transient failures (5xx, transport, timeout); `false` turns retries off. */
	readonly retry?: Schedule.Schedule<unknown> | false
	/** The longest `retry-after` a request waits out before failing as `rate_limited`. */
	readonly maxRetryAfter?: Duration.Input
	/** False sends a rate-limited request only once, whatever its Retry-After (even 0). */
	readonly replayRateLimit?: boolean
	/** Also retry an answer that does not decode, for a vendor whose bodies are sometimes cut short. */
	readonly retryInvalidResponse?: boolean
	/** A header read when `retry-after` is absent, e.g. `x-ratelimit-reset`. */
	readonly rateLimitResetHeader?: string
	/** How `rateLimitResetHeader` counts: seconds from now (the default) or a Unix time in seconds. */
	readonly rateLimitResetFormat?: "delta-seconds" | "epoch-seconds"
}

export interface VendorRequest {
	readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
	/** Appended to the base URL; encode path segments yourself. */
	readonly path: string
	/** An array value repeats the parameter. */
	readonly query?: Readonly<Record<string, string | number | ReadonlyArray<string> | undefined>>
	/** Sent as JSON. */
	readonly body?: unknown
	/** Sent as `application/x-www-form-urlencoded`, in place of `body`. */
	readonly form?: Readonly<Record<string, string>>
	readonly headers?: Readonly<Record<string, string>>
	/** What the caller is doing, for the error message and the span. */
	readonly operation?: string
	/** Retry transient failures. Defaults to true for GET, PUT and DELETE. */
	readonly retry?: boolean
	/** Overrides the client's timeout for this request. */
	readonly timeout?: Duration.Input
}

export interface VendorPaging<S extends Schema.Top, C> {
	readonly request: (cursor: Option.Option<C>) => VendorRequest
	readonly schema: S
	readonly next: (page: S["Type"]) => Option.Option<C>
	readonly maxPages: number
}

export interface VendorHttpClient<E> {
	readonly json: <S extends Schema.Top>(
		schema: S,
		request: VendorRequest,
	) => Effect.Effect<S["Type"], E, S["DecodingServices"]>
	readonly text: (request: VendorRequest) => Effect.Effect<string, E>
	/** The 2xx answer's status and body bytes; a body that never comes is an empty stream. */
	readonly stream: (
		request: VendorRequest,
	) => Effect.Effect<{ readonly status: number; readonly body: Stream.Stream<Uint8Array, E> }, E>
	/** Pages until `next` is none or `maxPages`; `complete` is false when the cap cut it short. */
	readonly paginate: <S extends Schema.Top, C>(
		paging: VendorPaging<S, C>,
	) => Effect.Effect<
		{ readonly pages: ReadonlyArray<S["Type"]>; readonly complete: boolean },
		E,
		S["DecodingServices"]
	>
}

const IDEMPOTENT = new Set(["GET", "PUT", "DELETE"])
const DEFAULT_MAX_RETRY_AFTER = Duration.seconds(10)

/** Whether a request is retried on a transient failure when it does not say: GET, PUT and DELETE. */
export const isIdempotent = (method: VendorRequest["method"]): boolean => IDEMPOTENT.has(method ?? "GET")

export const defaultKind = (status: number): VendorFailureKind =>
	status === 401
		? "unauthorized"
		: status === 403
			? "forbidden"
			: status === 404 || status === 410
				? "not_found"
				: status === 429
					? "rate_limited"
					: "upstream"

const isTransient = (error: VendorHttpError) =>
	error.kind === "timeout" ||
	(error.kind === "upstream" && (error.status === undefined || error.status >= 500))

export interface VendorRetryPolicy {
	/** Transient failures (5xx, transport, timeout); `false` turns retries off. */
	readonly schedule: Schedule.Schedule<unknown> | false
	/** The longest `retry-after` waited out before failing as `rate_limited`. */
	readonly maxRetryAfterSeconds: number
	readonly replayRateLimit?: boolean
	readonly retryInvalidResponse?: boolean
}

/**
 * Transient retries when `retryable`, then one wait for a short `retry-after`. A 429 means the
 * request was not processed, so even a POST may be sent again.
 */
export const retryVendorCall = <A, R>(
	policy: VendorRetryPolicy,
	retryable: boolean,
	effect: Effect.Effect<A, VendorHttpError, R>,
): Effect.Effect<A, VendorHttpError, R> => {
	const { schedule } = policy
	const retried =
		schedule === false || !retryable
			? effect
			: Effect.retry(effect, {
					schedule,
					while: (error) =>
						isTransient(error) ||
						(policy.retryInvalidResponse === true && error.kind === "invalid_response"),
				})
	return Effect.catchIf(
		retried,
		(error) =>
			error.kind === "rate_limited" &&
			error.retryAfterSeconds !== undefined &&
			error.retryAfterSeconds <= policy.maxRetryAfterSeconds &&
			policy.replayRateLimit !== false,
		(error) => Effect.sleep(Duration.seconds(error.retryAfterSeconds ?? 0)).pipe(Effect.andThen(retried)),
	)
}

/** Only an answer we could not decode may be our own bug; anything else is the vendor's or the customer's state. */
const failsAttemptSpan = (error: VendorHttpError) => error.kind === "invalid_response"

/**
 * A vendor client call's own span, for `Effect.fnUntraced(body, vendorCallSpan(name, expectedKind))`.
 * A failure `expectedKind` names (a refusal or outage the caller handles) lands on the span as
 * `error.type` instead of failing it; anything else fails the span as usual.
 */
export const vendorCallSpan =
	<E>(name: string, expectedKind: (error: E) => string | undefined, options?: Tracer.SpanOptions) =>
	<A, E2 extends E, R>(self: Effect.Effect<A, E2, R>): Effect.Effect<A, E2, R> =>
		self.pipe(
			Effect.result,
			Effect.flatMap((result): Effect.Effect<Result.Result<A, E2>, E2> => {
				if (Result.isSuccess(result)) return Effect.succeed(result)
				const kind = expectedKind(result.failure)
				return kind === undefined
					? Effect.fail(result.failure)
					: Effect.as(Effect.annotateCurrentSpan("error.type", kind), result)
			}),
			Effect.withSpan(name, options),
			Effect.flatMap(Effect.fromResult),
		)

/**
 * One request to a vendor through a `@distilled.cloud/*` SDK, as a Client span naming the vendor.
 * The SDK's own span is off: it fails on every refusal with the vendor's message as the cause.
 * As with {@link vendorCallSpan}, a failure `expectedKind` names does not fail the span.
 */
export const vendorSdkRequestSpan =
	<E>(name: string, peerService: string, expectedKind: (error: E) => string | undefined) =>
	<A, E2 extends E, R>(self: Effect.Effect<A, E2, R>): Effect.Effect<A, E2, R> =>
		vendorCallSpan(name, expectedKind, { kind: "client", attributes: { "peer.service": peerService } })(
			Effect.withTracerEnabled(self, false),
		)

const decodeJsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

export const make = <E>(options: VendorHttpOptions<E>): VendorHttpClient<E> => {
	const { peerService } = options
	const schedule = options.retry ?? VENDOR_TRANSIENT_RETRY
	const maxRetryAfterSeconds = Duration.toSeconds(options.maxRetryAfter ?? DEFAULT_MAX_RETRY_AFTER)
	const fail = (
		kind: VendorFailureKind,
		message: string,
		request: VendorRequest,
		extra: Partial<
			Pick<VendorHttpError, "status" | "retryAfterSeconds" | "body" | "detail" | "location" | "cause">
		> = {},
	) =>
		new VendorHttpError({
			message: `${peerService} ${message}${request.operation === undefined ? "" : ` while ${request.operation}`}`,
			kind,
			peerService,
			...Option.match(Option.fromUndefinedOr(request.operation), {
				onNone: () => undefined,
				onSome: (operation) => ({ operation }),
			}),
			...extra,
		})

	const buildRequest = (request: VendorRequest) => {
		const base = HttpClientRequest.make(request.method ?? "GET")(`${options.baseUrl}${request.path}`)
		// `setUrlParams` skips undefined values.
		const withQuery =
			request.query === undefined ? base : HttpClientRequest.setUrlParams(base, request.query)
		const withHeaders = HttpClientRequest.setHeaders(withQuery, {
			...options.headers,
			...request.headers,
		})
		const withBody =
			request.form !== undefined
				? HttpClientRequest.bodyUrlParams(withHeaders, request.form)
				: request.body === undefined
					? withHeaders
					: HttpClientRequest.bodyJsonUnsafe(withHeaders, request.body)
		return options.auth(withBody)
	}

	const resetOf = (header: string | undefined, nowMs: number) =>
		options.rateLimitResetFormat === "epoch-seconds"
			? Option.map(parseDeltaSeconds(header), (epoch) =>
					Num.ReducerMax.combine(0, Math.ceil(Num.subtract(epoch, Num.divideUnsafe(nowMs, 1000)))),
				)
			: parseDeltaSeconds(header)

	const retryAfterOf = (headers: Readonly<Record<string, string | undefined>>, nowMs: number) =>
		Option.orElse(parseRetryAfterSeconds(headers["retry-after"], nowMs), () =>
			options.rateLimitResetHeader === undefined
				? Option.none()
				: resetOf(headers[options.rateLimitResetHeader], nowMs),
		)

	/** A non-2xx answer as a classified failure; its body is read for the client's message. */
	const refuse = (request: VendorRequest, response: HttpClientResponse.HttpClientResponse) =>
		Effect.gen(function* () {
			const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""))
			const refusal = { status: response.status, headers: response.headers, body }
			const kind = options.classify?.(refusal) ?? defaultKind(response.status)
			const nowMs = yield* Clock.currentTimeMillis
			const retryAfter = kind === "rate_limited" ? retryAfterOf(response.headers, nowMs) : Option.none()
			const detail = options.detail?.(body)
			const location =
				response.status >= 300 && response.status < 400 ? response.headers["location"] : undefined
			return yield* fail(kind, `answered ${response.status}`, request, {
				status: response.status,
				...Option.match(Option.fromUndefinedOr(location), {
					onNone: () => undefined,
					onSome: (location) => ({ location }),
				}),
				body: Str.slice(0, MAX_ERROR_BODY_CHARS)(body),
				...Option.match(Option.fromUndefinedOr(detail), {
					onNone: () => undefined,
					onSome: (detail) => ({ detail: Str.slice(0, MAX_ERROR_BODY_CHARS)(detail) }),
				}),
				...Option.match(retryAfter, {
					onNone: () => undefined,
					onSome: (seconds) => ({ retryAfterSeconds: seconds }),
				}),
			})
		})

	/** Builds the request once, then attempts it under {@link withRetries}, each attempt in a Client span. */
	const attempt = <A, R>(
		request: VendorRequest,
		read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, VendorHttpError, R>,
	) => {
		// A malformed base URL or body fails in the typed channel instead of throwing.
		const prepared = Effect.try({
			try: () => {
				const built = buildRequest(request)
				return { built, url: new URL(built.url) }
			},
			catch: (cause) => fail("upstream", "request could not be built", request, { cause }),
		})
		return Effect.flatMap(prepared, ({ built, url }) =>
			withRetries(
				request,
				Effect.gen(function* () {
					const response = yield* options.httpClient.execute(built).pipe(
						// The span below replaces the client's own, which records the full URL and query.
						Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
						Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
						Effect.mapError((cause) => fail("upstream", "request failed", request, { cause })),
					)
					yield* Effect.annotateCurrentSpan("http.response.status_code", response.status)
					if (response.status < 200 || response.status >= 300)
						return yield* refuse(request, response)
					return yield* read(response)
				}).pipe(
					Effect.timeoutOrElse({
						duration: request.timeout ?? options.timeout,
						orElse: () => Effect.fail(fail("timeout", "timed out", request)),
					}),
					Effect.tapError((error) => Effect.annotateCurrentSpan("error.type", error.kind)),
					// A refusal or a vendor outage is the caller's to judge (most record it as the
					// connection's health), so only an undecodable answer fails the attempt span.
					Effect.map((value): Result.Result<A, VendorHttpError> => Result.succeed(value)),
					Effect.catchIf(
						(error) => !failsAttemptSpan(error),
						(error): Effect.Effect<Result.Result<A, VendorHttpError>> =>
							Effect.succeed(Result.fail(error)),
					),
					Effect.withSpan("VendorHttp.request", {
						kind: "client",
						attributes: {
							"peer.service": peerService,
							"http.request.method": built.method,
							"server.address": url.hostname,
							"url.scheme": Str.slice(0, -1)(url.protocol),
							"url.path": url.pathname,
							...Option.match(Option.fromUndefinedOr(request.operation), {
								onNone: () => undefined,
								onSome: (operation) => ({ "maple.vendor.operation": operation }),
							}),
						},
					}),
					Effect.flatMap(Effect.fromResult),
				),
			),
		)
	}

	const retryPolicy: VendorRetryPolicy = {
		schedule,
		maxRetryAfterSeconds,
		...Option.match(Option.fromUndefinedOr(options.replayRateLimit), {
			onNone: () => undefined,
			onSome: (replayRateLimit) => ({ replayRateLimit }),
		}),
		...Option.match(Option.fromUndefinedOr(options.retryInvalidResponse), {
			onNone: () => undefined,
			onSome: (retryInvalidResponse) => ({ retryInvalidResponse }),
		}),
	}

	/** Transient retries for idempotent requests, then one wait for a short `retry-after`. */
	const withRetries = <A, R>(request: VendorRequest, effect: Effect.Effect<A, VendorHttpError, R>) =>
		retryVendorCall(retryPolicy, request.retry ?? isIdempotent(request.method), effect)

	const send = <A, R>(
		request: VendorRequest,
		read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, VendorHttpError, R>,
	): Effect.Effect<A, E, R> => attempt(request, read).pipe(Effect.mapError(options.toError))

	const readText = (request: VendorRequest) => (response: HttpClientResponse.HttpClientResponse) =>
		response.text.pipe(
			Effect.mapError((cause) => fail("upstream", "answer could not be read", request, { cause })),
		)

	const text = (request: VendorRequest) => send(request, readText(request))

	const decodeWith =
		<S extends Schema.Top>(schema: S, request: VendorRequest) =>
		(body: string) =>
			(body === "" ? Effect.succeed(null) : decodeJsonText(body)).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(schema)),
				Effect.mapError((cause) =>
					fail("invalid_response", "answered with an unexpected body", request, { cause }),
				),
			)

	// The read and decode run inside the attempt's span and timeout.
	const json = <S extends Schema.Top>(schema: S, request: VendorRequest) =>
		send(request, (response) =>
			readText(request)(response).pipe(Effect.flatMap(decodeWith(schema, request))),
		)

	const stream = (request: VendorRequest) =>
		send(request, (response) =>
			Effect.succeed({
				status: response.status,
				body: response.stream.pipe(
					Stream.catch((cause) =>
						// A vendor may answer with no body at all where the listing is empty.
						cause.reason._tag === "EmptyBodyError"
							? Stream.empty
							: Stream.fail(
									options.toError(fail("upstream", "answer broke off", request, { cause })),
								),
					),
				),
			}),
		)

	const paginate = <S extends Schema.Top, C>(paging: VendorPaging<S, C>) => {
		const page = (
			cursor: Option.Option<C>,
			pages: ReadonlyArray<S["Type"]>,
		): Effect.Effect<
			{ readonly pages: ReadonlyArray<S["Type"]>; readonly complete: boolean },
			E,
			S["DecodingServices"]
		> =>
			pages.length >= paging.maxPages
				? Effect.succeed({ pages, complete: false })
				: json(paging.schema, paging.request(cursor)).pipe(
						Effect.flatMap((body) => {
							const next = paging.next(body)
							const all = [...pages, body]
							return Option.isNone(next)
								? Effect.succeed({ pages: all, complete: true })
								: page(next, all)
						}),
					)
		return page(Option.none(), [])
	}

	return { json, text, stream, paginate }
}
