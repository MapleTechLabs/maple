import { AlertFlowId } from "@maple/domain/http"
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
	ruleIds: Schema.Array(Schema.String),
})
export type FlowRef = typeof FlowRef.Type

/** The org's flows as references; `null` when they cannot be read. */
export const fetchFlowRefs = listFlows.pipe(
	Effect.map((flows): ReadonlyArray<FlowRef> | null =>
		Arr.map(flows, (flow) => ({
			id: flow.id,
			name: flow.name,
			enabled: flow.enabled,
			ruleIds: flow.rule_ids,
		})),
	),
	Effect.orElseSucceed(() => null),
)

/** The first enabled flow that reads `ruleId`. */
export const routingFlowOf = (
	flows: ReadonlyArray<FlowRef> | null,
	ruleId: string | null,
): Option.Option<FlowRef> =>
	ruleId === null
		? Option.none()
		: Arr.findFirst(flows ?? [], (flow) => flow.enabled && Arr.contains(flow.ruleIds, ruleId))

/** "Routed by <flow>", the flow a link. */
export const routedByLine = <M>(h: HtmlBuilder<M>, flow: FlowRef): Html =>
	typography(h, { size: "sm", as: "p", attributes: [h.DataAttribute("slot", "routed-by")] }, [
		"Routed by ",
		textLink(h, { href: flowHref(flow.id) }, [flow.name]),
	])
