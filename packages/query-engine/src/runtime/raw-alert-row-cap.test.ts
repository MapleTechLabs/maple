import { describe, expect, it } from "vitest"
import { rawAlertRowCapDetail } from "./raw-sql-alerts"

describe("rawAlertRowCapDetail", () => {
	it("says grouping cannot help when one series alone overflows", () => {
		const detail = rawAlertRowCapDetail(
			{ startTime: "2026-11-01 00:00:00", endTime: "2026-11-30 00:00:00" },
			60,
		)
		expect(detail).toContain("grouping cannot fit it")
		expect(detail).not.toContain("series:")
	})
})
