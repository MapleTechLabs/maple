import { describe, expect, it } from "vitest"
import { rowsExtent } from "./trace-genai"

const WINDOW = { startTime: "2026-11-22 12:00:00", endTime: "2026-11-22 12:01:00" }

describe("rowsExtent", () => {
	it("keeps the window when no row reaches outside it", () => {
		expect(rowsExtent(WINDOW, [])).toEqual(WINDOW)
		expect(
			rowsExtent(WINDOW, [{ timestamp: "2026-11-22 12:00:30.000000000", durationMs: 1200 }]),
		).toEqual(WINDOW)
	})

	it("reaches to the end of a row that outlasts the window", () => {
		const threeHours = 3 * 3_600_000
		expect(
			rowsExtent(WINDOW, [{ timestamp: "2026-11-22 12:00:30.000000000", durationMs: threeHours }]),
		).toEqual({ startTime: WINDOW.startTime, endTime: "2026-11-22 15:00:30" })
	})

	it("ignores a row whose timestamp does not parse", () => {
		expect(rowsExtent(WINDOW, [{ timestamp: "not a time", durationMs: 5 }])).toEqual(WINDOW)
	})
})
