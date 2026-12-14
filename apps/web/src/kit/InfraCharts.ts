// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { ChartError, ChartLoading } from "@maple/views/kit/ChartState"
import * as Chart from "@maple/views/kit/charts/Chart"
import type { ChartRuntime, ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { type InfraSeriesInfo, MetricChart, TitledHeader } from "@maple/views/kit/charts/InfraMetricChart"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Panel } from "@maple/views/kit/Panel"
import { type ChartAbsolute, formatSeriesValue } from "@maple/views/lib/infra-chart-units"
import { AsyncResult } from "effect/reactivity"
import { Array as Arr, Option } from "effect"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { SeriesData } from "./series"
import { SeriesLegend } from "./SeriesLegend"

// The infra chart cards (Effect UI): `page/kit/k8s-chart`'s Kubernetes metric card and
// `page/kit/series-legend`' host series legend.

const K8S_CHART_HEIGHT = 280

/** The series legend above a Kubernetes plot. */
export const K8sSeriesSummary =
	<M>(h: Html.H<M>, className = "mb-3") =>
	(info: InfraSeriesInfo) =>
		SeriesLegend(h, {
			className: cn("justify-start", className),
			items: Arr.map(info.series, (name) => {
				const value = info.lastValues[name]
				return {
					key: name,
					label: info.labelFor(name),
					color: info.colors.get(name),
					value: Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(value), (value) =>
							formatSeriesValue(value, info.unit, name, info.absolute),
						),
					),
				}
			}),
		})

/** The host chart's legend: up to eight series, long names cut in the middle. */
export const HostSeriesSummary =
	<M>(h: Html.H<M>) =>
	(info: InfraSeriesInfo) =>
		SeriesLegend(h, {
			className: "px-3 py-2",
			maxItems: 8,
			items: Arr.map(info.series, (name) => {
				const value = info.lastValues[name]
				const label = info.labelFor(name)
				return {
					key: name,
					label: MiddleTruncate(h, { text: label, tail: 10 }),
					title: label,
					color: info.colors.get(name),
					value: Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(value), (value) =>
							formatSeriesValue(value, info.unit, name, info.absolute),
						),
					),
				}
			}),
		})

/** A series read as the card shows it: none yet, failed, or rows (and whether it is refreshing). */
export type SeriesRead = AsyncResult.AsyncResult<SeriesData, LoadFailure>

export type K8sChartOptions<M> = Chart.ChartViewOptions<M> &
	Readonly<{
		series: SeriesRead
		chartId: string
		seriesLabel: string
		/** What the chart's shares are of: values then read "45% · 7.2 GB". */
		absolute?: ChartAbsolute | undefined
		/** An eyebrow title beside the legend, for charts not already titled by their section. */
		title?: string | undefined
		showThreshold?: boolean | undefined
		stacked?: boolean | undefined
		linkedChartId?: string | undefined
		height?: number | undefined
		theme: ThemeColors | null
		runtime: ChartRuntime
		timeZone: string
	}>

/** One Kubernetes metric in a chart card, 280 tall, with its series legend. */
export const K8sChart = <M>(h: Html.H<M>, options: K8sChartOptions<M>) => {
	const height = options.height ?? K8S_CHART_HEIGHT
	const { theme } = options
	return AsyncResult.matchWithError(options.series, {
		onInitial: () => ChartLoading(h, { variant: "area", height }),
		onDefect: () => ChartLoading(h, { variant: "area", height }),
		onError: (failure) => ChartError(h, { height }).children(failure.message),
		onSuccess: ({ value: series, waiting }) =>
			theme === null || options.runtime._tag === "Loading"
				? ChartLoading(h, { variant: "area", height })
				: Panel(h, { className: "p-4" }).children(
						MetricChart(h, {
							model: options.model,
							onMessage: options.onMessage,
							chartId: options.chartId,
							rows: series.rows,
							unit: series.unit,
							seriesLabel: options.seriesLabel,
							absolute: options.absolute,
							stacked: options.stacked,
							showThreshold: options.showThreshold,
							linkedChartId: options.linkedChartId,
							header:
								options.title === undefined
									? K8sSeriesSummary(h)
									: TitledHeader(h, options.title, K8sSeriesSummary(h, "")),
							isWaiting: waiting,
							height,
							theme,
							timeZone: options.timeZone,
						}),
					),
	})
}
