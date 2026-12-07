import { describe, expect, it } from "vitest"
import { RAW_SQL_TEMPLATES } from "./raw-sql-templates"
import { rawSqlDisplayTypeFor, WIDGET_TYPES } from "@maple/domain/http"
import { Record as Rec } from "effect"

describe("rawSqlDisplayTypeFor", () => {
	it("maps gauge onto the scalar stat shape", () => {
		// RawSqlDisplayType has no `gauge` member: a gauge is a scalar on an arc, the same single-row
		// shape as a stat; without this a raw-SQL gauge fell through to "line" and fed a timeseries
		// into the gauge.
		expect(rawSqlDisplayTypeFor("gauge")).toBe("stat")
	})

	it("derives line/bar/area from the chart's chartId", () => {
		expect(rawSqlDisplayTypeFor("chart", "query-builder-line")).toBe("line")
		expect(rawSqlDisplayTypeFor("chart", "query-builder-bar")).toBe("bar")
		expect(rawSqlDisplayTypeFor("chart", "query-builder-area")).toBe("area")
	})

	it("maps each breakdown visualization to its own display type", () => {
		for (const panel of ["pie", "histogram", "heatmap", "funnel", "hbar"] as const) {
			expect(rawSqlDisplayTypeFor(WIDGET_TYPES[panel].visualization), panel).toBe(panel)
		}
	})

	it("keeps line/bar/area on one shared template so switching among them is a no-op", () => {
		expect(RAW_SQL_TEMPLATES.line).toBe(RAW_SQL_TEMPLATES.bar)
		expect(RAW_SQL_TEMPLATES.line).toBe(RAW_SQL_TEMPLATES.area)
	})

	it("scopes every template to the org via $__orgFilter", () => {
		for (const [displayType, sql] of Rec.toEntries(RAW_SQL_TEMPLATES)) {
			expect(sql, displayType).toContain("$__orgFilter")
		}
	})
})
