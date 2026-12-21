/**
 * The uniform half of every delivery: spans, timeout, SSRF guard, error
 * construction. A transport contributes only what is provider-specific.
 */
import {
	AlertDeliveryAuthError,
	AlertDeliveryError,
	AlertDeliveryRejectedError,
	AlertDeliveryTargetMissingError,
	type AlertDeliveryFailure,
	type AlertDestinationType,
} from "@maple/domain/http"
import { Number as Num, Clock, Duration, Effect, Option, String as Str } from "effect"
import { constTrue } from "effect/Function"
import { HttpBody, HttpClient, HttpClientRequest } from "effect/http"
import type { HttpClientResponse } from "effect/http"
import { describeHttpClientError, guard, readTextPrefix, readTextWithin } from "@maple/safe-fetch"
import type {
	EffectTransport,
	EffectTransportDeps,
	HttpRequestSpec,
	HttpTransport,
	RenderInput,
} from "./Transport"
import type { DispatchResult } from "./context"

export interface TransportRuntime {
	readonly timeoutMs: number
}

export const makeDeliveryError = (message: string, destinationType?: AlertDestinationType, cause?: unknown) =>
	new AlertDeliveryError({
		message,
		...Option.match(Option.fromUndefinedOr(destinationType), {
			onNone: () => undefined,
			onSome: (destinationType) => ({ destinationType }),
		}),
		...Option.match(Option.fromUndefinedOr(cause), {
			onNone: () => undefined,
			onSome: (cause) => ({ cause }),
		}),
	})

/** A failure body is read only this far: the message keeps 500 chars of it. */
const MAX_ERROR_BODY_BYTES = Num.multiply(16, 1024)

/** Largest ack body a transport may `interpret` (Telegram's `{ ok }` is tiny). */
const MAX_ACK_BODY_BYTES = Num.multiply(1024, 1024)

/** Time left before `deadline` (epoch ms), never negative. */
const remainingUntil = (deadline: number) =>
	Effect.map(Clock.currentTimeMillis, (now) =>
		Duration.millis(Num.ReducerMax.combine(0, Num.subtract(deadline, now))),
	)

/**
 * Best-effort read of a failure body for the error message. Truncated and
 * whitespace-collapsed: this ends up in a delivery row and a log line, and some
 * providers answer with an HTML error page. Stops at `deadline`, so a slow body
 * costs its detail and never the status that classifies the failure.
 */
const readErrorBody = (response: HttpClientResponse.HttpClientResponse, deadline: number) =>
	readTextPrefix(response, MAX_ERROR_BODY_BYTES).pipe(
		Effect.map(({ text }) => {
			const detail = Str.slice(0, 500)(Str.trim(Str.replace(/\s+/g, " ")(text)))
			if (detail.length > 0) return detail
			// An empty body used to render as `"<Provider> delivery failed with 400"`
			// with nothing after it, which reads like we dropped the reason rather
			// than the provider never having sent one. Saying so — with the
			// content-type the provider did declare — is the difference between
			// "our bug" and "ask the provider".
			const contentType = response.headers["content-type"]
			return contentType ? `<empty body> (content-type: ${contentType})` : "<empty body>"
		}),
		Effect.orElseSucceed(() => ""),
		(read) =>
			Effect.flatMap(remainingUntil(deadline), (duration) =>
				Effect.timeoutOrElse(read, {
					duration,
					orElse: () => Effect.succeed("<body not received before the deadline>"),
				}),
			),
	)

/** The delivery failure sentence every provider shares. */
const statusFailureMessage = (providerLabel: string, status: number, detail: string) =>
	`${providerLabel} delivery failed with ${status}${detail ? `: ${detail}` : ""}`

/**
 * Provider HTTP status → the failure class whose policy says whether the queue
 * should retry. This is the single place that decision is made; the classes
 * themselves carry `retry`/`recovery`, and `AlertsService` reads
 * `error.error.retryable` off whichever one it gets.
 *
 * A transport overrides this only when its provider disagrees with the HTTP
 * convention — see `telegram`, which reports failures as 200 + a body.
 */
export const failureForStatus = (
	status: number,
	fields: {
		readonly message: string
		readonly destinationType: AlertDestinationType
		readonly providerStatus: number
	},
): AlertDeliveryFailure => {
	if (status === 401 || status === 403) return new AlertDeliveryAuthError(fields)
	if (status === 404 || status === 410) return new AlertDeliveryTargetMissingError(fields)
	// 408/429 are the provider asking us to come back, not a rejection.
	if (status === 408 || status === 429 || status >= 500) return new AlertDeliveryError(fields)
	if (status >= 400) return new AlertDeliveryRejectedError(fields)
	return new AlertDeliveryError(fields)
}

const hostOf = (url: string) => Option.liftThrowable(() => new URL(url))()

/**
 * One provider call, as a Client-kind span: the POST, its status check and any
 * body read, all under the exchange's deadline.
 *
 * `kind: "client"` + `peer.service` is what draws the provider as a node on the
 * service map and makes its latency and status attributable — without it the
 * dependency is invisible, which is what it was before this existed. Same
 * reasoning as `GithubAppClient.request`.
 *
 * `Effect.fn` already opens the span, so the body must NOT be wrapped in
 * `Effect.withSpan` too — that emits two spans that disagree on timeout (the
 * inner closes Ok+interrupted while the outer records Error). The timeout stays
 * INSIDE the span so the elapsed time is attributed to the call that hung.
 */
const sendHttp = Effect.fn("AlertDelivery.http", { kind: "client" })(function* <Config, A>(
	spec: HttpRequestSpec,
	transport: HttpTransport<Config>,
	input: RenderInput<Config>,
	runtime: TransportRuntime,
	/** Epoch ms the whole exchange must finish by. */
	deadline: number,
	onOk: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, AlertDeliveryFailure>,
) {
	const parsed = hostOf(spec.url)
	yield* Effect.annotateCurrentSpan({
		"peer.service": transport.peerService,
		"http.request.method": "POST",
		...(Option.isSome(parsed) ? { "server.address": parsed.value.host } : undefined),
		// Never `url.full`, and `url.path` only when the path carries no secret:
		// Discord webhook URLs embed their delivery token in the path.
		...(Option.isSome(parsed) && !spec.sensitivePath ? { "url.path": parsed.value.pathname } : undefined),
	})

	// Built from the bare body first, then `spec.headers`, so the transport's own
	// `content-type` is what goes out rather than one inferred from the body.
	const request = HttpClientRequest.post(spec.url).pipe(
		HttpClientRequest.setBody(HttpBody.raw(spec.body)),
		HttpClientRequest.setHeaders(spec.headers),
	)

	// The timeout interrupts this Effect, and the client aborts the in-flight
	// POST on interruption: without that it could still deliver after we
	// reported a retryable timeout — a duplicate page once the retry lands.
	const client = yield* HttpClient.HttpClient
	// Scoped per hop: a body nobody reads (a redirect, an ack-only 2xx) is
	// cancelled when `runHttpTransport`'s scope closes.
	const scoped = HttpClient.withScope(client)
	const timedOut = makeDeliveryError(
		`${transport.providerLabel} delivery timed out after ${runtime.timeoutMs}ms`,
		transport.type,
	)
	const withinDeadline = <B, R>(effect: Effect.Effect<B, AlertDeliveryFailure, R>) =>
		Effect.flatMap(remainingUntil(deadline), (duration) =>
			Effect.timeoutOrElse(effect, { duration, orElse: () => Effect.fail(timedOut) }),
		)
	// A hop with no time left is not sent: it would only be aborted mid-flight.
	const left = yield* remainingUntil(deadline)
	if (Duration.isZero(left)) return yield* timedOut

	const response = yield* withinDeadline(
		(spec.guarded
			? guard(scoped, {
					rejectMethodDowngrade: true,
					rejectProtocolDowngrade: true,
					stripCrossOriginHeaders: ["x-maple-signature"],
				})
			: scoped
		)
			.execute(request)
			.pipe(
				// The client's own span records `url.full`, and Discord and
				// Telegram carry their delivery token in the URL path. This span is the
				// client span.
				Effect.provideService(HttpClient.TracerDisabledWhen, constTrue),
				Effect.catchTags({
					"@maple/safe-fetch/UrlValidationError": (error) => {
						// Redirect loops and malformed Location headers can be transient upstream
						// issues; keep them retryable rather than feeding destination auto-disable.
						// Host, scheme, credential, and method-downgrade rejections stay terminal.
						const transientRedirect =
							error.reason === "too_many_redirects" ||
							error.reason === "invalid_redirect_location"
						return Effect.fail(
							transientRedirect
								? makeDeliveryError(error.message, transport.type, error)
								: new AlertDeliveryRejectedError({
										message: error.message,
										destinationType: transport.type,
										cause: error,
									}),
						)
					},
					HttpClientError: (error) =>
						Effect.fail(makeDeliveryError(describeHttpClientError(error), transport.type, error)),
				}),
			),
	)
	yield* Effect.annotateCurrentSpan({ "http.response.status_code": response.status })
	// Body reads are byte-bounded only, so they get what is left of the deadline
	// too: a provider that trickles its body cannot hold the delivery past it.
	yield* failOnStatus(response, transport, input, deadline)
	return yield* withinDeadline(onOk(response))
})

/** Fail the delivery on a non-2xx, in the transport's own words when it has them. */
const failOnStatus = <Config>(
	response: HttpClientResponse.HttpClientResponse,
	transport: HttpTransport<Config>,
	input: RenderInput<Config>,
	deadline: number,
): Effect.Effect<void, AlertDeliveryFailure> =>
	Effect.gen(function* () {
		if (response.status >= 200 && response.status < 300) return
		// A transport may supply a better sentence for a status it knows well;
		// it does not get to change whether the failure is retryable.
		const described = transport.describeStatus?.(response.status) ?? null
		// The body is only read when it will be shown.
		const message =
			described ??
			(yield* Effect.map(readErrorBody(response, deadline), (detail) =>
				statusFailureMessage(transport.providerLabel, response.status, detail),
			))
		const failure = failureForStatus(response.status, {
			message,
			destinationType: transport.type,
			providerStatus: response.status,
		})
		yield* Effect.annotateCurrentSpan({
			"maple.delivery.failure_tag": failure._tag,
			"maple.delivery.retryable": failure.error.retryable,
			// Which destination, not just which provider: a flat rate of
			// identical `retry: "never"` failures is one broken row, and the
			// error issue is only triageable if the span names it.
			"maple.delivery.destination_id": input.context.destination.id,
			"maple.delivery.destination_type": transport.type,
		})
		return yield* failure
	})

/**
 * Every hop of one delivery shares `runtime.timeoutMs`, from the first POST to
 * the last body read, so a delivery never holds a drain slot past it.
 */
export const runHttpTransport = <Config>(
	transport: HttpTransport<Config>,
	input: RenderInput<Config>,
	runtime: TransportRuntime,
): Effect.Effect<DispatchResult, AlertDeliveryFailure, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const currentTimeMs = yield* Clock.currentTimeMillis
		const deadline = Num.sum(currentTimeMs, runtime.timeoutMs)
		const interpret = transport.interpret
		// A 2xx is not proof of delivery for every provider — Telegram answers 200
		// with `{ ok: false }` — so a transport may claim the body.
		const result = yield* sendHttp(
			transport.render(input),
			transport,
			input,
			runtime,
			deadline,
			(response) =>
				interpret === undefined
					? Effect.succeed<DispatchResult>({
							...transport.ack(input),
							responseCode: response.status,
						})
					: readTextWithin(response, MAX_ACK_BODY_BYTES).pipe(
							Effect.mapError((error) =>
								makeDeliveryError(
									`${transport.providerLabel} returned an unreadable response`,
									transport.type,
									error,
								),
							),
							Effect.flatMap((rawBody) => Effect.fromResult(interpret(input, rawBody))),
							Effect.map((ack): DispatchResult => ({ ...ack, responseCode: response.status })),
						),
		)
		yield* Effect.forEach(
			transport.followUps?.(input) ?? [],
			(followUp) => sendHttp(followUp, transport, input, runtime, deadline, () => Effect.void),
			{ discard: true },
		)
		return result
	}).pipe(Effect.scoped)

export const runEffectTransport = <Config>(
	transport: EffectTransport<Config>,
	input: RenderInput<Config>,
	deps: EffectTransportDeps,
): Effect.Effect<DispatchResult, AlertDeliveryFailure> => transport.send(input, deps)
