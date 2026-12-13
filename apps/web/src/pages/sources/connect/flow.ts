// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Where a data integration stands in `/sources/new`'s flow (Connect, Choose data, Go live), as
 * `page/integrations/flow`. Each provider's flow answers it from its own state and reports it; the
 * page frames the steps, owns which one shows and draws the trail and footer from it.
 */
import { Subscription } from "effect/ui"
import { Number as Num, Schema, Stream } from "effect"

export const FlowStage = Schema.Literals(["connect", "choose", "live"])
export type FlowStage = typeof FlowStage.Type

export const LiveHealth = Schema.Literals(["pending", "healthy", "attention"])
export type LiveHealth = typeof LiveHealth.Type

export const FlowSpec = Schema.Struct({
	/** The steps this source has, in order. Choose data is skipped when the provider scopes it. */
	stages: Schema.Array(FlowStage),
	/** Connect's answer once it worked (the account or workspace reached), else null. */
	connected: Schema.NullOr(Schema.String),
	/** Choose data's answer once the choice is valid ("14 services, 2 envs"), else null. */
	chosen: Schema.NullOr(Schema.String),
	live: LiveHealth,
	/** The footer's line per step: why Continue is or is not ready. */
	hint: Schema.Struct({ connect: Schema.String, choose: Schema.String, live: Schema.String }),
})
export type FlowSpec = typeof FlowSpec.Type

/** What a provider's flow reads from the page beside its own state. */
export const FlowProps = Schema.Struct({
	stage: FlowStage,
	/** WarpStream targets read as Prometheus ones: added in this visit counts as connected. */
	hasAddedTarget: Schema.Boolean,
})
export type FlowProps = typeof FlowProps.Type

/** The step after `stage` this source has, if any. */
export const nextStage = (spec: FlowSpec, stage: FlowStage): FlowStage | null =>
	spec.stages[Num.increment(spec.stages.indexOf(stage))] ?? null

/** The step before `stage`, or null on the first one (Back leaves for the picker). */
export const previousStage = (spec: FlowSpec, stage: FlowStage): FlowStage | null => {
	const index = spec.stages.indexOf(stage)
	return index > 0 ? (spec.stages[Num.decrement(index)] ?? null) : null
}

/** Continue is ready when the step has its answer; Go live has no Continue. */
export const canContinue = (spec: FlowSpec, stage: FlowStage): boolean =>
	stage === "connect" ? spec.connected !== null : stage === "choose" ? spec.chosen !== null : false

const encodeSpec = Schema.encodeSync(Schema.fromJsonString(FlowSpec))
const decodeSpec = Schema.decodeSync(Schema.fromJsonString(FlowSpec))

/**
 * Reports `spec` each time it changes, as `toMessage(spec)`: a flow's answers live in its own state,
 * so it tells the page through an event its update emits for that message.
 */
export const reportFlow = <M>(spec: FlowSpec | null, toMessage: (spec: FlowSpec) => M) =>
	Subscription.make("connect-flow-spec", spec === null ? "" : encodeSpec(spec), (encoded) =>
		encoded === "" ? Stream.empty : Stream.succeed(toMessage(decodeSpec(encoded))),
	)
