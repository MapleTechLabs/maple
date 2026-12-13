import { formatWarehouseDateTime } from "@maple/query-client"
import { inferBucketSeconds } from "@maple/ui/lib/format"
import { SEVERITY_ORDER } from "@maple/ui/lib/severity"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Number as Num, Array as Arr, Record as Rec } from "effect"
import type { LogVolumeBucket } from "../log-source"

export const PAGE_SIZE = 100
export const FETCH_THRESHOLD = 20
export const MAX_RETAINED_LOGS = 2_000
/**
 * The volume strip's bucket target. The bucket ladder is coarse, so 60 lands every window on
 * 40 to 90 columns: wide enough to draw evenly, where 150 gave 288 hairlines over a day.
 */
export const HISTOGRAM_TARGET_POINTS = 60

/**
 * The dragged buckets as a window, the right edge widened by one bucket so the last bar is in.
 * `undefined` for a click without a drag or an unreadable bucket.
 */
export const brushRange = (
	left: string,
	right: string,
	buckets: ReadonlyArray<LogVolumeBucket>,
): { startTime: string; endTime: string } | undefined => {
	const leftMs = toEpochMs(left)
	const rightMs = toEpochMs(right)
	if (Number.isNaN(leftMs) || Number.isNaN(rightMs) || leftMs === rightMs) return undefined
	const bucketMs = Num.multiply(inferBucketSeconds(buckets) ?? 300, 1000)
	return {
		startTime: formatWarehouseDateTime(Num.ReducerMin.combine(leftMs, rightMs)),
		endTime: formatWarehouseDateTime(Num.sum(Num.ReducerMax.combine(leftMs, rightMs), bucketMs)),
	}
}

/** Known severities in `SEVERITY_ORDER`, then any others in arrival order. */
export const volumeSeriesKeys = (buckets: ReadonlyArray<LogVolumeBucket>): ReadonlyArray<string> => {
	const seen = new Set(Arr.flatMap(buckets, (bucket) => Rec.keys(bucket.counts)))
	const known = Arr.filter(SEVERITY_ORDER, (severity) => seen.has(severity))
	return [...known, ...Arr.filter([...seen], (key) => !known.includes(key))]
}

export const volumeTotal = (buckets: ReadonlyArray<LogVolumeBucket>): number =>
	Arr.reduce(buckets, 0, (sum, bucket) =>
		Num.sum(
			sum,
			Arr.reduce(Rec.values(bucket.counts), 0, (s, v) => Num.sum(s, v)),
		),
	)
