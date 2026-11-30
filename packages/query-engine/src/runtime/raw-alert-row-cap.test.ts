import { describe, expect, it } from "vitest"
import { rawAlertRowCapDetail } from "./query-engine"

describe("rawAlertRowCapDetail", () => {
	it("names how many series fit the row cap over a preview range", () => {
		// 24h of 5-minute windows is 288 windows, so 1000 rows hold 3 series.
		const detail = rawAlertRowCapDetail(
			{ startTime: "2026-11-24 00:00:00", endTime: "2026-11-25 00:00:00" },
			300,
		)
		expect(detail).toContain("288 windows")
		expect(detail).toContain("Group to at most 3 series")
	})

	it("never offers more series than a raw alert may group, nor fewer than one", () => {
		expect(
			rawAlertRowCapDetail({ startTime: "2026-11-24 00:00:00", endTime: "2026-11-24 00:05:00" }, 300),
		).toContain("at most 100 series")
		expect(
			rawAlertRowCapDetail({ startTime: "2026-11-01 00:00:00", endTime: "2026-11-30 00:00:00" }, 60),
		).toContain("at most 1 series")
	})
})
