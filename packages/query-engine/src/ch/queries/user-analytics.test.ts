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

	it("reads every user of an org small enough to fold whole and scales a count by the share it was read from", () => {
		expect.soft(userAnalyticsBuckets(0)).toBe(USER_ANALYTICS_BUCKETS)
		expect.soft(userAnalyticsBuckets(rowsPerBucket(USER_ANALYTICS_MAX_ROWS))).toBe(USER_ANALYTICS_BUCKETS)

		expect.soft(userAnalyticsScale(undefined)).toBe(1)
		expect.soft(userAnalyticsScale(USER_ANALYTICS_BUCKETS)).toBe(1)
		expect.soft(userAnalyticsScale(64)).toBe(16)
		// A share the table cannot hold reads every user.
		expect.soft(userAnalyticsScale(0)).toBe(1)
		expect.soft(userAnalyticsScale(2.5)).toBe(1)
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
})
