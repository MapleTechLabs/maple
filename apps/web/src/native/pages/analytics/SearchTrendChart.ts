// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { styleText } from "@maple/views/kit/style-text"
import { Array as Arr } from "effect"
import { BucketTooltipOf } from "@maple/views/kit/charts/BucketTooltip"
import { PlotFrame } from "@maple/views/kit/charts/PlotFrame"
import type { Html } from "@effect/ui/html"
import type { Message as ChartMessage, Model } from "@maple/views/charts/chart"
import type { ChartSpec } from "@maple/views/charts/chart-spec"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { CHART_HEIGHT, ChartCard, ChartCardMessage } from "../../kit/ChartCard"
import type { SearchConsoleSortKey } from "@maple/domain/http"
import { searchMetricOf, type SearchMetrics } from "./search-metrics"

// The Search tab's trend: the picked tile's metric per Google day, on the traffic chart. One
// metric at a time: impressions run orders of magnitude above clicks and would flatten them.

export type SearchTrendInputs = Readonly<{
	metric: SearchConsoleSortKey
	points: ReadonlyArray<SearchMetrics & Readonly<{ date: string }>>
	theme: ThemeColors
	isNarrow: boolean
}>

/** The chart card's title and the line under it, the same while the trend loads or fails. */
export const searchTrendHeading = (key: SearchConsoleSortKey | null) => {
	const metric = searchMetricOf(key)
	return { title: `${metric.label} per day`, description: metric.hint }
}

export const SearchTrendChart = <M>(
	h: Html.H<M>,
	model: Model,
	inputs: SearchTrendInputs,
	onMessage: (message: ChartMessage) => M,
) => {
	const metric = searchMetricOf(inputs.metric)
	// CTR and position are derived from impressions; clicks and impressions are plain counts.
	const needsImpressions = metric.valueFormat !== "count"
	// Google's days are calendar days; the bucket axis reads them as UTC midnights. A day
	// nobody saw the site has no CTR or position: no reading, which the chart bridges or
	// dashes like any other gap, instead of a drop to zero.
	const points = Arr.map(inputs.points, (point) => ({
		bucket: `${point.date}T00:00:00Z`,
		primary: needsImpressions && point.impressions === 0 ? null : point[metric.key],
	}))
	const spec: ChartSpec = {
		_tag: "AnalyticsTraffic",
		points,
		series: [{ key: "primary", metric: `search-${metric.key}`, label: metric.label }],
		tickMetric: "sessions",
		valueFormat: metric.valueFormat,
		colors: {
			primary: resolveColor(inputs.theme, "--primary"),
			companion: resolveColor(inputs.theme, "--chart-2"),
			border: resolveColor(inputs.theme, "--border"),
			background: resolveColor(inputs.theme, "--background"),
		},
		timeZone: "UTC",
		gradientPrefix: "search-trend",
		isNarrow: inputs.isNarrow,
	}
	return ChartCard(h, searchTrendHeading(inputs.metric), [
		points.length === 0
			? ChartCardMessage(h, "No search data in this window")
			: h.div
					.class("w-full")
					.attr("style", styleText({ height: `${CHART_HEIGHT}px` }))
					.children(
						PlotFrame(h, {
							chartId: "search-trend",
							spec,
							ariaLabel: searchTrendHeading(inputs.metric).title,
							className: "h-full w-full",
							onMessage,
							tooltipBody: BucketTooltipOf(h, model.tooltip),
						}),
					),
	])
}
