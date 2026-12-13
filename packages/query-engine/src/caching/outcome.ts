import * as Num from "effect/Number"
import type { TimeseriesPoint } from "@maple/domain/query-engine"
import { parseWarehouseDateTime } from "../datetime"
import { alignDown, type FillPlan } from "./ranges"
import type { BucketCacheOutcome, BucketWindow, FilledRange, SegmentRead } from "./types"

const mergePoints = (
	{ startMs, endMs, bucketMs }: BucketWindow,
	{ reused }: FillPlan,
	fills: ReadonlyArray<FilledRange>,
): ReadonlyArray<TimeseriesPoint> => {
	const byBucket = new Map<string, TimeseriesPoint>()
	const addPoints = (points: ReadonlyArray<TimeseriesPoint>, from: number, to: number) => {
		for (const point of points) {
			const ms = parseWarehouseDateTime(point.bucket)
			if (ms >= from && ms < to) byBucket.set(point.bucket, point)
		}
	}

	for (const bucket of reused) addPoints(bucket.points, bucket.startMs, bucket.endMs)

	// Keep the leading partial bucket. Clip each fill at its own exclusive end
	// so an inclusive warehouse result cannot overwrite the next cached bucket.
	const alignedStart = alignDown(startMs, bucketMs)
	for (const { range, points } of fills) {
		const from = Num.ReducerMax.combine(alignedStart, alignDown(range.startMs, bucketMs))
		addPoints(points, from, Num.ReducerMin.combine(endMs, range.endMs))
	}
	return [...byBucket.values()].sort((a, b) => (a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0))
}

export const cacheOutcome = (
	window: BucketWindow,
	reads: ReadonlyArray<SegmentRead>,
	plan: FillPlan,
	fills: ReadonlyArray<FilledRange>,
): BucketCacheOutcome => {
	const { requestedBuckets, bucketsHit } = plan
	const counts = { hit: 0, miss: 0, timeout: 0, skipped: 0, error: 0 }
	for (const read of reads) counts[read.status] = Num.increment(counts[read.status])
	return {
		points: mergePoints(window, plan, fills),
		requestedBuckets,
		bucketsHit,
		bucketsReused: plan.reused.length,
		bucketsMissed: Num.subtract(requestedBuckets, bucketsHit),
		missingRangeCount: plan.missingRangeCount,
		warehouseQueryCount: plan.ranges.length,
		segmentsHit: counts.hit,
		segmentsMissed: counts.miss,
		segmentsTimedOut: counts.timeout,
		segmentsSkipped: counts.skipped,
		segmentsErrored: counts.error,
	}
}
