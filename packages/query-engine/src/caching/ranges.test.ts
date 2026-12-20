import { describe, expect, it } from "@effect/vitest"

import { coalesceMissingRanges } from "./ranges"

const MIN = 60_000

describe("coalesceMissingRanges", () => {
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
})
