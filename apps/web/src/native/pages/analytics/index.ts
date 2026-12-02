// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { resolveWindow } from "../../../data/time-range"
import { defineNativePage, type NativePageSpec } from "../../island"
import { AnalyticsPage, AnalyticsProps } from "./AnalyticsPage"
import { DEFAULT_PRESET } from "./PageView"
import { readsOf } from "./reads"
import { SignalPresenceData } from "@maple/views/data/signal-presence"
import { preloadQuery } from "../../queries/define"
import { GetAnalyticsBreakdowns, ListAnalyticsEvents } from "../../queries/analytics"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const analyticsPageSpec: NativePageSpec<"Analytics", typeof AnalyticsProps.Type> = {
	routes: ["Analytics"],
	propsSchema: AnalyticsProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Web analytics", isPageHeading: true }],
	// A link warms the rail's options and the event names, which every tab reads.
	preload: (route, envelope, nowMs) => {
		const { search } = route
		const { orgId, timeZone } = envelope.context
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
		const reads = readsOf({
			search,
			window: { ...window, nowMs },
			orgId,
			presence: SignalPresenceData.Loading(),
			status: undefined,
			searchSorts: {},
		})
		return [
			preloadQuery(GetAnalyticsBreakdowns, reads.breakdowns),
			preloadQuery(ListAnalyticsEvents, reads.events),
		]
	},
}

/** `/analytics`: web analytics' overview, AI traffic and Search tabs. One instance per org. */
export const page = defineNativePage("Analytics", AnalyticsPage, analyticsPageSpec)
