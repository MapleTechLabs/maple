import { describe, expect, it } from "@effect/vitest"
import { cacheOutcome, mergePoints } from "./outcome"
import { planFills } from "./ranges"
import type { SegmentRead } from "./types"

const MIN = 60_000
const window = { startMs: 0, endMs: 4 * MIN, bucketMs: MIN, segmentMs: 2 * MIN, fluxBoundaryMs: 3 * MIN }
const point = (ms: number, value: number) => ({ bucket: new Date(ms).toISOString(), series: { value } })

describe("mergePoints", () => {
	it("keeps a fresh partial head and clips an inclusive fill before the next cached bucket", () => {
		const partial = point(0, 1)
		const cached = point(MIN, 2)
		const request = { ...window, startMs: MIN / 2 }
		const buckets = [
			{ startMs: 0, endMs: MIN, points: [point(0, 3)] },
			{ startMs: MIN, endMs: 2 * MIN, points: [cached] },
		]
		const fills = [{ range: { startMs: MIN / 2, endMs: MIN }, points: [partial, point(MIN, 4)] }]
		expect(mergePoints(request, buckets, fills)).toEqual([partial, cached])
		expect(mergePoints(request, buckets, [])).toEqual([cached])
	})
})

describe("cacheOutcome", () => {
	it("counts unique requested starts, raw gaps before coalescing and actual fills separately", () => {
		const cached = { startMs: MIN, endMs: 2 * MIN, points: [] }
		const reads: SegmentRead[] = [
			{ segmentStartMs: 0, status: "hit", buckets: [cached, cached] },
			{ segmentStartMs: 2 * MIN, status: "timeout", buckets: [] },
		]
		const plan = planFills(window, reads)
		expect(plan.ranges).toEqual([{ startMs: 0, endMs: 4 * MIN }])
		const points = [point(3 * MIN, 7)]
		expect(cacheOutcome(window, reads, plan, [{ range: window, points }])).toEqual({
			points,
			requestedBuckets: 4,
			bucketsHit: 1,
			bucketsMissed: 3,
			missingRangeCount: 3,
			warehouseQueryCount: 1,
			segmentsHit: 1,
			segmentsMissed: 0,
			segmentsTimedOut: 1,
			segmentsSkipped: 0,
			segmentsErrored: 0,
		})
	})
})
