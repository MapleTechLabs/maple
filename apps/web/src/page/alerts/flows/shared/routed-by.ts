import { AlertFlowId } from "@maple/domain/http"
import { AlertFlowMode } from "@maple/domain/alert-flows"
import { button } from "@maple/views/ui/button"
import { hstack } from "@maple/views/ui/stack"
import { textLink } from "@maple/views/ui/text-link"
import { typography } from "@maple/views/ui/typography"
import { Array as Arr, Effect, Option, Schema } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { flowHref, listFlows } from "./data"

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

export const fetchFlowRefs = listFlows.pipe(
	Effect.map((flows): RoutingFlows => ({
		_tag: "Loaded",
		flows: Arr.map(flows, (flow) => ({
			id: flow.id,
			name: flow.name,
			enabled: flow.enabled,
			mode: flow.mode,
			ruleIds: flow.rule_ids,
		})),
	})),
	Effect.orElseSucceed((): RoutingFlows => ({ _tag: "Failed" })),
)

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

/** Said where "Routed by" would be when the flows could not be read. */
export const routingUnknownLine = <M>(h: HtmlBuilder<M>, onRetry: M): Html =>
	hstack(h, { gap: "2", wrap: true }, [
		typography(h, { size: "xs", tone: "warning", as: "p" }, [
			"Couldn't load alert flows, so whether one routes this rule is unknown.",
		]),
		button(h, { size: "sm", variant: "outline", attributes: [h.OnClick(onRetry)] }, ["Try again"]),
	])

/** "Routed by <flow>", the flow a link. */
export const routedByLine = <M>(h: HtmlBuilder<M>, flow: FlowRef): Html =>
	typography(h, { size: "sm", as: "p", attributes: [h.DataAttribute("slot", "routed-by")] }, [
		"Routed by ",
		textLink(h, { href: flowHref(flow.id) }, [flow.name]),
	])
