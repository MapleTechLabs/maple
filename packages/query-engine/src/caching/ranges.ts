import { Array as Arr } from "effect"
import type {
	BucketWindow,
	CachedBucket,
	CoalesceMissingRangesOptions,
	MissingRange,
	SegmentRead,
} from "./types"

// Full aggregates cannot answer either partial edge of a window.
export const fullyCovered = (bucket: CachedBucket, startMs: number, endMs: number) =>
	bucket.startMs >= startMs && bucket.endMs <= endMs

export const alignDown = (epochMs: number, stepMs: number): number => Math.floor(epochMs / stepMs) * stepMs

/** Starts of all buckets or segments intersecting [startMs, endMs). */
export const alignedStarts = (startMs: number, endMs: number, stepMs: number): number[] => {
	if (endMs <= startMs) return []
	const first = alignDown(startMs, stepMs)
	const last = alignDown(endMs - 1, stepMs)
	const starts: number[] = []
	for (let cursor = first; cursor <= last; cursor += stepMs) starts.push(cursor)
	return starts
}

// A segment starting at or past the flux boundary cannot contain a settled bucket.
// Skip it without consuming a Worker connection slot.
export const segmentsToRead = ({ startMs, endMs, segmentMs, fluxBoundaryMs }: BucketWindow) =>
	Arr.filter(alignedStarts(startMs, endMs, segmentMs), (start) => start < fluxBoundaryMs)

/**
 * Walk sorted cached buckets and emit the gaps that must be fetched from
 * source, tagging each gap as cachable or non-cachable based on the flux
 * boundary. A gap whose `endMs` exceeds `fluxBoundaryMs` is split into a
 * cachable head and a non-cachable tail.
 */
export const findMissingRanges = (
	buckets: ReadonlyArray<CachedBucket>,
	startMs: number,
	endMs: number,
	bucketMs: number,
	fluxBoundaryMs: number,
): ReadonlyArray<MissingRange> => {
	if (endMs <= startMs) return []

	const sorted = [...buckets].sort((a, b) => a.startMs - b.startMs)
	return gapsInOrder(sorted, startMs, endMs, bucketMs, fluxBoundaryMs)
}

const gapsInOrder = (
	sorted: ReadonlyArray<CachedBucket>,
	startMs: number,
	endMs: number,
	bucketMs: number,
	fluxBoundaryMs: number,
): ReadonlyArray<MissingRange> => {
	const missing: MissingRange[] = []

	const emit = (from: number, to: number) => {
		if (to <= from) return
		if (to <= fluxBoundaryMs) {
			missing.push({ range: { startMs: from, endMs: to }, cachable: true })
			return
		}
		if (from >= fluxBoundaryMs) {
			missing.push({ range: { startMs: from, endMs: to }, cachable: false })
			return
		}
		missing.push({
			range: { startMs: from, endMs: fluxBoundaryMs },
			cachable: true,
		})
		missing.push({
			range: { startMs: fluxBoundaryMs, endMs: to },
			cachable: false,
		})
	}

	let cursor = startMs

	if (cursor % bucketMs !== 0) {
		const nextAligned = cursor - (cursor % bucketMs) + bucketMs
		emit(cursor, Math.min(nextAligned, endMs))
		cursor = nextAligned
	}

	for (const bucket of sorted) {
		if (bucket.endMs <= cursor) continue
		if (bucket.startMs >= endMs) break
		if (!fullyCovered(bucket, startMs, endMs)) continue

		const alignedStart =
			bucket.startMs % bucketMs === 0
				? bucket.startMs
				: bucket.startMs - (bucket.startMs % bucketMs) + bucketMs

		if (cursor < alignedStart && cursor < endMs) {
			emit(cursor, Math.min(alignedStart, endMs))
		}

		let bucketEnd = bucket.endMs
		if (bucketEnd % bucketMs !== 0 && bucketEnd < endMs) {
			bucketEnd = bucketEnd - (bucketEnd % bucketMs)
		}
		cursor = Math.max(cursor, bucketEnd)
	}

	if (cursor < endMs) {
		emit(cursor, endMs)
	}

	return missing
}

/**
 * Collapse a gap list into at most `maxRanges` (default 2) warehouse queries
 * without blindly bridging across a large cached interior.
 *
 * Prod telemetry showed per-gap fan-out averaging ~2.9 warehouse queries per
 * request regardless of cache coverage — a request with 90% of its buckets
 * cached issued as many queries as a cold one. Conversely, blindly taking
 * `min(start)..max(end)` per cachability class collapsed a sliding window's
 * unaligned leading partial bucket and trailing new bucket into a full-range
 * re-scan across the entire cached middle.
 *
 * Algorithm:
 * 1. Sort gaps by `startMs`.
 * 2. Merge adjacent gaps whenever the cached span between them
 *    (`next.startMs - prev.endMs`) is at most `bridgeMs = Math.max(2 * bucketMs, 0.1 * spanMs)`.
 *    Touching gaps at the flux boundary have a 0ms bridge, so the settled tail
 *    and live tail merge into a single query.
 * 3. While more than `maxRanges` spans remain, greedily merge the adjacent pair
 *    with the smallest bridge so the warehouse query cap still holds.
 *
 * Write-back safety: a merged span may cross `fluxBoundaryMs`, so the caller
 * runs `pointsToCoveredBuckets` on every filled range — that loop breaks as
 * soon as `endMs > fluxBoundaryMs`, guaranteeing live buckets are never cached.
 */
export const coalesceMissingRanges = (
	missing: ReadonlyArray<MissingRange>,
	options: CoalesceMissingRangesOptions,
): ReadonlyArray<MissingRange> => {
	if (missing.length <= 1) return [...missing]

	const maxRanges = Math.max(1, Math.floor(options.maxRanges ?? 2))
	const bridgeMs = Math.max(2 * options.bucketMs, 0.1 * options.spanMs)
	const sorted = [...missing].sort((a, b) =>
		a.range.startMs !== b.range.startMs
			? a.range.startMs - b.range.startMs
			: a.range.endMs - b.range.endMs,
	)

	const merged: Array<MissingRange> = []
	for (const gap of sorted) {
		const prev = merged.at(-1)
		if (prev !== undefined && gap.range.startMs - prev.range.endMs <= bridgeMs) {
			merged[merged.length - 1] = {
				range: {
					startMs: prev.range.startMs,
					endMs: Math.max(prev.range.endMs, gap.range.endMs),
				},
				cachable: prev.cachable || gap.cachable,
			}
		} else {
			merged.push({
				range: { startMs: gap.range.startMs, endMs: gap.range.endMs },
				cachable: gap.cachable,
			})
		}
	}

	while (merged.length > maxRanges) {
		let bestIndex = 0
		let bestBridge = Number.POSITIVE_INFINITY
		for (let i = 0; i < merged.length - 1; i++) {
			const left = merged[i]
			const right = merged[i + 1]
			if (left === undefined || right === undefined) continue
			const bridge = right.range.startMs - left.range.endMs
			if (bridge < bestBridge) {
				bestBridge = bridge
				bestIndex = i
			}
		}
		const left = merged[bestIndex]
		const right = merged[bestIndex + 1]
		if (left === undefined || right === undefined) break
		merged.splice(bestIndex, 2, {
			range: {
				startMs: left.range.startMs,
				endMs: Math.max(left.range.endMs, right.range.endMs),
			},
			cachable: left.cachable || right.cachable,
		})
	}

	return merged
}

export const planFills = (window: BucketWindow, reads: ReadonlyArray<SegmentRead>) => {
	const { startMs, endMs, bucketMs, fluxBoundaryMs } = window
	const cached = Arr.flatMap(reads, (read) => read.buckets).sort((a, b) => a.startMs - b.startMs)
	const missing = gapsInOrder(cached, startMs, endMs, bucketMs, fluxBoundaryMs)
	const fills = coalesceMissingRanges(missing, { bucketMs, spanMs: endMs - startMs })
	return { cached, missingRangeCount: missing.length, ranges: Arr.map(fills, (fill) => fill.range) }
}

export type FillPlan = ReturnType<typeof planFills>
