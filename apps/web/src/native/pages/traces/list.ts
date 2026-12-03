// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { resolveWindow } from "../../../data/time-range"
import { defineNativePage, type NativePageSpec } from "../../island"
import { DEFAULT_PRESET, TracesListPage, TracesListProps } from "./TracesListPage"
import { preloadQuery } from "../../queries/define"
import { ReadTracesFacets } from "../../queries/traces"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const tracesListPageSpec: NativePageSpec<"Traces", TracesListProps> = {
	routes: ["Traces"],
	propsSchema: TracesListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Traces", isPageHeading: true }],
	// A link warms the rail's facets for the snapped window, as the Foldkit page did.
	preload: (route, envelope, nowMs) => [
		preloadQuery(ReadTracesFacets, {
			orgId: envelope.context.orgId,
			window: resolveWindow(
				{
					startTime: route.search.startTime,
					endTime: route.search.endTime,
					preset: route.search.timePreset ?? DEFAULT_PRESET,
					snap: true,
					timeZone: envelope.context.timeZone,
				},
				nowMs,
			),
		}),
	],
}

/** `/traces`: one instance per org; search changes arrive as props. */
export const page = defineNativePage("TracesList", TracesListPage, tracesListPageSpec)
