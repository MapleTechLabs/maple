import * as CH from "@maple/query-engine/ch"
import { MAX_SPARKLINES_POINTS, parseWarehouseDateTime } from "@maple/query-client"
import type { TimeBounds } from "../../lib/time"
import { isMetricType } from "../../lib/units"
import { Number as Num, DateTime, Effect, Schema, Array as Arr, Option } from "effect"
import { localParams, queryRows } from "../../data/local-query"
import { foldCatalogRows } from "./catalog"

// The Metrics page's queries.

export const SummaryRow = Schema.Struct({
	metricType: Schema.String,
	metricCount: Schema.Number,
	dataPointCount: Schema.Number,
})
export type SummaryRow = typeof SummaryRow.Type

export const SparklinePoint = Schema.Struct({
	bucket: Schema.String,
	avgValue: Schema.Number,
	sumValue: Schema.Number,
	dataPointCount: Schema.Number,
})
export type SparklinePoint = typeof SparklinePoint.Type

/** The batched previews, by metric name in arrival order (`ReadonlyMap` as data). */
export const MetricSparkline = Schema.Struct({
	metricName: Schema.String,
	points: Schema.Array(SparklinePoint),
})
export type MetricSparkline = typeof MetricSparkline.Type

/** One sparkline query per metric type: `[metricType, metricNames]`, sorted by type. */
export const SparklineGroup = Schema.Tuple([Schema.String, Schema.Array(Schema.String)])
export type SparklineGroup = typeof SparklineGroup.Type

/** The catalog over the hourly rollup (the service filter is client-side). */
export const fetchMetricsList = (
	filters: Readonly<{ type: string | undefined; search: string | undefined }>,
	bounds: TimeBounds,
	apiBase: string,
) =>
	Effect.map(
		queryRows(
			CH.compile(
				CH.listMetricsQuery({
					...Option.match(Option.fromUndefinedOr(filters.type), {
						onNone: () => undefined,
						onSome: (type) => ({ metricType: type }),
					}),
					...Option.match(Option.fromUndefinedOr(filters.search), {
						onNone: () => undefined,
						onSome: (search) => ({ search }),
					}),
					limit: 500,
				}),
				localParams(bounds),
			),
			apiBase,
		),
		foldCatalogRows,
	)

/** Per-type metric and datapoint counts. */
export const fetchMetricsSummary = (service: string | undefined, bounds: TimeBounds, apiBase: string) =>
	Effect.map(
		queryRows(
			CH.compile(
				CH.metricsSummaryQuery(service === undefined ? {} : { serviceName: service }),
				localParams(bounds),
			),
			apiBase,
		),
		(rows): ReadonlyArray<SummaryRow> =>
			Arr.map(rows, (r) => ({
				metricType: r.metricType,
				metricCount: r.metricCount,
				dataPointCount: r.dataPointCount,
			})),
	)

/** Sparklines: chunked per metric type to stay inside the SQL row cap, folded into points by metric. */
export const fetchSparklines = (
	groups: ReadonlyArray<SparklineGroup>,
	bounds: TimeBounds,
	bucketSeconds: number,
	apiBase: string,
) =>
	Effect.gen(function* () {
		const startMs = parseWarehouseDateTime(bounds.startTime)
		const endMs = parseWarehouseDateTime(bounds.endTime)
		const spanMs =
			Number.isNaN(startMs) || Number.isNaN(endMs)
				? 0
				: Num.ReducerMax.combine(0, Num.subtract(endMs, startMs))
		// If even a single metric would exceed MAX_SPARKLINES_POINTS buckets, coarsen bucketSeconds so
		// no batch silently drops recent data at the SQL row cap.
		const effectiveBucketSeconds = Num.ReducerMax.combine(
			Num.ReducerMax.combine(1, bucketSeconds),
			Math.ceil(
				Num.divideUnsafe(
					Num.divideUnsafe(spanMs, 1000),
					Num.ReducerMax.combine(1, Num.subtract(MAX_SPARKLINES_POINTS, 2)),
				),
			),
		)
		const params = { ...localParams(bounds), bucketSeconds: effectiveBucketSeconds }
		// Account for both partial edge buckets when sizing each batch against the SQL cap.
		const maxBucketsPerMetric = Num.ReducerMax.combine(
			1,
			Num.sum(Math.ceil(Num.divideUnsafe(spanMs, Num.multiply(effectiveBucketSeconds, 1000))), 2),
		)
		const maxMetricsPerBatch = Num.ReducerMax.combine(
			1,
			Math.floor(Num.divideUnsafe(MAX_SPARKLINES_POINTS, maxBucketsPerMetric)),
		)
		const batches = Arr.flatMap(groups, ([metricType, metricNames]) =>
			isMetricType(metricType)
				? Arr.map(Arr.chunksOf(metricNames, maxMetricsPerBatch), (chunk) => ({
						metricType,
						metricNames: chunk,
					}))
				: [],
		)
		const results = yield* Effect.forEach(
			batches,
			({ metricType, metricNames }) =>
				queryRows(
					CH.compile(
						CH.metricsSparklinesQuery({ metricType, metricNames: [...metricNames] }),
						params,
					),
					apiBase,
				),
			{ concurrency: 4 },
		)
		const points = new Map<string, Array<SparklinePoint>>()
		Arr.forEach(results.flat(), (row) => {
			const point = {
				bucket: DateTime.formatIso(row.bucket),
				avgValue: row.avgValue,
				sumValue: row.sumValue,
				dataPointCount: row.dataPointCount,
			}
			const list = points.get(row.metricName)
			if (list) list.push(point)
			else points.set(row.metricName, [point])
		})
		return Arr.map([...points.entries()], ([metricName, list]): MetricSparkline => ({
			metricName,
			points: list,
		}))
	})
