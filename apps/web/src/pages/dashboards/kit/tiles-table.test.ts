import { Array as Arr } from "effect"
import { expect, test } from "vitest"
import { boardWith, storedOf } from "../widget/widget.testing"
import { formatCell, tableColumnsOf } from "./tiles"

const table = storedOf(
	boardWith(
		"table",
		{ kind: "query", resultShape: "breakdown", queries: [] },
		{
			columns: [
				{ field: "name", header: "service.name", align: "left" },
				{ field: "value", header: "error_rate", unit: "percent", align: "right" },
			],
		},
	),
	"w",
)
const headersOf = (rows: Parameters<typeof tableColumnsOf>[1]) =>
	Arr.map(tableColumnsOf(table, rows), (column) => [column.field, column.header, column.unit])

test("a grouped table shows a column per query when two answer, and its saved one when one does", () => {
	expect(headersOf([{ name: "api", A: 0.02, Errors: 12 }])).toEqual([
		["name", "service.name", undefined],
		["A", "A", undefined],
		["Errors", "Errors", undefined],
	])
	// the first group answered by one query only
	expect(
		Arr.map(
			headersOf([
				{ name: "web", A: 0.1 },
				{ name: "api", A: 0.02, Errors: 12 },
			]),
			([field]) => field,
		),
	).toEqual(["name", "A", "Errors"])
	expect(headersOf([{ name: "api", value: 0.02 }])).toEqual([
		["name", "service.name", undefined],
		["value", "error_rate", "percent"],
	])
})

test("a hidden column stays hidden when a grouped table grows a column per query", () => {
	const hiding = storedOf(
		boardWith(
			"table",
			{ kind: "query", resultShape: "breakdown", queries: [] },
			{
				columns: [
					{ field: "name", header: "service.name", align: "left" },
					{ field: "value", header: "error_rate", align: "right" },
					{ field: "Errors", header: "Errors", hidden: true },
				],
			},
		),
		"w",
	)
	const fields = Arr.map(
		tableColumnsOf(hiding, [{ name: "api", A: 0.02, Errors: 12 }]),
		(column) => column.field,
	)
	expect(fields).toEqual(["name", "A"])
})

test("a table with no saved columns shows every query's column, whichever group answered first", () => {
	const bare = storedOf(
		boardWith("table", { kind: "query", resultShape: "breakdown", queries: [] }, {}),
		"w",
	)
	const fields = Arr.map(
		tableColumnsOf(bare, [
			{ name: "web", A: 0.1 },
			{ name: "api", A: 0.02, Errors: 12 },
		]),
		(column) => column.field,
	)
	expect(fields).toEqual(["name", "A", "Errors"])
})

test("a blank cell reads as no value, with or without a unit", () => {
	expect(formatCell("", "percent")).toBe(formatCell(null, "percent"))
	expect(formatCell(" ")).toBe(formatCell(null))
	expect(formatCell("0", "percent")).not.toBe(formatCell(null, "percent"))
})
