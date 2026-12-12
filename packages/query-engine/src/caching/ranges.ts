import { Array as Arr } from "effect"
import type {
	BucketWindow,
	CachedBucket,
	CoalesceMissingRangesOptions,
	MissingRange,
	SegmentRead,
} from "./types"

export const alignDown = (epochMs: number, stepMs: number): number => Math.floor(epochMs / stepMs) * stepMs

// Segments starting in the live window cannot contain settled buckets.
export const segmentsToRead = ({ startMs, endMs, segmentMs, fluxBoundaryMs }: BucketWindow) => {
	const starts: number[] = []
	if (endMs <= startMs) return starts
	const stop = Math.min(endMs, fluxBoundaryMs)
	for (let ms = alignDown(startMs, segmentMs); ms < stop; ms += segmentMs) starts.push(ms)
	return starts
}

/** Only whole, settled buckets can answer a request. One entry per start
 * keeps coverage, point selection and hit counts consistent on duplicate reads. */
const coverage = (
	buckets: ReadonlyArray<CachedBucket>,
	{ startMs, endMs, bucketMs, fluxBoundaryMs }: Omit<BucketWindow, "segmentMs">,
) => {
	const byStart = new Map<number, CachedBucket>()
	const settledEnd = Math.min(endMs, fluxBoundaryMs)
	for (const bucket of buckets) {
		if (
			bucket.startMs >= startMs &&
			bucket.endMs <= settledEnd &&
			bucket.startMs % bucketMs === 0 &&
			bucket.endMs === bucket.startMs + bucketMs
		) {
			byStart.set(bucket.startMs, bucket)
		}
	}
	const cached = [...byStart.values()].sort((a, b) => a.startMs - b.startMs)
	const missing: MissingRange[] = []
	const gap = (from: number, to: number) => {
		const split = Math.min(to, fluxBoundaryMs)
		if (from < split) missing.push({ range: { startMs: from, endMs: split }, cachable: true })
		const liveStart = Math.max(from, fluxBoundaryMs)
		if (liveStart < to) missing.push({ range: { startMs: liveStart, endMs: to }, cachable: false })
	}

	// Keep the leading partial separate for gap telemetry. The warehouse
	// can still fetch it together with adjacent misses.
	let cursor = Math.min(Math.ceil(startMs / bucketMs) * bucketMs, endMs)
	gap(startMs, cursor)
	for (const bucket of cached) {
		gap(cursor, bucket.startMs)
		cursor = bucket.endMs
	}
	gap(cursor, endMs)
	return { cached, missing }
}

export const findMissingRanges = (
	buckets: ReadonlyArray<CachedBucket>,
	startMs: number,
	endMs: number,
	bucketMs: number,
	fluxBoundaryMs: number,
): ReadonlyArray<MissingRange> => coverage(buckets, { startMs, endMs, bucketMs, fluxBoundaryMs }).missing

const join = (left: MissingRange, right: MissingRange): MissingRange => ({
	range: { startMs: left.range.startMs, endMs: Math.max(left.range.endMs, right.range.endMs) },
	cachable: left.cachable || right.cachable,
})

/** Bridge short cached stretches to reduce fan-out. When the query cap
 * still binds, preserve the widest cached interiors to avoid rescanning them.
 * Write-back checks the live boundary separately for every covered bucket. */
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
			merged[merged.length - 1] = join(prev, gap)
		} else {
			merged.push(gap)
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
		merged.splice(bestIndex, 2, join(left, right))
	}

	return merged
}

export const planFills = (window: BucketWindow, reads: ReadonlyArray<SegmentRead>) => {
	const { startMs, endMs, bucketMs } = window
	const { cached, missing } = coverage(
		Arr.flatMap(reads, (read) => read.buckets),
		window,
	)
	const fills = coalesceMissingRanges(missing, { bucketMs, spanMs: endMs - startMs })
	const ranges = Arr.map(fills, (fill) => fill.range)
	// Count hits before bridging. A warehouse fill owns its entire span,
	// including any previously cached bucket for which it returned no rows.
	const reused = Arr.filter(
		cached,
		(bucket) => !Arr.some(ranges, (r) => r.startMs < bucket.endMs && bucket.startMs < r.endMs),
	)
	const requestedBuckets =
		endMs <= startMs ? 0 : Math.ceil(endMs / bucketMs) - Math.floor(startMs / bucketMs)
	return { reused, requestedBuckets, bucketsHit: cached.length, missingRangeCount: missing.length, ranges }
}

export type FillPlan = ReturnType<typeof planFills>
