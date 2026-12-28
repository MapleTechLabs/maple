import * as CH from "@maple/query-engine/ch"
import type { TimeBounds } from "../../lib/time"
import { isCounter, isMetricType } from "../../lib/units"
import { DateTime, Effect, Schema, Array as Arr } from "effect"
import { localParams, queryRows } from "../../data/local-query"
import { foldCatalogRows, type MetricEntry } from "../metrics/catalog"

// The metric detail page's queries.

/** The most series a chart draws. */
const HARD_SERIES_LIMIT = 60

/** The most services the breakdown table lists. */
export const BREAKDOWN_LIMIT = 20

/** The chart draws at most `HARD_SERIES_LIMIT` lines, so the query caps the series too. */
const SERIES_CAP = { groupBy: ["service"], seriesLimit: HARD_SERIES_LIMIT }

export const SeriesPoint = Schema.Struct({
	bucket: Schema.String,
	series: Schema.String,
	value: Schema.Number,
})
export type SeriesPoint = typeof SeriesPoint.Type

export const BreakdownRow = Schema.Struct({
	name: Schema.String,
	avgValue: Schema.Number,
	sumValue: Schema.Number,
	count: Schema.Number,
})
export type BreakdownRow = typeof BreakdownRow.Type

/** The catalog rows for one metric, folded across services. */
export const fetchMetricEntry = (metricName: string, bounds: TimeBounds, apiBase: string) =>
	Effect.map(
		queryRows(
			CH.compile(CH.listMetricsQuery({ exactName: metricName, limit: 50 }), localParams(bounds)),
			apiBase,
		),
		(rows): MetricEntry | null => foldCatalogRows(rows).entries[0] ?? null,
	)

/** The timeseries: counters plot their per-second rate, the rest their average. */
export const fetchMetricTimeseries = (
	entry: MetricEntry,
	bounds: TimeBounds,
	bucketSeconds: number,
	apiBase: string,
) =>
	Effect.gen(function* () {
		const params = { ...localParams(bounds), bucketSeconds, metricName: entry.metricName }
		if (isCounter(entry)) {
			const rows = yield* queryRows(
				CH.compile(
					CH.metricsTimeseriesRateQuery({
						metric: "rate",
						metricName: entry.metricName,
						bucketSeconds,
						...SERIES_CAP,
					}),
					params,
				),
				apiBase,
			)
			return Arr.map(rows, (r): SeriesPoint => ({
				bucket: DateTime.formatIso(r.bucket),
				series: r.groupName || "value",
				value: r.value,
			}))
		}
		const metricType = entry.metricType
		if (!isMetricType(metricType)) return []
		const rows = yield* queryRows(
			CH.compile(CH.metricsTimeseriesQuery({ metric: "avg", metricType, ...SERIES_CAP }), params),
			apiBase,
		)
		return Arr.map(rows, (r): SeriesPoint => ({
			bucket: DateTime.formatIso(r.bucket),
			series: r.groupName || "value",
			value: r.value,
		}))
	})

/**
 * The per-service table. A histogram's rows are what the range observed, read with the
 * chart's bucket as lookback so both count the same samples.
 */
export const fetchMetricBreakdown = (
	entry: MetricEntry,
	bounds: TimeBounds,
	bucketSeconds: number,
	apiBase: string,
) => {
	const metricType = entry.metricType
	if (!isMetricType(metricType)) return Effect.succeed<ReadonlyArray<BreakdownRow>>([])
	return Effect.map(
		queryRows(
			CH.compile(
				CH.metricsBreakdownQuery({
					metricType,
					limit: BREAKDOWN_LIMIT,
					lookbackSeconds: bucketSeconds,
				}),
				{
					...localParams(bounds),
					metricName: entry.metricName,
				},
			),
			apiBase,
		),
		(rows): ReadonlyArray<BreakdownRow> =>
			Arr.map(rows, (r) => ({
				name: r.name,
				avgValue: r.avgValue,
				sumValue: r.sumValue,
				count: r.count,
			})),
	)
}
