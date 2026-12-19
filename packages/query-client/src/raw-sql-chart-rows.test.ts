import { describe, expect, it } from "vitest"
import { rawSqlRowsForDisplay } from "./raw-sql-chart-rows"

describe("raw SQL chart readings", () => {
	it.each(["line", "bar", "area"])("protects the %s time axis from numeric aliases", (display) => {
		const date = "2026-01-02 00:00:00"
		const data = [{ date, "bucket (2)": 7, bucket: 5, partial: 6, ["__proto__"]: 2 }]
		expect(rawSqlRowsForDisplay(data, display)).toEqual([
			{ bucket: date, "bucket (2)": 7, "bucket (3)": 5, "partial (2)": 6, "__proto__ (2)": 2 },
		])
		expect(rawSqlRowsForDisplay(data, "table")).toBe(data)
	})

	it("leaves null and blank cells absent while retaining actual zeros", () => {
		const bucket = "2026-01-02 00:00:00"
		expect(rawSqlRowsForDisplay([{ bucket, A: null, B: "  ", C: 0, D: "0" }], "line")).toEqual([
			{ bucket, C: 0, D: 0 },
		])
	})
})
