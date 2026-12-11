/**
 * Cloudflare places only fetch handlers, so a cron fire runs wherever the cron fires, far from
 * the database and the warehouse. The fire hands its tick to this Worker's own fetch handler
 * over a self service binding instead, and that invocation is placed.
 */
import { authorizeWebSelfHop, dispatchSelfHop, readBoundedFailureBody } from "@maple/infra/self-hop"
import { Effect, Schema, Option } from "effect"
import { HttpClientRequest } from "effect/http"
import { isLaneOf, type TickLane } from "./schedule.ts"

/** The service binding to this Worker itself, declared in the Worker's props. */
export const SELF_BINDING = "ALERTING_SELF"
/**
 * The bearer the hop carries: a random secret bound only to this Worker, so no other holder of
 * an internal credential can trigger ticks over the route.
 */
export const ALERTING_HOP_SECRET = "ALERTING_HOP_SECRET"
export const TICK_PATH = "/internal/tick"
// The binding routes by name; the origin is the formality `Request` insists on.
const TICK_URL = `https://maple-alerting.internal${TICK_PATH}`

export class TickDispatchError extends Schema.TaggedError<TickDispatchError>()(
	"@maple/alerting/errors/TickDispatchError",
	{
		message: Schema.String,
		status: Schema.optionalKey(Schema.Number),
		/** Cloudflare's id for the placed invocation, to find it in the Worker's own logs. */
		ray: Schema.optionalKey(Schema.String),
		/** The start of the answer's body: a runtime error page names what killed the invocation. */
		body: Schema.optionalKey(Schema.String),
		/** What the thrown fetch said, for a hop that never answered. */
		failure: Schema.optionalKey(Schema.String),
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

/** The tick did not run in the placed handler, so the caller runs it inline. */
export class TickDispatchUnavailable extends Schema.TaggedError<TickDispatchUnavailable>()(
	"@maple/alerting/errors/TickDispatchUnavailable",
	{
		message: Schema.String,
		reason: Schema.Literals(["no-binding", "no-token", "refused-400", "refused-401", "refused-404"]),
	},
) {}

/** A request to the tick route that the handler refuses, with the status it answers. */
export class TickRequestRefused extends Schema.TaggedError<TickRequestRefused>()(
	"@maple/alerting/errors/TickRequestRefused",
	{
		message: Schema.String,
		status: Schema.Literals([400, 401, 404]),
	},
) {}

/**
 * Runs one lane of `cron` in the placed fetch handler. Fails with `TickDispatchUnavailable` when it
 * did not run there (no binding, no hop secret, or the handler refused it), so the caller runs it inline.
 */
export const dispatchTick = Effect.fn("alerting.dispatch_tick")(function* (
	cron: string,
	lane: string,
	env: Record<string, unknown>,
) {
	yield* Effect.annotateCurrentSpan("maple.alerting.lane", lane)
	const request = HttpClientRequest.post(TICK_URL).pipe(
		HttpClientRequest.setUrlParam("cron", cron),
		HttpClientRequest.setUrlParam("lane", lane),
	)
	const response = yield* dispatchSelfHop({
		env,
		bindingName: SELF_BINDING,
		secretName: ALERTING_HOP_SECRET,
		request,
		refusedStatuses: [401, 404],
	}).pipe(
		Effect.catchTags({
			"@maple/infra/SelfHopUnavailable": (error) =>
				Effect.fail(
					new TickDispatchUnavailable({
						message: error.message,
						reason: error.reason,
					}),
				),
			// A callee the runtime killed usually surfaces here, as a thrown fetch, not as an answer.
			"@maple/infra/SelfHopTransportError": (error) =>
				Effect.fail(
					new TickDispatchError({
						message: "Placed tick request failed",
						failure: error.failure,
						...Option.match(Option.fromUndefinedOr(error.cause), {
							onNone: () => undefined,
							onSome: (cause) => ({ cause }),
						}),
					}),
				),
		}),
		Effect.tapError((error) =>
			error._tag === "@maple/alerting/errors/TickDispatchError"
				? Effect.annotateCurrentSpan("maple.alerting.tick_failure", error.failure ?? error.message)
				: Effect.void,
		),
	)
	if (response.status === 204) return
	// The placed handler leaves no telemetry when the runtime kills it; its answer is all there is.
	// On the span, not in the message, so the error keeps one fingerprint.
	const ray = response.headers["cf-ray"]
	const body = yield* readBoundedFailureBody(response)
	yield* Effect.annotateCurrentSpan({
		"http.response.status_code": response.status,
		...Option.match(Option.fromUndefinedOr(ray), {
			onNone: () => undefined,
			onSome: (ray) => ({ "maple.alerting.tick_ray": ray }),
		}),
		...(body === "" ? undefined : { "maple.alerting.tick_body": body }),
	})
	return yield* new TickDispatchError({
		message: `Placed tick answered ${response.status}`,
		status: response.status,
		...Option.match(Option.fromUndefinedOr(ray), { onNone: () => undefined, onSome: (ray) => ({ ray }) }),
		...(body === "" ? undefined : { body }),
	})
})

export interface PlacedTick {
	readonly cron: string
	readonly lane: TickLane
}

/** Validates a request to the tick route against `env`'s hop secret, `cf-connecting-ip`, and the schedule. */
export const authorizeTickRequest = Effect.fnUntraced(function* (
	request: Request,
	env: Record<string, unknown>,
) {
	yield* authorizeWebSelfHop(request, {
		env,
		secretName: ALERTING_HOP_SECRET,
		expectedMethod: "POST",
		expectedPath: TICK_PATH,
	}).pipe(
		Effect.mapError((error) => new TickRequestRefused({ message: error.message, status: error.status })),
	)
	const url = new URL(request.url)
	const cron = url.searchParams.get("cron")
	const lane = url.searchParams.get("lane")
	if (cron === null || lane === null || !isLaneOf(cron, lane)) {
		return yield* new TickRequestRefused({ message: "Unknown cron or lane", status: 400 })
	}
	return { cron, lane } satisfies PlacedTick
})
