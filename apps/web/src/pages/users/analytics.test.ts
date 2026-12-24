import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { retentionGrid } from "./analytics"

const grid = (retained: ReadonlyArray<number>) =>
	retentionGrid(
		{ interval: "month", cohorts: [{ cohort: "2026-12-01", size: 12, retained }] },
		Date.UTC(2026, 11, 23),
	)

describe("the retention grid's columns", () => {
	test("cohorts whose first period has not started get no column", () => {
		expect(grid([]).headings).toEqual([])
		expect(Arr.map(grid([]).rows, (row) => row.cells)).toEqual([[], []])
	})

	test("one column per period a cohort has reached", () => {
		expect(grid([4, 2]).headings).toEqual(["Month 1", "Month 2"])
	})
})
