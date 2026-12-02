// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A detail page's grid of bucketed metric charts (Effect UI), as `page/infra-integrations/kit/metric-charts`:
 * one card per chart, two columns from `lg`. The page keeps each chart's Model by its id.
 */
import type { Html } from "@effect/ui/html"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type * as Chart from "@maple/views/kit/charts/Chart"
import { InfraMetricChart, infraMetricSpec } from "@maple/views/kit/charts/InfraMetricChart"
import { ChartLoading } from "@maple/views/kit/ChartState"
import { gridClass } from "@maple/views/ui/grid"
import { Array as Arr } from "effect"
import { type MetricChart, metricChartRows } from "../../page/infra-integrations/kit/metric-charts"
import { ChartCard } from "./ChartCard"

const GRID = gridClass({ cols: 1, lg: 2, gap: "4" })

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
}>

export const MetricChartCards = <Row extends { readonly bucket: string }, M>(
	h: Html.H<M>,
	options: MetricChartCardsOptions<Row, M>,
) => {
	const xDomain = Arr.map(options.buckets, (row) => row.bucket)
	return h.div.class(GRID).children(
		...Arr.map(options.charts, (chart, index) =>
			ChartCard(h, { title: chart.id }, [
				InfraMetricChart(h, {
					model: options.models[chart.id] ?? options.initChart,
					onMessage: (message) => options.onChart(chart.id, message),
					chartId: `${options.idPrefix}-${index}`,
					spec: infraMetricSpec({
						rows: metricChartRows(chart, options.buckets),
						unit: chart.unit,
						xDomain,
						theme: options.theme,
						timeZone: options.timeZone,
						gradientPrefix: `${options.idPrefix}-${index}`,
					}),
					linkedChartId: options.linkedChartId,
					isWaiting: options.isWaiting,
				}),
			]),
		),
	)
}
