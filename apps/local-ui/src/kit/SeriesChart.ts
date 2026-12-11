// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import type { Message as ChartMessage, Model as ChartModel } from "@maple/views/charts/chart"
import { AREA_CHART_TOKENS, AreaChart } from "@maple/views/kit/charts/AreaChart"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { type GapFill, pivotSeries, type SeriesPoint } from "../lib/chart-series"
import type { ChartWindow } from "../lib/time"
import { Option } from "effect"

// Local's series chart: the pivot, gap handling and the
// loading / not-enough-data states the detail pages share, drawn as a line chart.

/** The tokens the line chart resolves; a page reads them with `ReadThemeColors`. */
export const SERIES_CHART_TOKENS = AREA_CHART_TOKENS

export type SeriesChartOptions<M> = Readonly<{
	chartId: string
	points: ReadonlyArray<SeriesPoint> | undefined
	window: ChartWindow
	fill: GapFill
	isPending: boolean
	heightClassName?: string
	unit?: string
	/** Metric detail only; other charts keep the default axis. */
	fitYAxisToData?: boolean
	chart: ChartModel
	onChartMessage: (message: ChartMessage) => M
	/** Theme colours with the chart runtime loaded; null until both are ready (the skeleton stays up). */
	theme: ThemeColors | null
	/** The clock the in-flight tail is judged against. */
	nowMs: number
}>

export const SeriesChart = <M>(h: Html.H<M>, options: SeriesChartOptions<M>) => {
	const heightClassName = options.heightClassName ?? "h-56"
	const rows = pivotSeries(options.points ?? [], options.window, options.fill)
	const skeleton = h.div.class("rounded-md border p-3").children(ChartSkeleton(h, "line", heightClassName))
	if (options.isPending) return skeleton
	if (rows.length < 2)
		return h.div
			.class(
				cn(
					"flex items-center justify-center rounded-md border text-sm text-muted-foreground",
					heightClassName,
				),
			)
			.children("No datapoints in this window yet")
	if (options.theme === null) return skeleton
	return h.div.class("rounded-md border p-3").children(
		AreaChart(h, {
			model: options.chart,
			onMessage: options.onChartMessage,
			chartId: options.chartId,
			data: rows,
			theme: options.theme,
			unit: options.unit,
			nowMs: options.nowMs,
			className: cn(heightClassName, "w-full"),
			legend: "visible",
			mark: "line",
			curveType: "monotone",
			...Option.match(Option.fromUndefinedOr(options.fitYAxisToData), {
				onNone: () => undefined,
				onSome: (fitYAxisToData) => ({
					axis: {
						thresholds: [],
						logScale: false,
						softMin: null,
						softMax: null,
						fitYAxisToData,
					},
				}),
			}),
		}),
	)
}
