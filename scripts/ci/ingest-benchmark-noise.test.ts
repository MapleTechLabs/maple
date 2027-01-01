import { expect, test } from "bun:test"
import { fmtHalf, judge, middleHalf } from "./ingest-benchmark-noise.ts"

test("the middle half drops a quarter of the runs from each end", () => {
	expect(middleHalf([])).toBeUndefined()
	expect(middleHalf([7])).toEqual([7, 7])
	expect(middleHalf([100, 3, 2, 5, 4, 1])).toEqual([2, 5])
	expect(middleHalf([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1])).toEqual([4, 9])
})

test("a delta is within noise when the halves share a value, in either order", () => {
	expect(judge("-2.0% worse", [1, 3], [3, 5])).toBe("-2.0% (within noise)")
	expect(judge("+2.0% better", [3, 5], [1, 3])).toBe("+2.0% (within noise)")
	expect(judge("+2.0% better", [1, 9], [4, 5])).toBe("+2.0% (within noise)")
	expect(judge("baseline 0", [0, 0], [0, 1])).toBe("baseline 0 (within noise)")
})

test("a delta keeps its verdict when the halves are apart, equal or missing", () => {
	expect(judge("+9.0% worse", [1, 3], [4, 5])).toBe("+9.0% worse")
	expect(judge("-9.0% better", [4, 5], [1, 3])).toBe("-9.0% better")
	expect(judge("same", [0, 0], [0, 0])).toBe("same")
	expect(judge("n/a", undefined, [1, 3])).toBe("n/a")
})

test("a half is printed with its unit, and a side with no runs as n/a", () => {
	expect(fmtHalf([1, 2.5], " ms", 2)).toBe("1.00 to 2.50 ms")
	expect(fmtHalf(undefined, " ms", 2)).toBe("n/a")
})
