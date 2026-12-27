import * as Calendar from "@maple/views/data/calendar-date"
import { describe, expect, it } from "vitest"
import { Option } from "effect"
import { appliedRange, init, isEndBeforeStart } from "./custom-range"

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
