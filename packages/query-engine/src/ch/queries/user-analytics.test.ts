import { describe, expect, it } from "vitest"
import {
	USER_ANALYTICS_BUCKETS,
	USER_ANALYTICS_MAX_ROWS,
	userAnalyticsBuckets,
	userAnalyticsScale,
	usersActiveSeries,
} from "./user-analytics"

describe("userAnalyticsBuckets", () => {
	const rowsPerBucket = (rows: number) => rows / USER_ANALYTICS_BUCKETS

	it("reads every user of an org small enough to fold whole", () => {
		expect(userAnalyticsBuckets(0)).toBe(USER_ANALYTICS_BUCKETS)
		expect(userAnalyticsBuckets(rowsPerBucket(USER_ANALYTICS_MAX_ROWS))).toBe(USER_ANALYTICS_BUCKETS)
	})

	it("halves the share until the rows it reads fit", () => {
		// Just over the most a read folds: half the users bring it back under.
		expect(userAnalyticsBuckets(rowsPerBucket(USER_ANALYTICS_MAX_ROWS) + 1)).toBe(512)
		// Fifty million rows: a sixteenth is 3.1 million, an eighth would be 6.3 million.
		expect(userAnalyticsBuckets(rowsPerBucket(50_000_000))).toBe(64)
	})

	it("never reads less than one bucket", () => {
		expect(userAnalyticsBuckets(1e12)).toBe(1)
	})

	it("scales a count by the share it was read from", () => {
		expect(userAnalyticsScale(undefined)).toBe(1)
		expect(userAnalyticsScale(USER_ANALYTICS_BUCKETS)).toBe(1)
		expect(userAnalyticsScale(64)).toBe(16)
		// A share the table cannot hold reads every user.
		expect(userAnalyticsScale(0)).toBe(1)
		expect(userAnalyticsScale(2.5)).toBe(1)
	})
})

describe("usersActiveSeries", () => {
	// Day 20,761 is 2026-11-04.
	const window = { startDay: 20_761, endDay: 20_765 }

	it("sums the trailing changes day by day, over days nothing moved on", () => {
		const series = usersActiveSeries(
			[
				{ day: "2026-11-04", daily: 3, weeklyChange: 5, monthlyChange: 9 },
				{ day: "2026-11-07", daily: 1, weeklyChange: -2, monthlyChange: 1 },
			],
			window,
		)
		expect(series).toEqual([
			{ day: "2026-11-04", daily: 3, weekly: 5, monthly: 9 },
			{ day: "2026-11-05", daily: 0, weekly: 5, monthly: 9 },
			{ day: "2026-11-06", daily: 0, weekly: 5, monthly: 9 },
			{ day: "2026-11-07", daily: 1, weekly: 3, monthly: 10 },
			{ day: "2026-11-08", daily: 0, weekly: 3, monthly: 10 },
		])
	})

	it("answers every day of an empty window with zeros", () => {
		expect(usersActiveSeries([], { startDay: 20_761, endDay: 20_762 })).toEqual([
			{ day: "2026-11-04", daily: 0, weekly: 0, monthly: 0 },
			{ day: "2026-11-05", daily: 0, weekly: 0, monthly: 0 },
		])
	})
})
