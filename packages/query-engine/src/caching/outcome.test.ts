import * as DateTime from "effect/DateTime"
import { describe, expect, it } from "@effect/vitest"
import { cacheOutcome } from "./outcome"
import { planFills } from "./ranges"
import type { SegmentRead } from "./types"

const MIN = 60_000
const age = { fetchedAtMs: 4 * MIN, expiresAtMs: 5 * MIN }
const window = { startMs: 0, endMs: 4 * MIN, bucketMs: MIN, segmentMs: 2 * MIN, fluxBoundaryMs: 3 * MIN }
const point = (ms: number, value: number) => ({
	bucket: DateTime.formatIso(DateTime.makeUnsafe(ms)),
	series: { value },
})

describe("cacheOutcome", () => {
	it("keeps a fresh partial head and clips an inclusive fill before the next cached bucket", () => {
		const partial = point(0, 1)
		const cached = point(MIN, 2)
		const request = { ...window, startMs: MIN / 2, endMs: 2 * MIN }
		const buckets = [
			{ ...age, startMs: 0, endMs: MIN, points: [point(0, 3)] },
			{ ...age, startMs: MIN, endMs: 2 * MIN, points: [cached] },
		]
		const range = { startMs: MIN / 2, endMs: MIN }
		const fills = [{ range, points: [partial, point(MIN, 4)] }]
		const reads: SegmentRead[] = [{ segmentStartMs: 0, status: "hit", buckets }]
		const plan = planFills(request, reads)
		expect(plan.ranges).toEqual([range])
		expect(cacheOutcome(request, reads, plan, fills).points).toEqual([partial, cached])
		expect(cacheOutcome(request, reads, plan, [{ range, points: [] }]).points).toEqual([cached])
	})

	it("refetches buckets inside the live window even if an earlier policy cached them", () => {
		const reads: SegmentRead[] = [
			{
				segmentStartMs: 2 * MIN,
				status: "hit",
				buckets: [
					{ ...age, startMs: 3 * MIN, endMs: 4 * MIN, points: [point(3 * MIN, 1)] },
					{ ...age, startMs: 2 * MIN, endMs: 3 * MIN, points: [point(2 * MIN, 2)] },
				],
			},
		]
		const request = { ...window, startMs: 2 * MIN }
		const plan = planFills(request, reads)
		const range = { startMs: 3 * MIN, endMs: 4 * MIN }
		expect(plan.ranges).toEqual([range])
		const result = cacheOutcome(request, reads, plan, [{ range, points: [] }])
		expect(result.points).toEqual([point(2 * MIN, 2)])
		expect(result.bucketsHit).toBe(1)
		expect(result.bucketsReused).toBe(1)
	})

	it("counts unique requested starts, raw gaps before coalescing and actual fills separately", () => {
		const cached = { ...age, startMs: MIN, endMs: 2 * MIN, points: [] }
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
			bucketsReused: 0,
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
