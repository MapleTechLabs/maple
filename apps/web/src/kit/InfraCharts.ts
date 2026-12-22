import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { hiddenNamesIn } from "@maple/views/charts/chart"
import { ChartError, ChartLoading } from "@maple/views/kit/ChartState"
import * as Chart from "@maple/views/kit/charts/Chart"
import type { ChartRuntime, ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { type InfraSeriesInfo, MetricChart, TitledHeader } from "@maple/views/kit/charts/InfraMetricChart"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Panel } from "@maple/views/kit/Panel"
import { type ChartAbsolute, formatSeriesValue } from "@maple/views/lib/infra-chart-units"
import { AsyncResult } from "effect/reactivity"
import { Array as Arr, Option, String as Str } from "effect"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import type { SeriesData } from "./series"
import { SeriesLegend, type SeriesLegendItem } from "./SeriesLegend"

// The infra chart cards (Effect UI): `page/kit/k8s-chart`'s Kubernetes metric card and
// `page/kit/series-legend`' host series legend. Multi-series legends are interactive: hover dims
// siblings to isolate one series, click toggles a series off/on.

const K8S_CHART_HEIGHT = 280

export const interactiveSeriesLegendItem = <M>(
	info: InfraSeriesInfo,
	name: string,
	hidden: ReadonlyArray<string>,
	onMessage: ((message: Chart.Message) => M) | undefined,
): Partial<SeriesLegendItem<M>> => {
	const canInteract = onMessage !== undefined && info.series.length > 1
	if (!canInteract) return {}
	const isHidden = hidden.includes(name)
	const isActive = info.focusedKey === name
	const isMuted = isHidden || (info.focusedKey !== null && !isActive)
	const keys = [...info.series]
	return {
		isHidden,
		isActive,
		isMuted,
		onClick: onMessage(Chart.Message.ToggledLegendSeries({ key: name, keys })),
		onHoverStart: onMessage(Chart.Message.ChangedActiveGroup({ maybeGroup: Option.some(name) })),
		onHoverEnd: onMessage(Chart.Message.ChangedActiveGroup({ maybeGroup: Option.none() })),
		onFocus: onMessage(Chart.Message.ChangedLegendFocus({ maybeKey: Option.some(name) })),
		onBlur: onMessage(Chart.Message.ChangedLegendFocus({ maybeKey: Option.none() })),
	}
}

/** The series legend above a Kubernetes plot. */
export const K8sSeriesSummary =
	<M>(h: Html.H<M>, className = "mb-3") =>
	(info: InfraSeriesInfo, onMessage?: (message: Chart.Message) => M) => {
		const hidden = hiddenNamesIn(info.hiddenKeys, info.series)
		return SeriesLegend(h, {
			className: cn("justify-start", className),
			items: Arr.map(info.series, (name) => {
				const value = info.lastValues[name]
				const label = info.labelFor(name)
				return {
					key: name,
					label,
					title: label,
					color: info.colors.get(name),
					value: Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(value), (value) =>
							formatSeriesValue(value, info.unit, name, info.absolute),
						),
					),
					...interactiveSeriesLegendItem(info, name, hidden, onMessage),
				}
			}),
		})
	}

/** The host chart's legend: up to eight series, long names cut in the middle, hover to isolate & click to toggle. */
export const HostSeriesSummary =
	<M>(h: Html.H<M>) =>
	(info: InfraSeriesInfo, onMessage?: (message: Chart.Message) => M) => {
		const hidden = hiddenNamesIn(info.hiddenKeys, info.series)
		return SeriesLegend(h, {
			className: "justify-start px-2 pb-1.5 lg:justify-end",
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
					...interactiveSeriesLegendItem(info, name, hidden, onMessage),
				}
			}),
		})
	}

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
		/** Try again on a failed read; without one there is nothing to re-read. */
		onRetry?: M | undefined
	}>

/** "Couldn't load memory": the metric's name mid-sentence, an acronym left as it is. */
export const chartFailureTitle = (label: string): string =>
	`Couldn't load ${/^[A-Z][a-z]/.test(label) ? Str.uncapitalize(label) : label}`

/** One Kubernetes metric in a chart card, 280 tall, with its series legend. */
export const K8sChart = <M>(h: Html.H<M>, options: K8sChartOptions<M>) => {
	const height = options.height ?? K8S_CHART_HEIGHT
	const { theme } = options
	const failed = (failure: LoadFailure) =>
		ChartError(h, {
			height,
			failure,
			title: chartFailureTitle(options.title ?? options.seriesLabel),
			onRetry: options.onRetry,
		})
	return AsyncResult.matchWithError(options.series, {
		onInitial: () => ChartLoading(h, { variant: "area", height }),
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onError: failed,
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
