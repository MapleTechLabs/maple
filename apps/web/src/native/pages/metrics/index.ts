// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { resolveWindow } from "../../../data/time-range"
import { CATALOG_LIMIT, TABLE_PAGE_SIZE } from "../../../page/metrics/browse/derive"
import { defineNativePage, type NativePageSpec } from "../../island"
import { metricsListRead, metricsSummaryRead } from "../../queries/metrics"
import { DEFAULT_PRESET, listArgs, MetricsBrowsePage, MetricsBrowseProps } from "./MetricsBrowsePage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const metricsBrowsePageSpec: NativePageSpec<"Metrics", typeof MetricsBrowseProps.Type> = {
	routes: ["Metrics"],
	propsSchema: MetricsBrowseProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Metrics", isPageHeading: true }],
	// A metrics link warms the type counts and the grid's catalog (or the table's first page).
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
		const limit = (search.view ?? "grid") === "grid" ? CATALOG_LIMIT : TABLE_PAGE_SIZE + 1
		return [
			metricsSummaryRead.preload({ orgId, ...window }),
			metricsListRead.preload(listArgs(orgId, search, window, limit)),
		]
	},
}

/** `/metrics`: one instance per org; search changes arrive as props. */
export const browsePage = defineNativePage("MetricsBrowse", MetricsBrowsePage, metricsBrowsePageSpec)
