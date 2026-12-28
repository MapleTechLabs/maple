import { expect, test } from "vitest"
import { timeRangeDisplay } from "./time-range-label"

const NOW = Date.UTC(2026, 11, 28, 12)
const label = (startTime: string, endTime = "2026-12-28 12:00:00") =>
	timeRangeDisplay(startTime, endTime, "UTC", NOW)

test("a window that ends now reads as the span it covers, never an approximate one", () => {
	expect(label("2026-12-28 11:00:00")).toBe("Last 1 hour")
	expect(label("2026-12-28 10:30:00")).toBe("Last 90 minutes")
	expect(label("2026-12-27 00:00:00")).toBe("Last 36 hours")
	expect(label("2026-12-18 12:00:00")).toBe("Last 10 days")
	expect(label("2026-12-14 12:00:00")).toBe("Last 2 weeks")
	expect(label("2026-11-28 12:00:30")).toBe("Last 30 days")
})

test("a span no unit fills, and a window that ended earlier, show both ends", () => {
	expect(label("2026-12-25 04:47:00")).toBe("Dec 25, 04:47 - Dec 28, 12:00")
	expect(label("2026-12-28 09:00:00", "2026-12-28 10:00:00")).toBe("Dec 28, 09:00 - Dec 28, 10:00")
})
