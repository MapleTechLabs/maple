/**
 * Cloudflare places only fetch handlers, so a cron fire runs wherever the cron fires, far from
 * the database and the warehouse. The fire hands its tick to this Worker's own fetch handler
 * over a self service binding instead, and that invocation is placed.
 */
import { authorizeWebSelfHop, dispatchSelfHop, readBoundedFailureBody } from "@maple/infra/self-hop"
import { Effect, Schema, Option } from "effect"
import { HttpClientRequest } from "effect/http"
import { clampDeadlineMs, isLaneOf, type PollerTickLane } from "./schedule.ts"

/** The service binding to this Worker itself, declared in the Worker's props. */
export const SELF_BINDING = "POLLERS_SELF"
/**
 * The bearer the hop carries: a random secret bound only to this Worker, so no other holder of
 * an internal credential can trigger ticks over the route.
 */
export const POLLERS_HOP_SECRET = "POLLERS_HOP_SECRET"
export const TICK_PATH = "/internal/tick"
// The binding routes by name; the origin is the formality `Request` insists on.
const TICK_URL = `https://maple-pollers.internal${TICK_PATH}`

export class PollerTickDispatchError extends Schema.TaggedError<PollerTickDispatchError>()(
	"@maple/pollers/errors/PollerTickDispatchError",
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
export class PollerTickDispatchUnavailable extends Schema.TaggedError<PollerTickDispatchUnavailable>()(
	"@maple/pollers/errors/PollerTickDispatchUnavailable",
	{
		message: Schema.String,
		reason: Schema.Literals(["no-binding", "no-token", "refused-400", "refused-401", "refused-404"]),
	},
) {}

/** A request to the tick route that the handler refuses, with the status it answers. */
export class PollerTickRequestRefused extends Schema.TaggedError<PollerTickRequestRefused>()(
	"@maple/pollers/errors/PollerTickRequestRefused",
	{
		message: Schema.String,
		status: Schema.Literals([400, 401, 404]),
	},
) {}

/**
 * Runs one lane of `cron` in the placed fetch handler. Fails with `PollerTickDispatchUnavailable`
 * when it did not run there (no binding, no hop secret, or the handler refused it), so the caller
 * runs it inline.
 */
export const dispatchPollerTick = Effect.fn("pollers.dispatch_tick")(function* (
	cron: string,
	lane: string,
	env: Record<string, unknown>,
	timeoutMs?: number,
) {
	yield* Effect.annotateCurrentSpan("maple.pollers.lane", lane)
	const baseRequest = HttpClientRequest.post(TICK_URL).pipe(
		HttpClientRequest.setUrlParam("cron", cron),
		HttpClientRequest.setUrlParam("lane", lane),
	)
	const request =
		timeoutMs === undefined
			? baseRequest
			: HttpClientRequest.setUrlParam(
					baseRequest,
					"timeoutMs",
					String(Math.max(0, Math.floor(timeoutMs))),
				)
	const response = yield* dispatchSelfHop({
		env,
		bindingName: SELF_BINDING,
		secretName: POLLERS_HOP_SECRET,
		request,
		refusedStatuses: [401, 404],
	}).pipe(
		Effect.catchTags({
			"@maple/infra/SelfHopUnavailable": (error) =>
				Effect.fail(
					new PollerTickDispatchUnavailable({
						message: error.message,
						reason: error.reason,
					}),
				),
			"@maple/infra/SelfHopTransportError": (error) =>
				Effect.fail(
					new PollerTickDispatchError({
						message: "Placed poller tick request failed",
						failure: error.failure,
						...Option.match(Option.fromUndefinedOr(error.cause), {
							onNone: () => undefined,
							onSome: (cause) => ({ cause }),
						}),
					}),
				),
		}),
		Effect.tapError((error) =>
			error._tag === "@maple/pollers/errors/PollerTickDispatchError"
				? Effect.annotateCurrentSpan("maple.pollers.tick_failure", error.failure ?? error.message)
				: Effect.void,
		),
	)
	if (response.status === 204) return
	const ray = response.headers["cf-ray"]
	const body = yield* readBoundedFailureBody(response)
	yield* Effect.annotateCurrentSpan({
		"http.response.status_code": response.status,
		...Option.match(Option.fromUndefinedOr(ray), {
			onNone: () => undefined,
			onSome: (ray) => ({ "maple.pollers.tick_ray": ray }),
		}),
		...(body === "" ? undefined : { "maple.pollers.tick_body": body }),
	})
	return yield* new PollerTickDispatchError({
		message: `Placed poller tick answered ${response.status}`,
		status: response.status,
		...Option.match(Option.fromUndefinedOr(ray), { onNone: () => undefined, onSome: (ray) => ({ ray }) }),
		...(body === "" ? undefined : { body }),
	})
})

export interface PlacedPollerTick {
	readonly cron: string
	readonly lane: PollerTickLane
	readonly timeoutMs?: number | undefined
}

const parseOptionalTimeoutMs = (raw: string | null): number | undefined | null => {
	if (raw === null) return undefined
	if (!/^\d+$/.test(raw)) return null
	const parsed = Number(raw)
	return Number.isSafeInteger(parsed) ? parsed : null
}

/** Validates a request to the tick route against `env`'s hop secret, `cf-connecting-ip`, and the schedule. */
export const authorizePollerTickRequest = Effect.fnUntraced(function* (
	request: Request,
	env: Record<string, unknown>,
) {
	yield* authorizeWebSelfHop(request, {
		env,
		secretName: POLLERS_HOP_SECRET,
		expectedMethod: "POST",
		expectedPath: TICK_PATH,
	}).pipe(
		Effect.mapError(
			(error) => new PollerTickRequestRefused({ message: error.message, status: error.status }),
		),
	)
	const url = new URL(request.url)
	const cron = url.searchParams.get("cron")
	const lane = url.searchParams.get("lane")
	if (cron === null || lane === null || !isLaneOf(cron, lane)) {
		return yield* new PollerTickRequestRefused({ message: "Unknown cron or lane", status: 400 })
	}
	const parsedTimeout = parseOptionalTimeoutMs(url.searchParams.get("timeoutMs"))
	if (parsedTimeout === null) {
		return yield* new PollerTickRequestRefused({ message: "Invalid timeoutMs", status: 400 })
	}
	return {
		cron,
		lane,
		...Option.match(Option.fromUndefinedOr(parsedTimeout), {
			onNone: () => undefined,
			onSome: (parsedTimeout) => ({ timeoutMs: clampDeadlineMs(cron, parsedTimeout) }),
		}),
	} satisfies PlacedPollerTick
})
