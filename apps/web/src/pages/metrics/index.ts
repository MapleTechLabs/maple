// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Num from "effect/Number"
import { resolveWindow } from "../../data/time-range"
import { CATALOG_LIMIT, TABLE_PAGE_SIZE } from "./browse-derive"
import { defineNativePage, type NativePageSpec } from "../../island"
import { DEFAULT_PRESET, listArgs, MetricsBrowsePage, MetricsBrowseProps } from "./MetricsBrowsePage"
import {
	backToMetricsHref,
	CATALOG_ROWS,
	DETAIL_DEFAULT_PRESET,
	MetricDetailPage,
	MetricDetailProps,
} from "./MetricDetailPage"
import { preloadQuery } from "../../queries/define"
import { ListMetrics } from "../../queries/metrics"
import { GetMetricsSummary } from "../../queries/metrics"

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
		const limit = (search.view ?? "grid") === "grid" ? CATALOG_LIMIT : Num.increment(TABLE_PAGE_SIZE)
		return [
			preloadQuery(GetMetricsSummary, { orgId, ...window }),
			preloadQuery(ListMetrics, listArgs(orgId, search, window, limit)),
		]
	},
}

/** `/metrics`: one instance per org; search changes arrive as props. */
export const browsePage = defineNativePage("MetricsBrowse", MetricsBrowsePage, metricsBrowsePageSpec)

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const metricDetailPageSpec: NativePageSpec<"Metric", typeof MetricDetailProps.Type> = {
	routes: ["Metric"],
	key: (route) => `Metric:${route.metricName}`,
	propsSchema: MetricDetailProps,
	props: (route, envelope) => ({ metricName: route.metricName, search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Metrics", href: backToMetricsHref({}) }, { label: "Loading…" }],
	// A metric link warms its catalog rows, which every other read waits on.
	preload: (route, envelope, nowMs) => {
		const { search } = route
		const { orgId, timeZone } = envelope.context
		const window = resolveWindow(
			{
				startTime: search.startTime,
				endTime: search.endTime,
				preset: search.timePreset ?? DETAIL_DEFAULT_PRESET,
				snap: true,
				timeZone,
			},
			nowMs,
		)
		return [
			preloadQuery(ListMetrics, {
				orgId,
				search: route.metricName,
				metricType: undefined,
				limit: CATALOG_ROWS,
				...window,
			}),
		]
	},
}

/** `/metrics/$metricName`: one instance per metric; search changes arrive as props. */
export const metricPage = defineNativePage("MetricDetail", MetricDetailPage, metricDetailPageSpec)
