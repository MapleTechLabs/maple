import { DashboardWidgetSchema } from "@maple/domain/http"
import { Array as Arr, Record as Rec, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { RawSqlInspectionData } from "./inspect-widget"
import { outcomeOfWidget, valueOfPromql, valueOfQueries, valueOfRows } from "./migration-compare"
import { NO_WIDGET_VARIABLES } from "./widget-variables"

const widgetOf = (
	reduceToValue?: { field: string; aggregate?: "first" | "sum" | "avg" },
	transform: {
		limit?: number
		sortBy?: { field: string; direction: "asc" | "desc" }
		computeRatio?: { numeratorName: string; denominatorNames: Array<string> }
	} = {},
) => ({
	id: "w",
	visualization: "stat" as const,
	display: { unit: "number" as const },
	layout: { x: 0, y: 0, w: 4, h: 4 },
	dataSource: {
		kind: "raw_sql" as const,
		sql: "SELECT amount WHERE $__orgFilter",
		displayType: "stat" as const,
		transform: { ...transform, ...(reduceToValue && { reduceToValue }) },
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

it("the number of a PromQL widget", () => {
	const widget = (displayType: string, transform = {}) =>
		Schema.decodeUnknownSync(DashboardWidgetSchema)({
			...widgetOf(),
			visualization: displayType === "line" ? "chart" : displayType,
			dataSource: { kind: "promql", query: "up", displayType, transform },
		})
	const at = (bucket: string) => ({ bucket })
	const line = [{ ...at("a"), up: 2 }, at("b"), { ...at("c"), up: 4 }]
	const result = { rows: line, seriesCount: 1, stepSeconds: 60 }
	expect(valueOfPromql(widget("line"), result)).toMatchObject({
		value: 3,
		note: "Average of its points, 60 seconds apart",
	})
	expect(valueOfPromql(widget("line"), { ...result, seriesCount: 3 })).toMatchObject({
		value: 3,
		note: "Lines",
		isRowCount: true,
	})
	expect(valueOfPromql(widget("line"), { ...result, rows: [], seriesCount: 0 })).toMatchObject({
		value: null,
	})
	// A stat's rows come newest first.
	const newest = [
		{ ...at("c"), value: 4 },
		{ ...at("a"), value: 2 },
	]
	expect(
		valueOfPromql(widget("stat", { reduceToValue: { field: "value", aggregate: "first" } }), {
			...result,
			rows: newest,
		}),
	).toMatchObject({ value: 4 })
	expect(
		valueOfPromql(widget("table"), { ...result, rows: [{ name: "a", value: 1 }], seriesCount: 1 }),
	).toMatchObject({ value: 1, note: "Rows" })
})

describe("the number of an SQL widget", () => {
	it("is the one it shows", () => {
		const sum = widgetOf({ field: "amount", aggregate: "sum" })
		expect(valueOfRows(sum, dataOf(ROWS))).toEqual({ value: 12, unit: "number" })
		expect(valueOfRows(widgetOf({ field: "value" }), dataOf(ROWS, true))).toMatchObject({ value: 5 })
		// The widget says that there is no data, so the old tool may have none either.
		expect(valueOfRows(sum, dataOf([]))).toMatchObject({ value: 0, isRowCount: true })
		const average = widgetOf({ field: "amount", aggregate: "avg" })
		const rows = [{ amount: 10 }, { amount: null }, { amount: 20 }]
		expect(valueOfRows(average, dataOf(rows))).toMatchObject({ value: 15 })
		expect(valueOfRows(widgetOf({ field: "amount" }), dataOf(rows.slice(1)))).toMatchObject({ value: 20 })
		expect(valueOfRows(average, dataOf(rows.slice(1, 2)))).toMatchObject({ value: 0 })
	})

	it("is of the column with the first number when it names none", () => {
		const rows = [
			{ a: null, b: 5 },
			{ a: 9, b: 7 },
		]
		expect(valueOfRows(widgetOf({ field: "value" }), dataOf(rows))).toMatchObject({ value: 5 })
	})

	it("is not worked out from part of the rows", () => {
		const failed = "Maple can't compare one number worked out from this many rows. Look at both"
		const sum = widgetOf({ field: "amount", aggregate: "sum" })
		expect(valueOfRows(sum, dataOf(ROWS, true))).toEqual({ failed })
		// A reading may follow after the rows that were kept.
		const empty = dataOf([{ amount: null, other: 3 }], true)
		expect(valueOfRows(widgetOf({ field: "amount" }), empty)).toEqual({ failed })
	})

	it("is not compared when the widget sorts or limits its rows first", () => {
		const failed = "Maple can't compare one number of sorted, limited or renamed rows. Look at both"
		const sortBy = { field: "amount", direction: "desc" } as const
		expect(valueOfRows(widgetOf({ field: "amount" }, { sortBy }), dataOf(ROWS))).toEqual({ failed })
		const sum = { field: "amount", aggregate: "sum" } as const
		expect(valueOfRows(widgetOf(sum, { limit: 1 }), dataOf(ROWS))).toEqual({ failed })
	})

	it("is not compared when the widget shows a ratio of its rows, or a sum over text", () => {
		const computeRatio = { numeratorName: "ok", denominatorNames: ["all"] }
		expect(valueOfRows(widgetOf(undefined, { computeRatio }), dataOf(ROWS))).toEqual({
			failed: "Maple can't compare a widget that combines its rows or hides some. Look at both",
		})
		const sum = widgetOf({ field: "amount", aggregate: "sum" })
		expect(valueOfRows(sum, dataOf([{ amount: "12" }, { amount: "n/a" }]))).toEqual({
			failed: "Maple can't compare one number worked out from text. Look at both",
		})
	})

	it("is the rows of a widget that shows no single number", () => {
		const table = { ...widgetOf(), visualization: "table" as const }
		expect(valueOfRows(table, dataOf(ROWS))).toMatchObject({ value: 2, isRowCount: true })
		expect(valueOfRows(table, dataOf([{ amount: 5 }]))).toMatchObject({ value: 1, isRowCount: true })
	})

	it("is not compared when the tile has no way to show one", () => {
		expect(valueOfRows(widgetOf(), dataOf([{ amount: 5 }]))).toEqual({
			failed: "This widget shows no number: its data source needs transform.reduceToValue",
		})
	})

	it("is not compared when the options of a variable could not be listed", () => {
		const table = { ...widgetOf(), visualization: "table" as const }
		const variables = { ...NO_WIDGET_VARIABLES, unresolved: ["service"], unlisted: ["service"] }
		expect(outcomeOfWidget(table, { kind: "raw_sql", data: dataOf(ROWS), variables })).toEqual({
			failed: "Failed in Maple: the options of $service could not be listed",
		})
	})
})

describe("the number of a widget with queries", () => {
	const widget = (source: Record<string, unknown>) =>
		Schema.decodeUnknownSync(DashboardWidgetSchema)({
			id: "w",
			visualization: "table",
			display: {},
			layout: { x: 0, y: 0, w: 4, h: 4 },
			dataSource: { kind: "query", resultShape: "breakdown", ...source },
		})
	const query = (id: string) => ({
		id,
		name: id,
		dataSource: "traces",
		aggregation: "count",
		whereClause: "",
		groupBy: [],
		addOns: { groupBy: false, having: false, orderBy: false, limit: false, legend: false },
	})
	const line = { name: "all", min: 1, max: 9, avg: 5, validCount: 4 }
	const dataOfQueries = (...ids: ReadonlyArray<string>) => ({
		queries: Arr.map(ids, (queryId) => ({
			queryId,
			queryName: queryId,
			status: "ok" as const,
			stats: {
				rowCount: 3,
				seriesCount: 1,
				seriesStats: [{ ...line, nullCount: 0, zeroCount: 0, negativeCount: 0, samples: [] }],
			},
			flags: [],
		})),
	})

	it("leaves out a hidden formula", () => {
		const chart = widget({
			resultShape: "timeseries",
			queries: [query("a")],
			formulas: [{ id: "f", name: "F", expression: "A * 2", legend: "", hidden: true }],
		})
		expect(valueOfQueries(chart, dataOfQueries("a", "f"))).toMatchObject({ value: 20 })
	})

	it("adds up by the query that has the line", () => {
		const chart = widget({
			resultShape: "timeseries",
			queries: [{ ...query("a"), aggregation: "avg_duration" }, query("b")],
		})
		const { queries } = dataOfQueries("a", "b")
		const [empty, full] = queries
		const stats = { rowCount: 0, seriesCount: 0, seriesStats: [] }
		expect(valueOfQueries(chart, { queries: [{ ...empty!, stats }, full!] })).toMatchObject({ value: 20 })
	})

	it("is not one number picked from several queries", () => {
		const stat = (...ids: ReadonlyArray<string>) =>
			widget({
				resultShape: "timeseries",
				queries: Arr.map(ids, query),
				transform: { reduceToValue: { field: "b", aggregate: "sum" } },
			})
		const reduced = (...ids: ReadonlyArray<string>) => ({
			queries: Arr.map(dataOfQueries(...ids).queries, (one) => ({ ...one, reducedValue: 7 })),
		})
		expect(valueOfQueries(stat("b"), reduced("b"))).toMatchObject({ value: 7 })
		const limited = widget({
			queries: [query("b")],
			transform: { limit: 1, reduceToValue: { field: "b", aggregate: "sum" } },
		})
		expect(valueOfQueries(limited, reduced("b"))).toEqual({
			failed: "Maple can't compare one number of sorted, limited or renamed rows. Look at both",
		})
		expect(valueOfQueries(stat("a", "b"), reduced("a", "b"))).toEqual({
			failed: "Maple can't compare one number picked from several queries. Look at both",
		})
	})

	it("is not compared when Maple works it out from several rows", () => {
		const ratio = { computeRatio: { numeratorName: "a", denominatorNames: ["b"] } }
		expect(
			valueOfQueries(widget({ queries: [query("a")], transform: ratio }), dataOfQueries("a")),
		).toEqual({
			failed: "Maple can't compare a widget that combines its rows or hides some. Look at both",
		})
		const hiding = widget({
			resultShape: "timeseries",
			queries: [query("a")],
			transform: { hideSeries: { baseNames: ["a"] } },
		})
		expect(valueOfQueries(hiding, dataOfQueries("a"))).toEqual({
			failed: "Maple can't compare a widget that combines its rows or hides some. Look at both",
		})
		const two = widget({ queries: [query("a"), query("b")] })
		expect(valueOfQueries(two, dataOfQueries("a", "b"))).toEqual({
			failed: "Maple can't count the rows of several queries in one table. Look at both",
		})
	})
})
