// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../../island"
import { preloadQuery } from "../../../../queries/define"
import { ListAlertFlows } from "../../../../queries/alert-flows"
import { FLOWS_BREADCRUMBS, FlowsListPage, FlowsListProps } from "./FlowsListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const flowsListPageSpec: NativePageSpec<"AlertFlows", FlowsListProps> = {
	routes: ["AlertFlows"],
	propsSchema: FlowsListProps,
	props: (_route, envelope) => envelope,
	breadcrumbs: FLOWS_BREADCRUMBS,
	preload: (_route, { context }) => [preloadQuery(ListAlertFlows, { orgId: context.orgId })],
}

/** `/alerts/flows`: the org's alert flows. */
export const page = defineNativePage("AlertFlows", FlowsListPage, flowsListPageSpec)
