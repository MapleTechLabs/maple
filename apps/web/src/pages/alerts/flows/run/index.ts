// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../../island"
import { FlowRunPage, FlowRunProps, RUN_BREADCRUMBS } from "./FlowRunPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const flowRunPageSpec: NativePageSpec<"AlertFlowRun", FlowRunProps> = {
	routes: ["AlertFlowRun"],
	// One instance per run.
	key: (route) => route.runId,
	propsSchema: FlowRunProps,
	props: (route, envelope) => ({ runId: route.runId, ...envelope }),
	breadcrumbs: [...RUN_BREADCRUMBS, { label: "Run" }],
}

/** `/alerts/flows/runs/:runId`: one flow run. */
export const page = defineNativePage("AlertFlowRun", FlowRunPage, flowRunPageSpec)
