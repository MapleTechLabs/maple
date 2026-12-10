// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../../island"
import { FLOW_BREADCRUMBS, FlowEditorProps } from "./def"
import { FlowEditorPage } from "./FlowEditorPage"

type FlowRoutes = "AlertFlowNew" | "AlertFlow"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const flowEditorPageSpec: NativePageSpec<FlowRoutes, FlowEditorProps> = {
	routes: ["AlertFlowNew", "AlertFlow"],
	// One instance per flow, or per new flow's seed.
	key: (route) =>
		route._tag === "AlertFlow"
			? route.flowId
			: `new:${route.search.template ?? ""}:${route.search.fromRule ?? ""}`,
	propsSchema: FlowEditorProps,
	props: (route, envelope) => ({
		flowId: route._tag === "AlertFlow" ? route.flowId : null,
		search: route._tag === "AlertFlowNew" ? route.search : {},
		...envelope,
	}),
	breadcrumbs: FLOW_BREADCRUMBS,
}

/** `/alerts/flows/new` and `/alerts/flows/:flowId`. */
export const page = defineNativePage("AlertFlowEditor", FlowEditorPage, flowEditorPageSpec)
