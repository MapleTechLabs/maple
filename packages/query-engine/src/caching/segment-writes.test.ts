import { describe, expect, it } from "@effect/vitest"
import { DateTime, Array as Arr } from "effect"
import type { TimeseriesPoint } from "@maple/domain/query-engine"
import type { StoredBucket } from "./types"
import {
	bucketsToWrite,
	groupSettledBuckets,
	mergeAndDeduplicateBuckets,
	pointsToBuckets,
} from "./segment-writes"

const FAR_FUTURE_FLUX = Number.MAX_SAFE_INTEGER
const MIN = 60_000

const bucket = (startMs: number, endMs: number, points: TimeseriesPoint[] = []): StoredBucket => ({
	startMs,
	endMs,
	fetchedAtMs: 5 * MIN,
	expiresAtMs: 6 * MIN,
	points,
})

const point = (iso: string, series: Record<string, number> = {}): TimeseriesPoint => ({
	bucket: iso,
	series,
})

describe("pointsToBuckets", () => {
	it("groups points by bucket window and drops live (post-flux) buckets", () => {
		const bucketMs = MIN
		// Flux at 3m: bucket [0,1m) cachable, [3m,4m) crosses flux → dropped.
		const flux = 3 * MIN
		const points: TimeseriesPoint[] = [
			point("1970-01-01T00:00:00.000Z", { v: 1 }),
			point("1970-01-01T00:01:00.000Z", { v: 2 }),
			point("1970-01-01T00:03:00.000Z", { v: 4 }),
		]
		const buckets = pointsToBuckets(points, bucketMs, flux)
		expect(Arr.map(buckets, (b) => b.startMs)).toEqual([0, MIN])
		expect(Arr.getUnsafe(buckets, 0).points).toHaveLength(1)
		expect(Arr.getUnsafe(buckets, 1).points).toHaveLength(1)
	})

	it("skips points with an unparseable bucket timestamp", () => {
		const points: TimeseriesPoint[] = [
			point("not-a-date", { v: 1 }),
			point("1970-01-01T00:00:00.000Z", { v: 2 }),
		]
		const buckets = pointsToBuckets(points, MIN, FAR_FUTURE_FLUX)
		expect(buckets).toHaveLength(1)
		expect(Arr.getUnsafe(buckets, 0).points).toHaveLength(1)
	})
})

describe("mergeAndDeduplicateBuckets", () => {
	it("keeps existing buckets when no overlap with fresh", () => {
		const existing = [bucket(0, MIN, [point("1970-01-01T00:00:00.000Z")])]
		const fresh = [bucket(MIN, 2 * MIN, [point("1970-01-01T00:01:00.000Z")])]
		const merged = mergeAndDeduplicateBuckets(existing, fresh)
		expect(Arr.map(merged, (b) => b.startMs)).toEqual([0, MIN])
	})

	it("prefers fresh bucket when startMs collides", () => {
		const existing = [bucket(0, MIN, [point("1970-01-01T00:00:00.000Z", { stale: 1 })])]
		const fresh = [bucket(0, MIN, [point("1970-01-01T00:00:00.000Z", { fresh: 2 })])]
		const merged = mergeAndDeduplicateBuckets(existing, fresh)
		expect(merged).toHaveLength(1)
		expect(Arr.getUnsafe(Arr.getUnsafe(merged, 0).points, 0).series).toEqual({ fresh: 2 })
	})
})

describe("groupSettledBuckets", () => {
	it("persists full settled buckets across segments, including empty coverage", () => {
		const window = {
			startMs: MIN / 2,
			endMs: 5 * MIN,
			bucketMs: MIN,
			segmentMs: 2 * MIN,
			fluxBoundaryMs: 3 * MIN,
		}
		const settled = point(DateTime.formatIso(DateTime.makeUnsafe(MIN)), { v: 1 })
		const grouped = groupSettledBuckets(
			window,
			[
				{
					range: window,
					points: [
						point(DateTime.formatIso(DateTime.makeUnsafe(0))),
						settled,
						point(DateTime.formatIso(DateTime.makeUnsafe(3 * MIN))),
					],
				},
			],
			5 * MIN,
			60,
		)
		expect([...grouped]).toEqual([
			[0, [bucket(MIN, 2 * MIN, [settled])]],
			[2 * MIN, [bucket(2 * MIN, 3 * MIN)]],
		])
	})
})

describe("bucketsToWrite", () => {
	for (const status of ["timeout", "error", "skipped"] as const) {
		it(`repopulates from settled buckets alone after a ${status} read`, () => {
			const first = bucket(MIN, 2 * MIN)
			const second = bucket(2 * MIN, 3 * MIN)
			const read = { segmentStartMs: 0, status, buckets: [bucket(0, MIN)] }
			expect(bucketsToWrite(read, [second, first])).toEqual([first, second])
		})
	}
})
