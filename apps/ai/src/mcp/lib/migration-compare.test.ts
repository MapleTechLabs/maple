import { Record as Rec } from "effect"
import { describe, expect, it } from "vitest"
import type { RawSqlInspectionData } from "./inspect-widget"
import { valueOfRows } from "./migration-compare"

const widgetOf = (reduceToValue?: { field: string; aggregate?: "first" | "sum" | "avg" }) => ({
	id: "w",
	visualization: "stat" as const,
	display: { unit: "number" as const },
	layout: { x: 0, y: 0, w: 4, h: 4 },
	dataSource: {
		kind: "raw_sql" as const,
		sql: "SELECT amount WHERE $__orgFilter",
		displayType: "stat" as const,
		...(reduceToValue && { transform: { reduceToValue } }),
	},
})
const dataOf = (rows: RawSqlInspectionData["rows"], truncated = false): RawSqlInspectionData => ({
	endpoint: "raw_sql",
	sql: "",
	status: "ok",
	rowCount: rows.length,
	columns: Rec.keys(rows[0] ?? {}),
	rows,
	truncated,
	timeRange: { startTime: "2026-12-19 12:00:00", endTime: "2026-12-20 12:00:00", source: "override" },
})
const ROWS = [
	{ service: "api", amount: 5 },
	{ service: "web", amount: "7" },
]

describe("the number of an SQL widget", () => {
	it("is the one it shows", () => {
		const sum = widgetOf({ field: "amount", aggregate: "sum" })
		expect(valueOfRows(sum, dataOf(ROWS))).toEqual({ value: 12, unit: "number" })
		expect(valueOfRows(widgetOf({ field: "value" }), dataOf(ROWS, true))).toMatchObject({ value: 5 })
		expect(valueOfRows(sum, dataOf([]))).toMatchObject({ value: null })
	})

	it("is not worked out from part of the rows", () => {
		const outcome = valueOfRows(widgetOf({ field: "amount", aggregate: "sum" }), dataOf(ROWS, true))
		expect(outcome).toEqual({
			failed: "Maple can't compare one number worked out from this many rows. Look at both",
		})
	})

	it("is the rows of a widget that shows no single number", () => {
		expect(valueOfRows(widgetOf(), dataOf(ROWS))).toMatchObject({ value: 2, isRowCount: true })
		expect(valueOfRows(widgetOf(), dataOf([{ amount: 5 }]))).toMatchObject({ value: 5 })
		expect(valueOfRows({ ...widgetOf(), visualization: "table" }, dataOf([{ amount: 5 }]))).toMatchObject(
			{ value: 1, isRowCount: true },
		)
	})
})
