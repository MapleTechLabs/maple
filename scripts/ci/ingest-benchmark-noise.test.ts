import { expect, test } from "bun:test"
import { fmtHalf, middleHalf, overlap } from "./ingest-benchmark-noise.ts"

test("the middle half drops a quarter of the runs from each end", () => {
	expect(middleHalf([])).toBeUndefined()
	expect(middleHalf([7])).toEqual([7, 7])
	expect(middleHalf([100, 3, 2, 5, 4, 1])).toEqual([2, 5])
	expect(middleHalf([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1])).toEqual([4, 9])
})

test("halves overlap when they share a value, in either order", () => {
	expect(overlap([1, 3], [3, 5])).toBe(true)
	expect(overlap([3, 5], [1, 3])).toBe(true)
	expect(overlap([1, 9], [4, 5])).toBe(true)
	expect(overlap([1, 3], [4, 5])).toBe(false)
	expect(overlap([4, 5], [1, 3])).toBe(false)
	expect(overlap(undefined, [1, 3])).toBe(false)
})

test("a half is printed with its unit, and a side with no runs as n/a", () => {
	expect(fmtHalf([1, 2.5], " ms", 2)).toBe("1.00 to 2.50 ms")
	expect(fmtHalf(undefined, " ms", 2)).toBe("n/a")
})
