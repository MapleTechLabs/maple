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
})
