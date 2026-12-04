import { AlertFlowId } from "@maple/domain/http"
import { AlertFlowMode } from "@maple/domain/alert-flows"
import type { V2AlertFlow } from "@maple/domain/http/v2"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { listFlows } from "./data"

// Which flow routes a rule: a rule read by an enabled flow opens no incident of its own, so the
// rule's pages point at the flow in place of the rule's own notifications.

export const FlowRef = Schema.Struct({
	id: AlertFlowId,
	name: Schema.String,
	enabled: Schema.Boolean,
	mode: AlertFlowMode,
	ruleIds: Schema.Array(Schema.String),
})
export type FlowRef = typeof FlowRef.Type

/** The org's flows as read: a failed read is not "no flow routes it", so it stays distinct. */
export const RoutingFlows = Schema.Union([
	Schema.TaggedStruct("Loaded", { flows: Schema.Array(FlowRef) }),
	Schema.TaggedStruct("Failed", {}),
])
export type RoutingFlows = typeof RoutingFlows.Type

export const flowRefOf = (flow: V2AlertFlow): FlowRef => ({
	id: flow.id,
	name: flow.name,
	enabled: flow.enabled,
	mode: flow.mode,
	ruleIds: flow.rule_ids,
})

export const fetchFlowRefs = listFlows.pipe(
	Effect.map((flows): RoutingFlows => ({ _tag: "Loaded", flows: Arr.map(flows, flowRefOf) })),
	Effect.orElseSucceed((): RoutingFlows => ({ _tag: "Failed" })),
)

/**
 * The flows read (`ListAlertFlows`) as `RoutingFlows`: outside the `alertFlows` rollout no flow
 * routes a rule; `null` before the first answer and while a failed read is asked again.
 */
export const routingFlowsOfRead = (
	hasAlertFlows: boolean,
	read: AsyncResult.AsyncResult<ReadonlyArray<V2AlertFlow>, unknown>,
): RoutingFlows | null =>
	!hasAlertFlows
		? { _tag: "Loaded", flows: [] }
		: AsyncResult.isSuccess(read)
			? { _tag: "Loaded", flows: Arr.map(read.value, flowRefOf) }
			: AsyncResult.isFailure(read) && !read.waiting
				? { _tag: "Failed" }
				: null

/** The org's flows could not be read: whether one routes a rule is unknown. */
export const isRoutingUnknown = (routing: RoutingFlows | null): boolean =>
	routing !== null && routing._tag === "Failed"

/** The first enabled live flow that reads `ruleId`; a shadow flow leaves the rule alerting. */
export const routingFlowOf = (routing: RoutingFlows | null, ruleId: string | null): Option.Option<FlowRef> =>
	ruleId === null || routing === null || routing._tag === "Failed"
		? Option.none()
		: Arr.findFirst(
				routing.flows,
				(flow) => flow.enabled && flow.mode === "live" && Arr.contains(flow.ruleIds, ruleId),
			)

/** Every rule an enabled live flow routes; empty until the flows are read. */
export const flowRoutedRuleIds = (routing: RoutingFlows | null): ReadonlySet<string> =>
	new Set(
		routing === null || routing._tag === "Failed"
			? []
			: Arr.flatMap(routing.flows, (flow) =>
					flow.enabled && flow.mode === "live" ? flow.ruleIds : [],
				),
	)
