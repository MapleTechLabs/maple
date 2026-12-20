import { Array as Arr } from "effect"
import { expect, it } from "vitest"
import { dailyGbMonths, daysInUtcMonth } from "./storage-pricing"

it("daily storage share", () => {
	// splits a month's GB stored over the days of that UTC month
	expect.soft(daysInUtcMonth(Date.UTC(2026, 1, 14))).toBe(28)
	expect.soft(daysInUtcMonth(Date.UTC(2028, 1, 29, 23, 59))).toBe(29)
	expect.soft(daysInUtcMonth(Date.UTC(2026, 10, 30, 23, 59))).toBe(30)
	expect.soft(dailyGbMonths(310, Date.UTC(2026, 11, 1))).toBeCloseTo(10, 9)

	// adds up to the GB stored over a whole month held flat
	const days = daysInUtcMonth(Date.UTC(2026, 0, 1))
	const month = Arr.makeBy(days, (day) => dailyGbMonths(300, Date.UTC(2026, 0, day + 1)))
	expect.soft(Arr.reduce(month, 0, (sum, value) => sum + value)).toBeCloseTo(300, 9)
})
