import type { TimeseriesPoint, TracesTimeseriesQuery } from "@maple/domain/query-engine"
import { ENGINE_UNGROUPED_GROUP_KEY } from "@maple/query-client"
import { Number as Num, Array as Arr, DateTime, Option, Record as Rec, String as Str } from "effect"
import { floorToBucketMs } from "../datetime"

export interface BucketFillOptions {
	readonly startMs: number
	readonly endMs: number
	readonly bucketSeconds: number
}

const TINYBIRD_DATETIME_RE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)?$/

const buildBucketTimeline = (startMs: number, endMs: number, bucketSeconds: number): string[] => {
	const bucketMs = Num.multiply(bucketSeconds, 1000)
	const firstBucketMs = floorToBucketMs(startMs, bucketSeconds)
	const lastBucketMs = floorToBucketMs(endMs, bucketSeconds)
	const timeline: string[] = []

	for (
		let bucketMsCursor = firstBucketMs;
		bucketMsCursor <= lastBucketMs;
		bucketMsCursor = Num.sum(bucketMsCursor, bucketMs)
	) {
		timeline.push(DateTime.formatIso(DateTime.makeUnsafe(bucketMsCursor)))
	}

	return timeline
}

export const normalizeBucket = (bucket: string | Date | DateTime.Utc): string => {
	if (DateTime.isDateTime(bucket)) {
		return DateTime.formatIso(bucket)
	}
	if (bucket instanceof Date) {
		return bucket.toISOString()
	}

	const raw = Str.trim(bucket)
	if (!raw) {
		return raw
	}

	const tinybirdDateTimeMatch = Str.match(TINYBIRD_DATETIME_RE)(raw)
	if (Option.isSome(tinybirdDateTimeMatch)) {
		const [, datePart, timePart, fractional = ""] = tinybirdDateTimeMatch.value
		const normalized = DateTime.make(`${datePart}T${timePart}${fractional}Z`)
		if (Option.isSome(normalized)) {
			return DateTime.formatIso(normalized.value)
		}
	}

	const parsed = DateTime.make(raw)
	if (Option.isSome(parsed)) {
		return DateTime.formatIso(parsed.value)
	}

	return raw
}

interface SeriesRow {
	readonly bucket: string | Date | DateTime.Utc
	readonly groupName: string
}

/** Use the same inclusive, epoch-aligned grid for every chart. */
function groupRows<T extends SeriesRow>(
	rows: ReadonlyArray<T>,
	{ startMs, endMs, bucketSeconds }: BucketFillOptions,
	write: (series: Map<string, number>, row: T) => void,
	emptySeries: Readonly<Record<string, number>> = {},
): Array<TimeseriesPoint> {
	const byBucket = new Map<string, Map<string, number>>()
	for (const row of rows) {
		const bucket = normalizeBucket(row.bucket)
		let series = byBucket.get(bucket)
		if (series === undefined) {
			series = new Map()
			byBucket.set(bucket, series)
		}
		write(series, row)
	}
	return Arr.map(buildBucketTimeline(startMs, endMs, bucketSeconds), (bucket) => {
		// Treat group names such as "__proto__" as ordinary data properties.
		const series = byBucket.get(bucket)
		return { bucket, series: series ? Rec.fromEntries(series) : { ...emptySeries } }
	})
}

export function groupTimeSeriesRows<T extends SeriesRow>(
	rows: ReadonlyArray<T>,
	valueExtractor: (row: T) => number,
	fill: BucketFillOptions,
): Array<TimeseriesPoint> {
	return groupRows(rows, fill, (series, row) => {
		series.set(row.groupName, valueExtractor(row))
	})
}

interface TraceMetricsRow extends SeriesRow {
	readonly count: number
	readonly avgDuration: number
	readonly p50Duration: number
	readonly p95Duration: number
	readonly p99Duration: number
	readonly errorRate: number
	readonly apdexScore: number
	readonly estimatedSpanCount: number
}

const emptyMetrics = {
	count: 0,
	avg_duration: 0,
	p50_duration: 0,
	p95_duration: 0,
	p99_duration: 0,
	error_rate: 0,
	apdex: 0,
	estimated_span_count: 0,
}

export function groupAllMetricsTimeSeriesRows(
	rows: ReadonlyArray<TraceMetricsRow>,
	fill: BucketFillOptions,
	groupBy: TracesTimeseriesQuery["groupBy"],
): Array<TimeseriesPoint> {
	// A cache fill may be empty or contain only a service literally named "all".
	const isGrouped = Arr.some(groupBy ?? [], (key) => key !== "none")
	const metricKey = (metric: string, groupName: string) =>
		isGrouped ? `${metric}::${groupName || ENGINE_UNGROUPED_GROUP_KEY}` : metric

	return groupRows(
		rows,
		fill,
		(series, row) => {
			series.set(metricKey("count", row.groupName), row.count)
			series.set(metricKey("avg_duration", row.groupName), row.avgDuration)
			series.set(metricKey("p50_duration", row.groupName), row.p50Duration)
			series.set(metricKey("p95_duration", row.groupName), row.p95Duration)
			series.set(metricKey("p99_duration", row.groupName), row.p99Duration)
			series.set(metricKey("error_rate", row.groupName), row.errorRate)
			series.set(metricKey("apdex", row.groupName), row.apdexScore)
			series.set(metricKey("estimated_span_count", row.groupName), row.estimatedSpanCount)
		},
		isGrouped ? {} : emptyMetrics,
	)
}
