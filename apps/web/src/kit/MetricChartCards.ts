// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A detail page's grid of bucketed metric charts (Effect UI), as
 * `page/infra-integrations/kit/metric-charts`: one card per chart, two columns from `lg`,
 * with interactive multi-series legends, synced crosshair, and drag-to-zoom.
 */
import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import * as Chart from "@maple/views/charts/chart"
import { asChartUnit } from "@maple/views/charts/definitions/infra-metric"
import { infraSeriesBucketValues } from "@maple/views/charts/infra-metric-series"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { ChartLoading } from "@maple/views/kit/ChartState"
import { Badge } from "@maple/views/kit/Display"
import { focusedSeriesOf, InfraMetricChart, infraMetricModel } from "@maple/views/kit/charts/InfraMetricChart"
import {
	encodeLinkedReadout,
	LINKED_CURSOR_STYLE,
	LINKED_READOUT_ATTR,
	LINKED_READOUT_VALUE_ATTR,
	LINKED_ZOOM_CLASS,
	type LinkedCursorMessage,
	MountLinkedZoom,
} from "@maple/views/kit/charts/LinkedCursor"
import { gridClass } from "@maple/views/kit/grid.helpers"
import { styleText } from "@maple/views/kit/style-text"
import { formatValueWithUnit } from "@maple/views/lib/infra-chart-units"
import { Array as Arr } from "effect"
import { type MetricChart, metricChartRows } from "../pages/infra-integrations/model/kit/metric-charts"
import { ChartCard } from "./ChartCard"
import { interactiveSeriesLegendItem } from "./InfraCharts"
import { SeriesLegend } from "./SeriesLegend"

export type { MetricChart } from "../pages/infra-integrations/model/kit/metric-charts"

const GRID = gridClass({ cols: 1, lg: 2, gap: "4" })

/** The grid's skeleton: `count` line charts loading. */
export const MetricChartsLoading = <M>(h: Html.H<M>, count: number) =>
	h.div.class(GRID).children(...Arr.makeBy(count, () => ChartLoading(h, { variant: "line", height: 256 })))

export type MetricChartCardsOptions<Row, M> = Readonly<{
	/** Prefixes the chart and gradient ids. */
	idPrefix: string
	/** Charts sharing it move their hover crosshair and drag-to-zoom band together. */
	linkedChartId: string
	charts: ReadonlyArray<MetricChart<Row>>
	buckets: ReadonlyArray<Row>
	models: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	onChart: (chartId: string, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
	theme: ThemeColors
	timeZone: string
	isWaiting: boolean
}>

/** One card per chart over the same buckets, with synced crosshair, live readouts, and drag-to-zoom. */
export const MetricChartCards = <Row extends { readonly bucket: string }, M>(
	h: Html.H<M>,
	options: MetricChartCardsOptions<Row, M>,
) => {
	const xDomain = Arr.map(options.buckets, (row) => row.bucket)
	return h.div
		.attrs({
			class: cn(GRID, LINKED_ZOOM_CLASS),
			style: styleText(LINKED_CURSOR_STYLE),
		})
		.onMount(MountLinkedZoom({ timeZone: options.timeZone }).pipe(Mount.map(options.onLinkedCursor)))
		.children(
			...Arr.map(options.charts, (chart, index) => {
				const model = options.models[chart.id] ?? options.initChart
				const onMessage = (message: Chart.Message) => options.onChart(chart.id, message)
				const rows = metricChartRows(chart, options.buckets)
				const unit = asChartUnit(chart.unit)
				const { spec, info } = infraMetricModel({
					rows,
					unit,
					xDomain,
					hiddenKeys: model.hiddenKeys,
					focusedKey: focusedSeriesOf(model),
					theme: options.theme,
					timeZone: options.timeZone,
					gradientPrefix: `${options.idPrefix}-${index}`,
				})
				const readoutPoints = infraSeriesBucketValues(rows, false, model.hiddenKeys)
				const liveReadout =
					readoutPoints.length === 0
						? undefined
						: h.span
								.attrs({
									class: "group/readout inline-flex items-center",
									[LINKED_READOUT_ATTR]: encodeLinkedReadout(
										Arr.map(readoutPoints, (point) => ({
											ms: point.ms,
											value: formatValueWithUnit(point.value, unit),
										})),
									),
								})
								.children(
									Badge(h, {
										variant: "meta",
										size: "xs",
										mono: true,
										className:
											"hidden tabular-nums empty:hidden group-data-[hovering=true]/readout:inline-flex",
									}).attr(LINKED_READOUT_VALUE_ATTR, ""),
								)
				const legend =
					info.series.length > 1
						? SeriesLegend(h, {
								swatch: "line",
								items: Arr.map(info.series, (name) => ({
									key: name,
									label: info.labelFor(name),
									color: info.colors.get(name),
									...interactiveSeriesLegendItem(info, name, model.hiddenKeys, onMessage),
								})),
							})
						: undefined
				return ChartCard(h, { title: chart.id, scope: liveReadout, legend }, [
					InfraMetricChart(h, {
						model,
						onMessage,
						chartId: `${options.idPrefix}-${index}`,
						spec,
						linkedChartId: `${options.linkedChartId}-${index}`,
						isWaiting: options.isWaiting,
					}),
				]).key(chart.id)
			}),
		)
}
