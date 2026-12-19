import { expect, it } from "vitest"
import { rawSqlWidgets } from "./audit-raw-sql"
import { Array as Arr } from "effect"

// The walker returning nothing reads as "all clear", which is the one wrong
// answer an audit must not give — so pin the document shapes it has to find.
it("rawSqlWidgets", () => {
	{
		// finds a raw_sql data source on a widget
		const payload = {
			widgets: [
				{ id: "w0", dataSource: { kind: "query", queries: [] } },
				{ id: "w1", dataSource: { kind: "raw_sql", sql: "SELECT 1" } },
			],
		}
		expect.soft(rawSqlWidgets(payload)).toEqual([{ widgetId: "w1", sql: "SELECT 1", sourceForm: "kind" }])
	}
	{
		// attributes the sql to the nearest enclosing id
		const payload = { widgets: [{ id: "w7", dataSource: { kind: "raw_sql", sql: "SELECT 2" } }] }
		expect.soft(rawSqlWidgets(payload)[0]?.widgetId).toBe("w7")
	}
	{
		// finds several, including nested ones
		const payload = {
			widgets: [
				{ id: "a", dataSource: { kind: "raw_sql", sql: "SELECT 1" } },
				{ id: "b", panels: [{ id: "b1", dataSource: { kind: "raw_sql", sql: "SELECT 2" } }] },
			],
		}
		expect.soft(rawSqlWidgets(payload)).toEqual([
			{ widgetId: "a", sql: "SELECT 1", sourceForm: "kind" },
			{ widgetId: "b1", sql: "SELECT 2", sourceForm: "kind" },
		])
	}

	// ignores a raw_sql marker with no sql string
	expect.soft(rawSqlWidgets({ widgets: [{ id: "w", dataSource: { kind: "raw_sql" } }] })).toEqual([])

	// Live documents are v3, but the pre-v3 form is still what `/v2/dashboards`
	// speaks and what any un-backfilled row would hold — the accessor reads both,
	// and the audit must not quietly stop at the current one.
	{
		// finds the pre-v3 endpoint/params shape
		const payload = {
			widgets: [{ id: "old", dataSource: { endpoint: "raw_sql_chart", params: { sql: "SELECT 3" } } }],
		}
		expect
			.soft(rawSqlWidgets(payload))
			.toEqual([{ widgetId: "old", sql: "SELECT 3", sourceForm: "route" }])
	}
	{
		// finds both shapes in one document
		const payload = {
			widgets: [
				{ id: "v3", dataSource: { kind: "raw_sql", sql: "SELECT 1" } },
				{ id: "v2", dataSource: { endpoint: "raw_sql_chart", params: { sql: "SELECT 2" } } },
			],
		}
		expect.soft(Arr.map(rawSqlWidgets(payload), (w) => [w.widgetId, w.sourceForm])).toEqual([
			["v3", "kind"],
			["v2", "route"],
		])
	}

	// survives nulls and non-objects
	expect.soft(rawSqlWidgets(null)).toEqual([])
	expect.soft(rawSqlWidgets({ widgets: [null, 3, "x", undefined] })).toEqual([])
})
