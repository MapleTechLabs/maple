// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { resolveWindow } from "../../../data/time-range"
import { defineNativePage, type NativePageSpec } from "../../island"
import { overviewFacetsRead } from "../../queries/overview"
import { servicesOverviewRead, servicesSparklinesRead } from "../../queries/services"
import { DEFAULT_PRESET, overviewInput, ServicesListPage, ServicesListProps } from "./ServicesListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const servicesListPageSpec: NativePageSpec<"Services", typeof ServicesListProps.Type> = {
	routes: ["Services"],
	propsSchema: ServicesListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Services", isPageHeading: true }],
	// Back finds the list as it was left; it re-resolves its window and the open anomalies (`Revived`).
	isRevivable: true,
	// A services link warms the overview, sparklines and facets for the snapped window.
	preload: (route, envelope, nowMs) => {
		const { search } = route
		const { orgId, timeZone, pinnedNamespace } = envelope.context
		const window = resolveWindow(
			{
				startTime: search.startTime,
				endTime: search.endTime,
				preset: search.timePreset ?? DEFAULT_PRESET,
				snap: true,
				timeZone,
			},
			nowMs,
		)
		const input = overviewInput(search, window, pinnedNamespace)
		return [
			servicesOverviewRead.preload({ orgId, input }),
			servicesSparklinesRead.preload({ orgId, input }),
			overviewFacetsRead.preload({ orgId, startTime: window.startTime, endTime: window.endTime }),
		]
	},
}

/** `/services`: one instance per org; search changes arrive as props. */
export const listPage = defineNativePage("ServicesList", ServicesListPage, servicesListPageSpec)
