import { describe, expect, it } from "@effect/vitest"
import { Array as Arr } from "effect"
import type { TimeseriesPoint } from "@maple/domain/query-engine"
import type { StoredBucket } from "./types"
import { bucketsToWrite, pointsToBuckets } from "./segment-writes"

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
})

describe("bucketsToWrite", () => {
	it("repopulates from settled buckets after an unsuccessful read", () => {
		for (const status of ["timeout", "error", "skipped"] as const) {
			const first = bucket(MIN, 2 * MIN)
			const second = bucket(2 * MIN, 3 * MIN)
			const read = { segmentStartMs: 0, status, buckets: [bucket(0, MIN)] }
			expect
				.soft(
					bucketsToWrite(read, [second, first]),
					`repopulates from settled buckets alone after a ${status} read`,
				)
				.toEqual([first, second])
		}
	})
})
