import { ceil, floor } from "@maple/math"
import { trimSparseLeadingBuckets } from "@maple/web-data/warehouse/timeseries-utils"
import { Number as Num, DateTime, Array as Arr, Record as Rec, String as Str } from "effect"
import type { LogVolumeBucket } from "./log-source"

// The volume histogram's buckets, shaped the same whichever source counted them.

/** One timeseries point as the API answers it: a bucket and a count per severity spelling. */
export interface VolumePoint {
	readonly bucket: string
	readonly series: Readonly<Record<string, number>>
}

/** Severities fold case-insensitively (SDKs ship `INFO`, `Info` and `info` side by side). */
export const toVolumeBuckets = (points: ReadonlyArray<VolumePoint>): ReadonlyArray<LogVolumeBucket> =>
	Arr.map(points, (point) => {
		const counts = new Map<string, number>()
		Arr.forEach(Rec.toEntries(point.series), ([key, value]) => {
			const canonical = Str.toUpperCase(key)
			counts.set(canonical, Num.sum(counts.get(canonical) ?? 0, value))
		})
		return { bucket: point.bucket, counts: Rec.fromEntries(counts) }
	})

/**
 * Every bucket start (ISO) from the window's first full bucket to its last, as the dashboard's
 * volume read spells them (`firstFullBucketIso`): a partial leading bucket would draw a near-zero bar.
 */
const bucketTimeline = (startMs: number, endMs: number, bucketSeconds: number): ReadonlyArray<string> => {
	const bucketMs = Num.multiply(bucketSeconds, 1000)
	const first = Num.multiply(ceil(Num.divideUnsafe(startMs, bucketMs)), bucketMs)
	const last = Num.multiply(floor(Num.divideUnsafe(endMs, bucketMs)), bucketMs)
	return Arr.map(
		Arr.range(0, Num.ReducerMax.combine(0, floor(Num.divideUnsafe(Num.subtract(last, first), bucketMs)))),
		(index) => DateTime.formatIso(DateTime.makeUnsafe(Num.sum(first, Num.multiply(index, bucketMs)))),
	)
}

const totalOf = (point: VolumePoint) =>
	Arr.reduce(Rec.values(point.series), 0, (sum, count) => Num.sum(sum, count))

/**
 * Raw `(bucket, severity, count)` rows grouped into zero-filled points over the window, with the
 * sparse leading buckets the dashboard's read also trims (`trimSparseLeadingBuckets`).
 */
export const volumePointsOf = (
	rows: ReadonlyArray<{ readonly bucketMs: number; readonly groupName: string; readonly count: number }>,
	window: Readonly<{ startMs: number; endMs: number; bucketSeconds: number }>,
): ReadonlyArray<VolumePoint> => {
	const series = new Map<string, Record<string, number>>()
	Arr.forEach(rows, (row) => {
		const bucket = DateTime.formatIso(DateTime.makeUnsafe(row.bucketMs))
		series.set(bucket, { ...series.get(bucket), [row.groupName]: row.count })
	})
	const points = Arr.map(bucketTimeline(window.startMs, window.endMs, window.bucketSeconds), (bucket) => ({
		bucket,
		series: series.get(bucket) ?? {},
	}))
	return trimSparseLeadingBuckets(points, totalOf)
}
