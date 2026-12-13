import * as DateTime from "effect/DateTime"
import { describe, expect, it } from "vitest"
import * as CalendarDate from "./calendar-date"
import { modifyFields } from "./struct"

const d = CalendarDate.make

describe("CalendarDate", () => {
	it("refuses an impossible date and knows leap years", () => {
		expect(() => d(2026, 2, 29)).toThrow()
		expect(d(2024, 2, 29)).toEqual({ year: 2024, month: 2, day: 29 })
		expect(CalendarDate.lastOfMonth(d(2100, 2, 1))).toEqual(d(2100, 2, 28))
		expect(CalendarDate.lastOfMonth(d(2000, 2, 1))).toEqual(d(2000, 2, 29))
	})

	it("adds days across months and years, and counts days between", () => {
		expect(CalendarDate.addDays(d(2026, 12, 31), 1)).toEqual(d(2027, 1, 1))
		expect(CalendarDate.addDays(d(2024, 3, 1), -1)).toEqual(d(2024, 2, 29))
		expect(CalendarDate.daysUntil(d(2026, 1, 1), d(2027, 1, 1))).toBe(365)
		expect(CalendarDate.daysUntil(d(2026, 1, 10), d(2026, 1, 1))).toBe(-9)
	})

	it("clamps the day when adding months or years", () => {
		expect(CalendarDate.addMonths(d(2026, 1, 31), 1)).toEqual(d(2026, 2, 28))
		expect(CalendarDate.addMonths(d(2026, 1, 15), -1)).toEqual(d(2025, 12, 15))
		expect(CalendarDate.addYears(d(2024, 2, 29), 1)).toEqual(d(2025, 2, 28))
	})

	it("names the weekday and finds the week around a date", () => {
		expect(CalendarDate.dayOfWeek(d(2026, 12, 2))).toBe("Wednesday")
		expect(CalendarDate.dayOfWeek(d(2000, 1, 1))).toBe("Saturday")
		expect(CalendarDate.startOfWeek(d(2026, 12, 2), "Monday")).toEqual(d(2026, 11, 30))
		expect(CalendarDate.endOfWeek(d(2026, 12, 2), "Sunday")).toEqual(d(2026, 12, 5))
	})

	it("compares dates, data-first and curried", () => {
		expect(CalendarDate.isBefore(d(2026, 1, 1), d(2026, 1, 2))).toBe(true)
		expect(CalendarDate.isAfterOrEqual(d(2026, 1, 2))(d(2026, 1, 2))).toBe(true)
		expect(CalendarDate.isEqual(d(2026, 1, 2), { year: 2026, month: 1, day: 2 })).toBe(true)
	})

	it("reads the date in a time zone", () => {
		const instant = DateTime.toDateUtc(DateTime.makeUnsafe(Date.UTC(2026, 11, 2, 23, 30)))
		expect(CalendarDate.fromDateInZone(instant, "UTC")).toEqual(d(2026, 12, 2))
		expect(CalendarDate.fromDateInZone(instant, "Asia/Tokyo")).toEqual(d(2026, 12, 3))
	})
})

describe("modifyFields", () => {
	it("updates only the named fields, data-first or curried", () => {
		const model = { count: 1, name: "a" }
		expect(modifyFields(model, { count: (n) => n + 1 })).toEqual({ count: 2, name: "a" })
		expect(
			modifyFields<typeof model, { name: (s: string) => string }>({ name: (s) => `${s}!` })(model),
		).toEqual({
			count: 1,
			name: "a!",
		})
	})
})
