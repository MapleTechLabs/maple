// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { nonZeroOr } from "@maple/ui/lib/number"
import * as BarChartModel from "@maple/views/charts/bar-chart"
import type * as Chart from "@maple/views/charts/chart"
import { ChartSpec } from "@maple/views/charts/chart-spec"
import { latencySeries } from "@maple/views/charts/fixed-metric-legend"
import { LATENCY_SERIES } from "@maple/views/charts/fixed-metric-series"
import { LINKED_CURSOR_STYLE } from "@maple/views/charts/linked-cursor"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { BarChart } from "@maple/views/kit/charts/BarChart"
import { FixedMetricChart } from "@maple/views/kit/charts/FixedMetricChart"
import { FixedMetricLegend } from "@maple/views/kit/charts/FixedMetricLegend"
import { LinkedCursorOverlay } from "@maple/views/kit/charts/LinkedCursor"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, Array as Arr, Record as Rec } from "effect"
import type { DbSummary } from "./data"

// The database panel's two plots (Effect UI), as `page/service-map/view-db-charts`: query volume
// over latency. The page keeps both chart Models and folds their messages.

/** The colour tokens the two plots and their chrome read off the theme. */
export const DB_CHART_TOKENS = [
	...Arr.map(LATENCY_SERIES, (entry) => entry.token),
	"--border",
	"--background",
	...BarChartModel.BAR_CHART_TOKENS,
]

const VOLUME_ID = "db-query-volume"
const LATENCY_ID = "db-query-latency"

export type DbChartKey = "volume" | "latency"

export type DbChartsInputs<M> = Readonly<{
	charts: Readonly<Record<DbChartKey, Chart.Model>>
	onChart: (chart: DbChartKey, message: Chart.Message) => M
	/** `null` until the chart runtime and the theme colours are in: the frames stay empty. */
	theme: ThemeColors | null
	timeZone: string
	nowMs: number
}>

const plotBox = <M>(h: Html.H<M>, id: string, chart: View.Content<M> | null) =>
	h.div
		.attrs({ class: "relative h-32 w-full", "data-linked-cursor-chart": id })
		.children(chart, LinkedCursorOverlay(h, id))

const latencyChart = <M>(
	h: Html.H<M>,
	inputs: DbChartsInputs<M>,
	theme: ThemeColors,
	rows: ReadonlyArray<Readonly<Record<string, string | number>>>,
) =>
	FixedMetricChart(h, {
		model: inputs.charts.latency,
		onMessage: (message) => inputs.onChart("latency", message),
		chartId: LATENCY_ID,
		ariaLabel: "Latency percentiles",
		className: "h-full w-full",
		legend: FixedMetricLegend(h, latencySeries(theme)),
		spec: ChartSpec.FixedMetric({
			chart: "Latency",
			rows,
			colors: {
				...Rec.fromEntries(
					Arr.map(LATENCY_SERIES, (entry) => [entry.key, resolveColor(theme, entry.token)]),
				),
				border: resolveColor(theme, "--border"),
				background: resolveColor(theme, "--background"),
			},
			perSecond: false,
			timeZone: inputs.timeZone,
			nowMs: inputs.nowMs,
			gradientPrefix: LATENCY_ID,
			showTooltip: true,
		}),
	})

/** The two plots; empty frames until the chart runtime and theme colours are in. */
export const QueryActivityCharts = <M>(h: Html.H<M>, inputs: DbChartsInputs<M>, response: DbSummary) => {
	const theme = inputs.theme
	// One series named for what the bars are, so the tooltip reads "Queries".
	const volumeRows = Arr.map(response.timeseries, (point) => ({
		bucket: point.bucket,
		Queries: Num.round(nonZeroOr(point.estimatedQueryCount, point.queryCount), 0),
	}))
	const latencyRows = Arr.map(response.timeseries, (point) => ({
		bucket: point.bucket,
		p50LatencyMs: point.p50DurationMs,
		p95LatencyMs: point.p95DurationMs,
	}))
	return h.div.attrs({ class: "space-y-2", style: styleText(LINKED_CURSOR_STYLE) }).children(
		plotBox(
			h,
			VOLUME_ID,
			theme === null
				? null
				: BarChart(h, {
						model: inputs.charts.volume,
						onMessage: (message) => inputs.onChart("volume", message),
						chartId: VOLUME_ID,
						data: volumeRows,
						theme,
						timeZone: inputs.timeZone,
						nowMs: inputs.nowMs,
						className: "h-full w-full",
					}),
		),
		plotBox(h, LATENCY_ID, theme === null ? null : latencyChart(h, inputs, theme, latencyRows)),
	)
}
