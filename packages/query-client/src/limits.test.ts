import { describe, expect, it } from "vitest"
import { formatRangeSeconds, maxRangeSecondsForKind, validateRelativeRange } from "./limits"

describe("maxRangeSecondsForKind", () => {
	it("accepts a year of rollups, a month of breakdowns and a week of raw rows", () => {
		const accepts = (kind: Parameters<typeof maxRangeSecondsForKind>[0], range: string) =>
			validateRelativeRange(range, maxRangeSecondsForKind(kind)).ok
		expect(accepts("timeseries", "365d")).toBe(true)
		expect(accepts("breakdown", "365d")).toBe(false)
		expect(accepts("breakdown", "1mo")).toBe(true)
		expect(accepts("list", "1mo")).toBe(false)
		expect(accepts("list", "7d")).toBe(true)
	})
})

describe("formatRangeSeconds", () => {
	it("renders sub-day spans as hours and minutes", () => {
		expect(formatRangeSeconds(6 * 3600)).toBe("6 hours")
		expect(formatRangeSeconds(3600)).toBe("1 hour")
		expect(formatRangeSeconds(900)).toBe("15 minutes")
	})
})

describe("validateRelativeRange", () => {
	it("reports malformed shorthand separately from an over-wide one", () => {
		const result = validateRelativeRange("last week")
		expect(result.ok).toBe(false)
		expect(result.error).toContain("Invalid time range")
		expect(result.seconds).toBeUndefined()
	})
})
