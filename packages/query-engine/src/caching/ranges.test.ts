import { describe, expect, it } from "@effect/vitest"
import { Array as Arr } from "effect"
import { coalesceMissingRanges, findMissingRanges, segmentsToRead } from "./ranges"

const FAR_FUTURE_FLUX = Number.MAX_SAFE_INTEGER
const MIN = 60_000

const bucket = (startMs: number, endMs: number) => ({ startMs, endMs, points: [] })

describe("findMissingRanges", () => {
	it("returns the entire range when cache is empty", () => {
		const missing = findMissingRanges([], 0, 10 * MIN, MIN, FAR_FUTURE_FLUX)
		expect(missing).toEqual([{ range: { startMs: 0, endMs: 10 * MIN }, cachable: true }])
	})

	it("returns nothing when cached buckets fully cover the range", () => {
		const buckets = [bucket(0, MIN), bucket(MIN, 2 * MIN), bucket(2 * MIN, 3 * MIN)]
		expect(findMissingRanges(buckets, 0, 3 * MIN, MIN, FAR_FUTURE_FLUX)).toEqual([])
	})

	it("emits head + tail gaps when middle is cached", () => {
		const buckets = [bucket(2 * MIN, 3 * MIN), bucket(3 * MIN, 4 * MIN)]
		const missing = findMissingRanges(buckets, 0, 6 * MIN, MIN, FAR_FUTURE_FLUX)
		expect(missing).toEqual([
			{ range: { startMs: 0, endMs: 2 * MIN }, cachable: true },
			{ range: { startMs: 4 * MIN, endMs: 6 * MIN }, cachable: true },
		])
	})

	it("emits a partial head when start is not step-aligned", () => {
		const missing = findMissingRanges([], 30_000, 2 * MIN, MIN, FAR_FUTURE_FLUX)
		expect(missing).toEqual([
			{ range: { startMs: 30_000, endMs: MIN }, cachable: true },
			{ range: { startMs: MIN, endMs: 2 * MIN }, cachable: true },
		])
	})

	it("splits the tail across the flux boundary", () => {
		// bucketed cache knows [0, 2m); request [0, 4m); flux boundary at 3m.
		const buckets = [bucket(0, MIN), bucket(MIN, 2 * MIN)]
		const flux = 3 * MIN
		const missing = findMissingRanges(buckets, 0, 4 * MIN, MIN, flux)
		expect(missing).toEqual([
			{ range: { startMs: 2 * MIN, endMs: 3 * MIN }, cachable: true },
			{ range: { startMs: 3 * MIN, endMs: 4 * MIN }, cachable: false },
		])
	})

	it("marks the whole range non-cachable when it sits past the flux boundary", () => {
		const missing = findMissingRanges([], 10 * MIN, 12 * MIN, MIN, 5 * MIN)
		expect(missing).toEqual([{ range: { startMs: 10 * MIN, endMs: 12 * MIN }, cachable: false }])
	})

	it("handles unaligned end inside a gap", () => {
		const missing = findMissingRanges([], 0, MIN + 15_000, MIN, FAR_FUTURE_FLUX)
		expect(missing).toEqual([{ range: { startMs: 0, endMs: MIN + 15_000 }, cachable: true }])
	})
})

describe("coalesceMissingRanges", () => {
	it("returns nothing for a fully covered range", () => {
		expect(coalesceMissingRanges([], { bucketMs: MIN, spanMs: 10 * MIN })).toEqual([])
	})

	it("passes a single range through unchanged", () => {
		const missing = findMissingRanges([], 0, 10 * MIN, MIN, FAR_FUTURE_FLUX)
		expect(coalesceMissingRanges(missing, { bucketMs: MIN, spanMs: 10 * MIN })).toEqual(missing)
	})

	it("collapses head + tail gaps when the cached interior is within bridgeMs", () => {
		const buckets = [bucket(2 * MIN, 3 * MIN), bucket(3 * MIN, 4 * MIN)]
		const missing = findMissingRanges(buckets, 0, 6 * MIN, MIN, FAR_FUTURE_FLUX)
		expect(missing).toHaveLength(2)
		expect(coalesceMissingRanges(missing, { bucketMs: MIN, spanMs: 6 * MIN })).toEqual([
			{ range: { startMs: 0, endMs: 6 * MIN }, cachable: true },
		])
	})

	it("keeps a sliding window's leading partial and trailing tail separate across a wide cached middle", () => {
		const cached = Array.from({ length: 58 }, (_, i) => bucket((i + 1) * MIN, (i + 2) * MIN))
		const missing = findMissingRanges(cached, 15_000, 60 * MIN + 15_000, MIN, 59 * MIN)
		// Leading partial [15s, 1m), settled tail [59m, 59m) (none) or live tail [59m, 60m15s)
		const coalesced = coalesceMissingRanges(missing, { bucketMs: MIN, spanMs: 60 * MIN })
		expect(coalesced).toEqual([
			{ range: { startMs: 15_000, endMs: MIN }, cachable: true },
			{ range: { startMs: 59 * MIN, endMs: 60 * MIN + 15_000 }, cachable: false },
		])
	})

	it("merges touching settled tail and live tail at the flux boundary into one query", () => {
		const buckets = [bucket(0, MIN), bucket(MIN, 2 * MIN)]
		const flux = 3 * MIN
		const missing = findMissingRanges(buckets, 0, 4 * MIN, MIN, flux)
		expect(missing).toEqual([
			{ range: { startMs: 2 * MIN, endMs: 3 * MIN }, cachable: true },
			{ range: { startMs: 3 * MIN, endMs: 4 * MIN }, cachable: false },
		])
		expect(coalesceMissingRanges(missing, { bucketMs: MIN, spanMs: 4 * MIN })).toEqual([
			{ range: { startMs: 2 * MIN, endMs: 4 * MIN }, cachable: true },
		])
	})

	it("never emits more than two ranges, however fragmented the gaps", () => {
		// Alternating cached/uncached buckets across a long window — the shape
		// that produced the ~2.9-queries-per-request fan-out in prod.
		const buckets = Array.from({ length: 10 }, (_, i) => bucket(2 * i * MIN, (2 * i + 1) * MIN))
		const flux = 15 * MIN
		const missing = findMissingRanges(buckets, 0, 20 * MIN, MIN, flux)
		expect(missing.length).toBeGreaterThan(2)

		const coalesced = coalesceMissingRanges(missing, { bucketMs: MIN, spanMs: 20 * MIN })
		expect(coalesced.length).toBeLessThanOrEqual(2)
	})

	it("caps fragmented gaps with wide bridges at maxRanges by merging the smallest bridge", () => {
		const missing = [
			{ range: { startMs: 0, endMs: MIN }, cachable: true },
			{ range: { startMs: 10 * MIN, endMs: 11 * MIN }, cachable: true },
			{ range: { startMs: 30 * MIN, endMs: 31 * MIN }, cachable: false },
		]
		const coalesced = coalesceMissingRanges(missing, {
			bucketMs: MIN,
			spanMs: 31 * MIN,
			maxRanges: 2,
		})
		expect(coalesced).toEqual([
			{ range: { startMs: 0, endMs: 11 * MIN }, cachable: true },
			{ range: { startMs: 30 * MIN, endMs: 31 * MIN }, cachable: false },
		])
	})

	it("covers every original gap within the coalesced spans", () => {
		const buckets = [bucket(MIN, 2 * MIN), bucket(4 * MIN, 5 * MIN), bucket(7 * MIN, 8 * MIN)]
		const missing = findMissingRanges(buckets, 0, 10 * MIN, MIN, FAR_FUTURE_FLUX)
		const coalesced = coalesceMissingRanges(missing, { bucketMs: MIN, spanMs: 10 * MIN })
		const uncovered = Arr.filter(
			missing,
			(gap) =>
				!Arr.some(
					coalesced,
					(span) => span.range.startMs <= gap.range.startMs && span.range.endMs >= gap.range.endMs,
				),
		)
		expect(missing.length).toBeGreaterThan(0)
		expect(uncovered).toEqual([])
	})
})

// The fingerprint is only half the key; the other half is `segmentStartMs`.
// A window that slides continuously must keep landing on the same segment
// until it genuinely crosses a boundary, otherwise every refresh reads a key
// nothing ever wrote.
describe("segment key stability under a sliding window", () => {
	it("keeps an exclusive end and ignores segments beyond the flux boundary", () => {
		const window = {
			startMs: 1,
			endMs: 4 * MIN,
			bucketMs: MIN,
			segmentMs: 2 * MIN,
			fluxBoundaryMs: 2 * MIN,
		}
		expect(segmentsToRead(window)).toEqual([0])
		expect(segmentsToRead({ ...window, fluxBoundaryMs: FAR_FUTURE_FLUX })).toEqual([0, 2 * MIN])
		expect(segmentsToRead({ ...window, startMs: window.endMs })).toEqual([])
	})

	it("changes the segment set only when a real boundary is crossed", () => {
		const bucketMs = 120_000
		const segmentMs = bucketMs * 120 // 4h, the production default
		const windowMs = 60 * MIN
		const at = (endMs: number) =>
			segmentsToRead({
				startMs: endMs - windowMs,
				endMs,
				segmentMs,
				bucketMs,
				fluxBoundaryMs: FAR_FUTURE_FLUX,
			})

		// Slide a one-hour dashboard across the four-hour segment boundary.
		expect(at(segmentMs)).toEqual([0])
		for (let tick = 1; tick < 3600; tick++) {
			expect(at(segmentMs + tick * 1000)).toEqual([0, segmentMs])
		}
		expect(at(segmentMs + windowMs)).toEqual([segmentMs])
	})
})
