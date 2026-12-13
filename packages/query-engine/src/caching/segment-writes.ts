import * as Num from "effect/Number"
import { ceil } from "@maple/math"
import type { TimeseriesPoint } from "@maple/domain/query-engine"
import { parseWarehouseDateTime } from "../datetime"
import { alignDown } from "./ranges"
import type { BucketWindow, CachedBucket, FilledRange, SegmentRead, StoredBucket, TimeRange } from "./types"

const groupPoints = (points: ReadonlyArray<TimeseriesPoint>, bucketMs: number) => {
	const pointsByStart = new Map<number, TimeseriesPoint[]>()
	for (const point of points) {
		const pointMs = parseWarehouseDateTime(point.bucket)
		if (Number.isNaN(pointMs)) continue
		const startMs = alignDown(pointMs, bucketMs)
		const existing = pointsByStart.get(startMs)
		if (existing) existing.push(point)
		else pointsByStart.set(startMs, [point])
	}
	return pointsByStart
}

/**
 * Group a flat point array by bucket window and emit cachable buckets only.
 * Any bucket whose `endMs > fluxBoundaryMs` is dropped — its points remain in
 * the caller's returned result set but must not be persisted.
 */
export const pointsToBuckets = (
	points: ReadonlyArray<TimeseriesPoint>,
	bucketMs: number,
	fluxBoundaryMs: number,
): ReadonlyArray<CachedBucket> => {
	const byBucket = groupPoints(points, bucketMs)
	const buckets: CachedBucket[] = []
	for (const [startMs, bucketPoints] of byBucket) {
		const endMs = Num.sum(startMs, bucketMs)
		if (endMs > fluxBoundaryMs) continue
		buckets.push({ startMs, endMs, points: bucketPoints })
	}

	return buckets.sort((a, b) => Num.subtract(a.startMs, b.startMs))
}

/**
 * Merge existing and fresh buckets, deduping by `startMs`. Fresh buckets
 * supersede existing buckets with the same start (later-writer-wins).
 */
export const mergeAndDeduplicateBuckets = <B extends CachedBucket>(
	existing: ReadonlyArray<B>,
	fresh: ReadonlyArray<B>,
): ReadonlyArray<B> => {
	const byStart = new Map<number, B>()
	for (const bucket of existing) {
		byStart.set(bucket.startMs, bucket)
	}
	for (const bucket of fresh) {
		byStart.set(bucket.startMs, bucket)
	}
	return [...byStart.values()].sort((a, b) => Num.subtract(a.startMs, b.startMs))
}

const pointsToCoveredBuckets = (
	points: ReadonlyArray<TimeseriesPoint>,
	range: TimeRange,
	bucketMs: number,
	fluxBoundaryMs: number,
): ReadonlyArray<CachedBucket> => {
	const pointsByStart = groupPoints(points, bucketMs)
	const firstFullBucket = Num.multiply(ceil(Num.divideUnsafe(range.startMs, bucketMs)), bucketMs)
	const buckets: CachedBucket[] = []
	for (
		let startMs = firstFullBucket;
		Num.sum(startMs, bucketMs) <= range.endMs;
		startMs = Num.sum(startMs, bucketMs)
	) {
		const endMs = Num.sum(startMs, bucketMs)
		if (endMs > fluxBoundaryMs) break
		buckets.push({ startMs, endMs, points: pointsByStart.get(startMs) ?? [] })
	}
	return buckets
}

/** A coalesced fill can straddle the flux boundary. Persist only its fully
 * covered, settled buckets, including explicit coverage for empty buckets. */
export const groupSettledBuckets = (
	{ bucketMs, segmentMs, fluxBoundaryMs }: BucketWindow,
	fills: ReadonlyArray<FilledRange>,
	fetchedAtMs: number,
	ttlSeconds: number,
) => {
	const expiresAtMs = Num.sum(fetchedAtMs, Num.multiply(ttlSeconds, 1000))
	const bySegment = new Map<number, StoredBucket[]>()
	for (const { range, points } of fills) {
		for (const bucket of pointsToCoveredBuckets(points, range, bucketMs, fluxBoundaryMs)) {
			const start = alignDown(bucket.startMs, segmentMs)
			const grouped = bySegment.get(start)
			const stored = { ...bucket, fetchedAtMs, expiresAtMs }
			if (grouped) grouped.push(stored)
			else bySegment.set(start, [stored])
		}
	}
	return bySegment
}

export const bucketsToWrite = (read: SegmentRead | undefined, fresh: ReadonlyArray<StoredBucket>) => {
	// An unanswered read tells us nothing about the previous entry. Repopulate
	// with fresh settled buckets alone so repeated timeouts cannot keep a hot
	// segment cold. The next request can refill any unseen buckets.
	if (read?.status === "timeout" || read?.status === "skipped" || read?.status === "error") {
		return [...fresh].sort((a, b) => Num.subtract(a.startMs, b.startMs))
	}
	return mergeAndDeduplicateBuckets(read?.buckets ?? [], fresh)
}
