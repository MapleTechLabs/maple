import { describe, expect, it } from "vitest"
import { formatTimeRangeInTimezone } from "../timezone-format"

describe("formatTimeRangeInTimezone", () => {
	it("omits the repeated date for same-day bounds in the viewer timezone", () => {
		expect(
			formatTimeRangeInTimezone("2026-10-01 12:00:00", "2026-10-01 13:30:00", {
				timeZone: "America/Los_Angeles",
			}),
		).toBe("Oct 1, 05:00 - 06:30")
	})

	it("shows both dates when bounds cross midnight in the target timezone", () => {
		expect(
			formatTimeRangeInTimezone("2026-10-01 06:00:00", "2026-10-01 08:00:00", {
				timeZone: "America/Los_Angeles",
			}),
		).toBe("Sep 30, 23:00 - Oct 1, 01:00")
	})

	it("handles ISO timestamps and falls back to raw strings when unparseable", () => {
		expect(
			formatTimeRangeInTimezone("2026-10-01T12:00:00Z", "2026-10-01T14:15:00Z", {
				timeZone: "UTC",
			}),
		).toBe("Oct 1, 12:00 - 14:15")
		expect(formatTimeRangeInTimezone("not-a-date", "also-bad", { timeZone: "UTC" })).toBe(
			"not-a-date - also-bad",
		)
	})
})
