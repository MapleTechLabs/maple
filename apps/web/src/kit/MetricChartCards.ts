// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A detail page's grid of bucketed metric charts (Effect UI), as
 * `page/infra-integrations/kit/metric-charts`: one card per chart, two columns from `lg`.
 */
import type { Html } from "effect/ui/html"
import type * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { ChartLoading } from "@maple/views/kit/ChartState"
import { InfraMetricChart, infraMetricModel } from "@maple/views/kit/charts/InfraMetricChart"
import { gridClass } from "@maple/views/kit/grid.helpers"
import { Array as Arr } from "effect"
import { type MetricChart, metricChartRows } from "../pages/infra-integrations/model/kit/metric-charts"
import { ChartCard } from "./ChartCard"
import { SeriesLegend } from "./SeriesLegend"

export type { MetricChart } from "../pages/infra-integrations/model/kit/metric-charts"

const GRID = gridClass({ cols: 1, lg: 2, gap: "4" })

/** The grid's skeleton: `count` line charts loading. */
export const MetricChartsLoading = <M>(h: Html.H<M>, count: number) =>
	h.div.class(GRID).children(...Arr.makeBy(count, () => ChartLoading(h, { variant: "line", height: 256 })))

export type MetricChartCardsOptions<Row, M> = Readonly<{
	/** Prefixes the chart and gradient ids. */
	idPrefix: string
	/** Charts sharing it move their hover crosshair together. */
	linkedChartId: string
	charts: ReadonlyArray<MetricChart<Row>>
	buckets: ReadonlyArray<Row>
	models: Readonly<Record<string, Chart.Model>>
	initChart: Chart.Model
	onChart: (chartId: string, message: Chart.Message) => M
	theme: ThemeColors
	timeZone: string
	isWaiting: boolean
	/** Keep missing buckets as gaps instead of joining the readings around them. */
	gaps?: boolean | undefined
}>

/** One card per chart over the same buckets. */
export const MetricChartCards = <Row extends { readonly bucket: string }, M>(
	h: Html.H<M>,
	options: MetricChartCardsOptions<Row, M>,
) => {
	const xDomain = Arr.map(options.buckets, (row) => row.bucket)
	return h.div.class(GRID).children(
		...Arr.map(options.charts, (chart, index) => {
			const { spec, info } = infraMetricModel({
				rows: metricChartRows(chart, options.buckets),
				unit: chart.unit,
				xDomain,
				theme: options.theme,
				timeZone: options.timeZone,
				gradientPrefix: `${options.idPrefix}-${index}`,
				gaps: options.gaps,
			})
			// A lone series is named by the card title; two or more need their swatches.
			const legend =
				chart.series.length > 1
					? SeriesLegend(h, {
							swatch: "line",
							items: Arr.map(chart.series, ([label]) => ({
								key: label,
								label,
								color: info.colors.get(label),
							})),
						})
					: undefined
			return ChartCard(h, { title: chart.id, legend }, [
				InfraMetricChart(h, {
					model: options.models[chart.id] ?? options.initChart,
					onMessage: (message) => options.onChart(chart.id, message),
					chartId: `${options.idPrefix}-${index}`,
					spec,
					linkedChartId: options.linkedChartId,
					isWaiting: options.isWaiting,
				}),
			]).key(chart.id)
		}),
	)
}
