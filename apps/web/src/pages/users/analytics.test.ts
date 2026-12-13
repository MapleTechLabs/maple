import { DateTime, Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import type { UsersActiveDay } from "../../queries/users"
import { fixtureLifecycle, fixtureRetention } from "./fixture-analytics"
import {
	activeStats,
	changeText,
	countedThrough,
	engagementBands,
	lifecycleColumns,
	lifecycleLatest,
	lifecycleSummary,
	medianActiveDays,
	retentionGrid,
	sampleNote,
} from "./analytics"

const DAY_MS = 86_400_000
const START = Date.UTC(2026, 9, 1)

/** `count` days from Oct 1; day `n` has `100 + n` daily actives, 500 weekly, 1,000 monthly. */
const days = (count: number): ReadonlyArray<UsersActiveDay> =>
	Arr.makeBy(count, (index) => ({
		day: Str.slice(0, 10)(DateTime.formatIso(DateTime.makeUnsafe(START + index * DAY_MS))),
		daily: 100 + index,
		weekly: 500,
		monthly: 1_000,
	}))

describe("activeStats", () => {
	it("reads the last day that has ended, not the one still running", () => {
		// Noon on the 30th day: the 29th is the last whole one.
		const stats = activeStats(days(30), START + 29 * DAY_MS + DAY_MS / 2)
		expect(stats?.asOf).toBe("2026-10-29")
		expect(stats?.daily).toEqual({ value: 128, previous: 121 })
	})

	it("has nothing to compare a month with in a window shorter than two", () => {
		const stats = activeStats(days(20), START + 20 * DAY_MS)
		expect(stats?.monthly).toEqual({ value: 1_000, previous: null })
	})

	it("averages the last seven days over the monthly actives", () => {
		// Days 23..29 hold 123..129 daily actives: 126 on average, of 1,000.
		expect(activeStats(days(30), START + 30 * DAY_MS)?.stickiness.value).toBeCloseTo(0.126)
	})

	it("is null for a window with no days", () => {
		expect(activeStats([], START)).toBeNull()
	})

	it("has no stickiness until seven whole days are in, and compares a week with the one before", () => {
		expect(activeStats(days(5), START + 5 * DAY_MS)?.stickiness.value).toBeNull()
		// 13 days: the day a week earlier is the sixth, one short of a week of its own.
		const stats = activeStats(days(13), START + 13 * DAY_MS)
		// Days 6..12 average 109, of 1,000.
		expect(stats?.stickiness.value).toBeCloseTo(0.109)
		expect(stats?.stickiness).toMatchObject({ previous: null })
		// Days 0..6 average 103, of 1,000.
		expect(activeStats(days(14), START + 14 * DAY_MS)?.stickiness.previous).toBeCloseTo(0.103)
	})

	it("has no figures for a range that holds no whole day", () => {
		// Six hours inside the first day: its count is partial, and there is no day before it.
		expect(activeStats(days(1), START + 6 * 3_600_000)).toBeNull()
	})

	it("takes a day read to its last minute as whole", () => {
		// A range picked to 23:59:59 on the 10th day.
		expect(activeStats(days(10), START + 10 * DAY_MS - 1_000)?.asOf).toBe("2026-10-10")
	})
})

describe("sampleNote", () => {
	const counted = (sampleRate: number) => sampleNote({ days: [], engagement: [], sampleRate })

	it("says nothing when every user was counted", () => {
		expect(counted(1)).toBeNull()
	})

	it("says what share of the users the estimates come from", () => {
		expect(counted(1 / 8)).toBe("Estimated from 1 in 8 users: this org has too many to count each one.")
		expect(counted(1 / 1024)).toContain("1 in 1024 users")
	})
})

describe("countedThrough", () => {
	it("is the window's end once the clock has moved past it", () => {
		const windowEnd = Date.UTC(2026, 9, 21, 12)
		expect(countedThrough(Date.UTC(2026, 9, 26), windowEnd)).toBe(windowEnd)
		expect(countedThrough(Date.UTC(2026, 9, 20), windowEnd)).toBe(Date.UTC(2026, 9, 20))
	})
})

describe("changeText", () => {
	it("signs the change and drops it when there is nothing earlier", () => {
		expect(changeText({ value: 112, previous: 100 })).toBe("+12%")
		expect(changeText({ value: 96, previous: 100 })).toBe("-4%")
		expect(changeText({ value: 100, previous: 100 })).toBe("0%")
		expect(changeText({ value: 100, previous: null })).toBeUndefined()
		expect(changeText({ value: 100, previous: 0 })).toBeUndefined()
	})
})

describe("lifecycle", () => {
	// Mon Oct 19 to Wed Oct 21, read at noon on the 21st: the last day is still running.
	const now = Date.UTC(2026, 9, 21, 12)
	const bucket = (day: string, newUsers: number, reactivated: number, retained: number) => ({
		bucket: day,
		newUsers,
		reactivated,
		retained,
		churnedNew: 1,
		churnedReactivated: 2,
		churnedRetained: 3,
	})
	const data = {
		interval: "day",
		buckets: [
			bucket("2026-10-19", 5, 10, 40),
			bucket("2026-10-20", 4, 8, 50),
			bucket("2026-10-21", 1, 2, 20),
		],
	} as const

	it("stacks both sides from the zero line outward and marks the day still running", () => {
		const columns = lifecycleColumns(data, now)
		expect(columns[1]).toMatchObject({
			label: "Tue, Oct 20",
			axisLabel: "Oct 20",
			up: [50, 8, 4],
			down: [3, 2, 1],
			isPartial: false,
		})
		expect(columns[2]?.isPartial).toBe(true)
	})

	it("reads the figures off the last day that has ended", () => {
		expect(lifecycleLatest(data, now)).toEqual({
			label: "Tue, Oct 20",
			active: 62,
			newUsers: 4,
			reactivated: 8,
			retained: 50,
			churned: 6,
		})
		expect(lifecycleLatest({ interval: "day", buckets: [] }, now)).toBeNull()
	})

	it("nets the users who joined against the ones who left", () => {
		const [, column] = lifecycleColumns(data, now)
		// 62 active, 12 of them new or back, 6 gone.
		expect(column === undefined ? [] : lifecycleSummary(column)).toEqual([
			{ label: "Active", value: "62" },
			{ label: "Net change", value: "+6" },
		])
	})

	it("names a week and a month by their first day", () => {
		const week = lifecycleColumns({ interval: "week", buckets: [bucket("2026-10-19", 1, 1, 1)] }, now)
		const month = lifecycleColumns({ interval: "month", buckets: [bucket("2026-10-01", 1, 1, 1)] }, now)
		expect(week[0]).toMatchObject({ label: "Week of Oct 19", axisLabel: "Oct 19", isPartial: true })
		expect(month[0]).toMatchObject({ label: "Oct 2026", axisLabel: "Oct", isPartial: true })
	})
})

describe("engagement", () => {
	const buckets = [
		{ days: 1, users: 50 },
		{ days: 3, users: 30 },
		{ days: 20, users: 20 },
	]

	it("folds the spread into bands that add up to everyone", () => {
		const bands = engagementBands(buckets)
		expect(Arr.map(bands, (band) => band.users)).toEqual([50, 30, 0, 0, 20, 0])
		expect(Arr.reduce(bands, 0, (sum, band) => sum + band.share)).toBeCloseTo(1)
	})

	it("finds the day count half the users are at or under", () => {
		expect(medianActiveDays(buckets)).toBe(1)
		expect(medianActiveDays([{ days: 2, users: 10 }, ...buckets])).toBe(2)
		expect(medianActiveDays([])).toBeNull()
	})
})

describe("retentionGrid", () => {
	// Mondays. The clock is Wednesday Oct 21, so the week of Oct 19 is still running.
	const now = Date.UTC(2026, 9, 21, 12)
	const data = {
		interval: "week",
		cohorts: [
			{ cohort: "2026-10-05", size: 100, retained: [40, 10] },
			{ cohort: "2026-10-12", size: 300, retained: [60] },
			{ cohort: "2026-10-19", size: 50, retained: [] },
		],
	} as const

	it("marks the period that has not ended and leaves later ones empty", () => {
		const [, first, second, third] = retentionGrid(data, now).rows
		expect(first?.cells).toEqual([
			{ rate: 0.4, count: 40, isPartial: false },
			{ rate: 0.1, count: 10, isPartial: true },
		])
		expect(second?.cells).toEqual([{ rate: 0.2, count: 60, isPartial: true }, null])
		expect(third?.cells).toEqual([null, null])
	})

	it("rolls up only the cohorts that finished a period", () => {
		const grid = retentionGrid(data, now)
		expect(grid.headings).toEqual(["Week 1", "Week 2"])
		expect(grid.rows[0]?.size).toBe(450)
		// Week 1 is over for the first cohort alone; nobody has finished week 2.
		expect(grid.rows[0]?.cells[0]?.rate ?? null).toBe(0.4)
		expect(grid.rows[0]?.cells[1]?.rate ?? null).toBeNull()
		// The roll-up names its own base: the one finished cohort, not all 450 users.
		expect(grid.rows[0]?.cells[0]).toEqual({ rate: 0.4, count: 40, of: 100 })
	})

	it("keeps a period cut short by the window partial, however late it is viewed", () => {
		// The window ended at noon on Oct 21; the page is open five days later.
		const through = countedThrough(Date.UTC(2026, 9, 26), now)
		const [, , second] = retentionGrid(data, through).rows
		// Oct 12's first week after ran Oct 19 to 25, and only Oct 19 to 21 was counted.
		expect(second?.cells[0]).toEqual({ rate: 0.2, count: 60, isPartial: true })
	})

	it("weights the roll-up by cohort size", () => {
		const grid = retentionGrid(data, Date.UTC(2026, 10, 30))
		// 40 of 100 and 60 of 300 came back: 100 of 400.
		expect(grid.rows[0]?.cells[0]?.rate ?? null).toBe(0.25)
	})

	it("has no rows when nobody was first seen in the window", () => {
		expect(retentionGrid({ interval: "week", cohorts: [] }, now).rows).toEqual([])
	})
})

describe("the fixture app", () => {
	const window = { startTime: "2026-08-04 00:00:00", endTime: "2026-11-04 13:04:00" }

	it.each(["day", "week", "month"] as const)(
		"counts the same new users per %s in both reads",
		(interval) => {
			const newIn = new Map(
				Arr.map(
					fixtureLifecycle(window, interval).buckets,
					(bucket) => [bucket.bucket, bucket.newUsers] as const,
				),
			)
			const cohorts = fixtureRetention(window, interval).cohorts
			expect(cohorts.length).toBeGreaterThan(0)
			expect(Arr.map(cohorts, (cohort) => cohort.size)).toEqual(
				Arr.map(cohorts, (cohort) => newIn.get(cohort.cohort)),
			)
		},
	)
})
