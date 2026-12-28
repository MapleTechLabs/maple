/**
 * Cloudflare places only fetch handlers, so a cron fire runs wherever the cron fires, far from
 * the database and the warehouse. The fire hands its tick to this Worker's own fetch handler
 * over a self service binding instead, and that invocation is placed.
 */
import { authorizePlacedTick, dispatchPlacedTick } from "@maple/infra/self-hop"
import { Effect, Schema, Option } from "effect"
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
		reason: Schema.Literals([
			"no-binding",
			"no-token",
			"not-started",
			"refused-400",
			"refused-401",
			"refused-404",
		]),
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
	yield* dispatchPlacedTick({
		env,
		bindingName: SELF_BINDING,
		secretName: ALERTING_HOP_SECRET,
		tickUrl: TICK_URL,
		spanPrefix: "alerting",
		tickLabel: "tick",
		cron,
		lane,
	}).pipe(
		Effect.catchTags({
			"@maple/infra/SelfHopUnavailable": (error) =>
				Effect.fail(new TickDispatchUnavailable({ message: error.message, reason: error.reason })),
			"@maple/infra/SelfHopTickError": (error) =>
				Effect.fail(
					new TickDispatchError({
						message: error.message,
						...Option.match(Option.fromUndefinedOr(error.status), {
							onNone: () => undefined,
							onSome: (status) => ({ status }),
						}),
						...Option.match(Option.fromUndefinedOr(error.ray), {
							onNone: () => undefined,
							onSome: (ray) => ({ ray }),
						}),
						...Option.match(Option.fromUndefinedOr(error.body), {
							onNone: () => undefined,
							onSome: (body) => ({ body }),
						}),
						...Option.match(Option.fromUndefinedOr(error.failure), {
							onNone: () => undefined,
							onSome: (failure) => ({ failure }),
						}),
						...Option.match(Option.fromUndefinedOr(error.cause), {
							onNone: () => undefined,
							onSome: (cause) => ({ cause }),
						}),
					}),
				),
		}),
	)
})

/**
 * Starts every lane of a fire at once, each in its own placed invocation. `dispatch` answers true
 * for a lane that has to run here instead; those run one after another, in schedule order.
 */
export const fireLanes = <R, R2>(
	lanes: ReadonlyArray<string>,
	handlers: {
		readonly dispatch: (lane: string) => Effect.Effect<boolean, never, R>
		readonly runInline: (lane: string) => Effect.Effect<void, never, R2>
	},
) =>
	Effect.filter(lanes, handlers.dispatch, { concurrency: 6 }).pipe(
		Effect.flatMap((inline) => Effect.forEach(inline, handlers.runInline, { discard: true })),
	)

export interface PlacedTick {
	readonly cron: string
	readonly lane: TickLane
}

/** Validates a request to the tick route against `env`'s hop secret, `cf-connecting-ip`, and the schedule. */
export const authorizeTickRequest = Effect.fnUntraced(function* (
	request: Request,
	env: Record<string, unknown>,
) {
	const { cron, lane } = yield* authorizePlacedTick(request, {
		env,
		secretName: ALERTING_HOP_SECRET,
		expectedPath: TICK_PATH,
		isLaneOf,
	}).pipe(
		Effect.mapError((error) => new TickRequestRefused({ message: error.message, status: error.status })),
	)
	return { cron, lane } satisfies PlacedTick
})
