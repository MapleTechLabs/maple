import * as Calendar from "@maple/views/data/calendar-date"
import { describe, expect, it } from "vitest"
import { Option } from "effect"
import { appliedRange, dayAfterKey, focusedDay, init, isEndBeforeStart } from "./custom-range"

const TODAY = Calendar.make(2026, 12, 28)
const seed = { startTime: null, endTime: null, timeZone: "UTC", today: TODAY, lastDay: TODAY }

describe("custom range", () => {
	it("opens on the shown window's first month, else on today's", () => {
		const shown = init({ ...seed, startTime: "2026-09-30 08:15:00", endTime: "2026-10-02 09:30:00" })
		expect(shown).toMatchObject({
			viewYear: 2026,
			viewMonth: 9,
			startInput: "08:15",
			endInput: "09:30",
		})
		expect(init(seed)).toMatchObject({ viewYear: 2026, viewMonth: 12 })
	})

	it("moves by day, week and month from the keyboard, up to the last enabled day", () => {
		const model = init(seed)
		const from = Calendar.make(2026, 12, 1)
		const after = (key: string) => Option.getOrNull(dayAfterKey(model, from, key))
		expect(after("ArrowLeft")).toEqual(Calendar.make(2026, 11, 30))
		expect(after("ArrowDown")).toEqual(Calendar.make(2026, 12, 8))
		expect(after("PageUp")).toEqual(Calendar.make(2026, 11, 1))
		expect(after("Home")).toEqual(Calendar.make(2026, 11, 29))
		expect(after("PageDown")).toEqual(TODAY)
		expect(after("a")).toBeNull()
	})

	it("shows the month of the focused day, and stays put while it is on screen", () => {
		const model = init(seed)
		const shown = (month: number, year = 2026) => {
			const { viewYear, viewMonth } = focusedDay(model, Calendar.make(year, month, 15))
			return [viewYear, viewMonth]
		}
		expect(shown(12)).toEqual([2026, 12])
		expect(shown(1, 2027)).toEqual([2026, 12])
		expect(shown(11)).toEqual([2026, 11])
		expect(shown(2, 2027)).toEqual([2027, 1])
	})

	it("applies no window that ends at or before its start", () => {
		const day = init({ ...seed, startTime: "2026-12-01 09:00:00", endTime: "2026-12-01 17:00:00" })
		expect(Option.getOrNull(appliedRange(day))).toEqual({
			startTime: "2026-12-01 09:00:00",
			endTime: "2026-12-01 17:00:00",
		})
		expect(isEndBeforeStart(day)).toBe(false)
		for (const endInput of ["08:00", "09:00"]) {
			expect(appliedRange({ ...day, endInput })).toEqual(Option.none())
			expect(isEndBeforeStart({ ...day, endInput })).toBe(true)
		}
		expect(isEndBeforeStart({ ...day, endInput: "" })).toBe(false)
	})
})
