import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { lifecycleStats, newUserColumns, retainedRows, retentionGrid, stickiness } from "./analytics"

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

const bucket = (day: string, newUsers: number, reactivated: number, retained: number, churned: number) => ({
	bucket: day,
	newUsers,
	reactivated,
	retained,
	churnedNew: churned,
	churnedReactivated: 0,
	churnedRetained: 0,
})

describe("the overview's stats", () => {
	const weeks = {
		interval: "week",
		buckets: [
			bucket("2026-10-19", 10, 10, 60, 20),
			bucket("2026-10-26", 20, 20, 60, 20),
			bucket("2026-11-02", 1, 1, 5, 95),
		],
	} as const
	const wednesday = Date.UTC(2026, 10, 4, 12)

	test("read the last week that has ended against the one before it", () => {
		const stats = lifecycleStats(weeks, wednesday)
		expect(stats?.label).toBe("Week of Oct 26")
		expect(stats?.active).toEqual({ value: 100, previous: 80 })
		expect(stats?.newUsers).toEqual({ value: 20, previous: 10 })
		expect(stats?.retained).toEqual({ value: 0.75, previous: 0.75 })
		expect(retainedRows(weeks, wednesday)).toHaveLength(2)
	})

	test("compare a day with the same weekday a week earlier", () => {
		const days = {
			interval: "day",
			buckets: Arr.makeBy(9, (index) => bucket(`2026-11-0${index + 1}`, index, 0, 0, 0)),
		} as const
		// Nov 9 is still running, so the last whole day is Nov 8.
		expect(lifecycleStats(days, Date.UTC(2026, 10, 9, 12))?.newUsers).toEqual({ value: 7, previous: 0 })
	})

	test("leave out a month that began before the history does", () => {
		const months = {
			interval: "month",
			buckets: [bucket("2025-11-01", 900, 0, 0, 0), bucket("2025-12-01", 10, 0, 0, 0)],
		} as const
		expect(Arr.map(newUserColumns(months, wednesday), (column) => column.up)).toEqual([[10]])
		// December is whole, but its share would divide by the part of November that was read.
		const kept = {
			interval: "month",
			buckets: [bucket("2025-12-01", 0, 0, 9, 1), bucket("2026-01-01", 0, 0, 8, 2)],
		} as const
		expect(retainedRows(kept, wednesday)).toMatchObject([{ Retained: 0.8 }])
	})

	test("say nothing when no bucket has ended or nobody came before", () => {
		expect(lifecycleStats({ ...weeks, buckets: weeks.buckets.slice(2) }, wednesday)).toBeNull()
		const first = { ...weeks, buckets: [bucket("2026-10-26", 5, 0, 0, 0)] }
		expect(lifecycleStats(first, wednesday)?.retained).toEqual({ value: null, previous: null })
		expect(stickiness([], wednesday)).toEqual({ value: null, previous: null })
	})
})
