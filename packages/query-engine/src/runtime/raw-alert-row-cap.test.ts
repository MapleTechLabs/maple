import { describe, expect, it } from "vitest"
import { rawAlertRowCapDetail } from "./query-engine"

describe("rawAlertRowCapDetail", () => {
	it("names how many series fit the row cap over a preview range", () => {
		// 24h of 5-minute windows, plus the bucket the inclusive end opens: 289, so 1000 rows hold 3 series.
		const detail = rawAlertRowCapDetail(
			{ startTime: "2026-11-24 00:00:00", endTime: "2026-11-25 00:00:00" },
			300,
		)
		expect(detail).toContain("289 windows")
		expect(detail).toContain("Group to at most 3 series")
	})

	it("counts the extra bucket an inclusive end opens, so the advice fits the cap", () => {
		// 00:00 to 16:40 at 5 minutes is 200 intervals and 201 buckets: 5 series would be 1,005 rows.
		const detail = rawAlertRowCapDetail(
			{ startTime: "2026-11-24 00:00:00", endTime: "2026-11-24 16:40:00" },
			300,
		)
		expect(detail).toContain("Group to at most 4 series")
	})

	it("never offers more series than a raw alert may group", () => {
		expect(
			rawAlertRowCapDetail({ startTime: "2026-11-24 00:00:00", endTime: "2026-11-24 00:05:00" }, 300),
		).toContain("at most 100 series")
	})

	it("says grouping cannot help when one series alone overflows", () => {
		const detail = rawAlertRowCapDetail(
			{ startTime: "2026-11-01 00:00:00", endTime: "2026-11-30 00:00:00" },
			60,
		)
		expect(detail).toContain("grouping cannot fit it")
		expect(detail).not.toContain("series:")
	})

	it("treats a whole-range read as one window", () => {
		expect(
			rawAlertRowCapDetail(
				{ startTime: "2026-11-01 00:00:00", endTime: "2026-11-30 00:00:00", wholeRange: true },
				60,
			),
		).toContain("at most 100 series")
	})
})
