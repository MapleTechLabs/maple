// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { formatWarehouseDateTime } from "@maple/query-client"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import type { Message as ChartMessage, Model as ChartModel } from "@maple/views/charts/chart"
import { makeBucketAxis } from "@maple/views/charts/plot/bucket-axis"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ChartEmpty, ChartLoading } from "@maple/views/kit/ChartState"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { PanelHeader } from "@maple/views/kit/Panel"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { metricValue, toolChartTitle, toolMetricLabel } from "@maple/web-data/lib/tool-analytics"
import { Number as Num, Array as Arr, Order, Option } from "effect"
import type { ToolMetric, ToolPercentile, ToolSeriesPoint } from "./tools/model"
import { durationSeries } from "./tools/plot"
import { SeriesLegend } from "./SeriesLegend"
import { ToolPlot } from "./ToolPlot"

// A tool series chart in a bare chart card (Effect UI), as `page/kit/tools/series-chart`'s
// `seriesChart`: the metric as its heading, the scope in the primary, the bucket note.

const PLOT_HEIGHT = 220
const CHART_EMPTY_MESSAGE = "No data for this metric in this window"

const seriesFor = (metric: ToolMetric, percentile: ToolPercentile) =>
	metric === "duration"
		? durationSeries(percentile)
		: [{ key: metric, label: toolMetricLabel(metric, percentile), token: "--primary" }]

/** "1h" / "5m": the bucket width, as a chart note. */
const bucketLabel = (ms: number): string =>
	ms >= 3_600_000
		? `${Num.round(Num.divideUnsafe(ms, 3_600_000), 0)}h`
		: `${Num.round(Num.divideUnsafe(ms, 60_000), 0)}m`

export type SeriesChartOptions<M> = Readonly<{
	chartId: string
	series: ReadonlyArray<ToolSeriesPoint>
	metric: ToolMetric
	percentile: ToolPercentile
	tool: string | undefined
	model: string | undefined
	isLoading: boolean
	failure: LoadFailure | undefined
	isWaiting: boolean
	theme: ThemeColors
	timeZone: string
	/** The plot's crosshair and tooltip; the owner folds its messages with the chart's `update`. */
	chart: ChartModel
	onChart: (message: ChartMessage) => M
}>

const rowsOf = <M>(options: SeriesChartOptions<M>) =>
	Arr.map(
		Arr.sort(
			options.series,
			Order.mapInput(Order.Number, (point: ToolSeriesPoint) => point.bucket),
		),
		(point) => ({
			bucket: formatWarehouseDateTime(point.bucket),
			[options.metric]: metricValue(point, options.metric, options.percentile),
			p50: point.p50,
			p90: point.p90,
			p95: point.p95,
		}),
	)

export const SeriesChart = <M>(h: Html.H<M>, options: SeriesChartOptions<M>) => {
	const rows = rowsOf(options)
	const axis = makeBucketAxis(
		Arr.map(rows, (row) => row.bucket),
		options.timeZone,
	)
	const scopeParts = Arr.filter([options.tool, options.model], (part): part is string => part !== undefined)
	const plotted = seriesFor(options.metric, options.percentile)
	const title = toolChartTitle({
		metric: options.metric,
		percentile: options.percentile,
		...Option.match(Option.fromUndefinedOr(options.tool), {
			onNone: () => undefined,
			onSome: (tool) => ({ tool }),
		}),
		...Option.match(Option.fromUndefinedOr(options.model), {
			onNone: () => undefined,
			onSome: (model) => ({ model }),
		}),
	})
	const bucketMs = axis.stepMs ?? null
	return h.section
		.attrs({
			"aria-busy": options.isWaiting ? "true" : undefined,
			class: cn(
				vstackClass({ shrink: true }),
				"gap-4 border-b border-border px-6 py-5",
				refreshingClass(options.isWaiting),
			),
		})
		.children(
			PanelHeader(h, {
				title: toolMetricLabel(options.metric, options.percentile),
				scope:
					scopeParts.length === 0
						? undefined
						: h.span.class("contents").children(
								Arr.map(scopeParts, (part) =>
									h.span
										.key(part)
										.class("contents font-mono text-xs")
										.children(
											Typography(h, { size: "xs", tone: "subtle" })
												.attr("aria-hidden", "true")
												.children("·"),
											Typography(h, { tone: "primary" }).children(part),
										),
								),
							),
				action: h.span.class("contents").children(
					plotted.length > 1 &&
						SeriesLegend(h, {
							items: Arr.map(plotted, (entry) => ({
								key: entry.key,
								label: entry.label,
								color: `var(${entry.token})`,
							})),
						}),
					Typography(h, { size: "2xs", tone: "subtle", mono: true }).children(
						bucketMs === null ? [] : [`${bucketLabel(bucketMs)} buckets`],
					),
				),
				divided: false,
				className: cn("px-3 pt-2.5", "px-0 pt-0"),
			}),
			options.failure !== undefined
				? ErrorState(h, { failure: options.failure, title: `Couldn't load ${title}` })
				: options.isLoading && rows.length === 0
					? ChartLoading(h, { variant: "line", height: PLOT_HEIGHT })
					: rows.length === 0
						? ChartEmpty(h, { height: PLOT_HEIGHT }, [CHART_EMPTY_MESSAGE])
						: ToolPlot(h, {
								chartId: options.chartId,
								ariaLabel: title,
								height: PLOT_HEIGHT,
								rows,
								series: plotted,
								format: options.metric,
								tickCount: null,
								marginTop: 4,
								theme: options.theme,
								timeZone: options.timeZone,
								model: options.chart,
								onMessage: options.onChart,
							}),
		)
}
