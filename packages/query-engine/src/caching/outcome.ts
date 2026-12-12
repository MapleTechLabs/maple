import type { TimeseriesPoint } from "@maple/domain/query-engine"
import { parseWarehouseDateTime } from "../datetime"
import { fullyCovered, alignDown, type FillPlan } from "./ranges"
import type { BucketCacheOutcome, BucketWindow, CachedBucket, FilledRange, SegmentRead } from "./types"

export const mergePoints = (
	{ startMs, endMs, bucketMs }: BucketWindow,
	cached: ReadonlyArray<CachedBucket>,
	fills: ReadonlyArray<FilledRange>,
): ReadonlyArray<TimeseriesPoint> => {
	const byBucket = new Map<string, TimeseriesPoint>()
	const addPoints = (points: ReadonlyArray<TimeseriesPoint>, from: number, to: number) => {
		for (const point of points) {
			const ms = parseWarehouseDateTime(point.bucket)
			if (ms >= from && ms < to) byBucket.set(point.bucket, point)
		}
	}

	// Both partial edges belong to the fill, even if it returned no points.
	for (const bucket of cached) {
		if (fullyCovered(bucket, startMs, endMs)) addPoints(bucket.points, startMs, endMs)
	}

	// Keep the leading partial bucket. Clip each fill at its own exclusive end
	// so an inclusive warehouse result cannot overwrite the next cached bucket.
	const alignedStart = alignDown(startMs, bucketMs)
	for (const { range, points } of fills) {
		const from = Math.max(alignedStart, alignDown(range.startMs, bucketMs))
		addPoints(points, from, Math.min(endMs, range.endMs))
	}
	return [...byBucket.values()].sort((a, b) => (a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0))
}

export const cacheOutcome = (
	window: BucketWindow,
	reads: ReadonlyArray<SegmentRead>,
	plan: FillPlan,
	fills: ReadonlyArray<FilledRange>,
): BucketCacheOutcome => {
	const { startMs, endMs, bucketMs } = window
	const requestedBuckets =
		endMs <= startMs ? 0 : Math.ceil(endMs / bucketMs) - Math.floor(startMs / bucketMs)
	const hits = new Set<number>()
	for (const bucket of plan.cached) {
		if (fullyCovered(bucket, startMs, endMs)) hits.add(bucket.startMs)
	}
	const counts = { hit: 0, miss: 0, timeout: 0, skipped: 0, error: 0 }
	for (const read of reads) counts[read.status]++
	return {
		points: mergePoints(window, plan.cached, fills),
		requestedBuckets,
		bucketsHit: hits.size,
		bucketsMissed: requestedBuckets - hits.size,
		missingRangeCount: plan.missingRangeCount,
		warehouseQueryCount: plan.ranges.length,
		segmentsHit: counts.hit,
		segmentsMissed: counts.miss,
		segmentsTimedOut: counts.timeout,
		segmentsSkipped: counts.skipped,
		segmentsErrored: counts.error,
	}
}
