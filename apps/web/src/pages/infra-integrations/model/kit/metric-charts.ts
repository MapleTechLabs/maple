import type { ChartUnit, LongRow } from "@maple/views/charts/infra-metric-series"
import { Array as Arr } from "effect"

// A detail page's grid of bucketed metric charts, one card per chart, two columns from `lg`.

type Bucketed = { readonly bucket: string }

/** A picked `null` is a gap: that bucket draws nothing for the series. */
export type MetricSeries<Row> = readonly [label: string, pick: (row: Row) => number | null]

export interface MetricChart<Row> {
	/** The card title, and the key of the chart's model. */
	readonly id: string
	readonly unit: ChartUnit
	readonly series: ReadonlyArray<MetricSeries<Row>>
}

/** One long row per (bucket, series), leaving out the gaps. */
export const metricChartRows = <Row extends Bucketed>(
	chart: MetricChart<Row>,
	buckets: ReadonlyArray<Row>,
): ReadonlyArray<LongRow> =>
	Arr.flatMap(buckets, (row) =>
		Arr.flatMap(chart.series, ([label, pick]) => {
			const value = pick(row)
			return value === null ? [] : [{ bucket: row.bucket, attributeValue: label, value }]
		}),
	)
