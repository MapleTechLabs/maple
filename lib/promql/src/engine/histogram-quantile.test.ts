import { describe, expect, it } from "vitest"
import { bucketFraction } from "./histogram-quantile"

describe("bucketFraction", () => {
	it("counts a whole infinite-width first bucket instead of answering NaN", () => {
		const negative = [
			{ upperBound: -1, count: 4 },
			{ upperBound: 1, count: 8 },
			{ upperBound: Infinity, count: 8 },
		]
		expect(bucketFraction(-2, 0, negative)).toBeCloseTo(2 / 8) // 4 at -2, 6 at 0
	})
})
