import { describe, expect, it } from "vitest"
import * as CalendarDate from "./calendar-date"
import { modifyFields } from "./struct"

const d = CalendarDate.make

it("CalendarDate", () => {
	// refuses an impossible date and knows leap years
	expect(() => d(2026, 2, 29)).toThrow()
	expect(d(2024, 2, 29)).toEqual({ year: 2024, month: 2, day: 29 })
	expect(CalendarDate.lastOfMonth(d(2100, 2, 1))).toEqual(d(2100, 2, 28))
	expect(CalendarDate.lastOfMonth(d(2000, 2, 1))).toEqual(d(2000, 2, 29))

	// adds days across months and years, and counts days between
	expect.soft(CalendarDate.addDays(d(2026, 12, 31), 1)).toEqual(d(2027, 1, 1))
	expect.soft(CalendarDate.addDays(d(2024, 3, 1), -1)).toEqual(d(2024, 2, 29))
	expect.soft(CalendarDate.daysUntil(d(2026, 1, 1), d(2027, 1, 1))).toBe(365)
	expect.soft(CalendarDate.daysUntil(d(2026, 1, 10), d(2026, 1, 1))).toBe(-9)

	// names the weekday and finds the week around a date
	expect.soft(CalendarDate.dayOfWeek(d(2026, 12, 2))).toBe("Wednesday")
	expect.soft(CalendarDate.dayOfWeek(d(2000, 1, 1))).toBe("Saturday")
	expect.soft(CalendarDate.startOfWeek(d(2026, 12, 2), "Monday")).toEqual(d(2026, 11, 30))
	expect.soft(CalendarDate.endOfWeek(d(2026, 12, 2), "Sunday")).toEqual(d(2026, 12, 5))

	// compares dates, data-first and curried
	expect.soft(CalendarDate.isBefore(d(2026, 1, 1), d(2026, 1, 2))).toBe(true)
	expect.soft(CalendarDate.isAfterOrEqual(d(2026, 1, 2))(d(2026, 1, 2))).toBe(true)
	expect.soft(CalendarDate.isEqual(d(2026, 1, 2), { year: 2026, month: 1, day: 2 })).toBe(true)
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
