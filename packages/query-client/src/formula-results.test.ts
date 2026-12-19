import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { buildFormulaResults, type QueryRunResult } from "./formula-results"
import { appendPercentChangeSeries, combineRows, mergeQueryRunResults } from "./query-set/series-merge"

const query = (name: string, first: number, second: number | null): QueryRunResult => ({
	queryId: name,
	queryName: name,
	source: "traces",
	status: "success",
	error: null,
	warnings: [],
	data: [
		{ bucket: "T", series: { all: first } },
		{ bucket: "U", series: second === null ? {} : { all: second } },
	],
})
const numerator = query("A", 6, 6)
const calculate = (expression: string, second: number | null = 2) =>
	Arr.getUnsafe(
		buildFormulaResults(
			[{ id: "f", name: "F", legend: "", expression }],
			[numerator, query("B", 2, second)],
		),
		0,
	)

describe("formula evaluation", () => {
	it.each(["A B +", "A()", "A + () B", "A + B *", "A * + B", "A /", "A B -", "A(B)", "(A)B"])(
		"rejects invalid infix order in %s",
		(expression) => {
			expect(calculate(expression)).toMatchObject({ status: "error", data: [] })
		},
	)

	it.each([
		["a / -(b + 1)", -2],
		["-(A - B) * 2", -8],
		["A - -B", 8],
		["--A + B * 2", 10],
	] as const)("respects precedence and unary minus in %s", (expression, expected) => {
		const result = calculate(expression)
		expect(result.operandNames).toEqual(["A", "B"])
		expect(result.data[0]?.series.F).toBe(expected)
	})

	it.each([null, 0])("keeps the gap for a denominator of %s through comparison", (second) => {
		const formula = calculate("A / B", second)
		expect(formula.warnings).not.toEqual([])
		const current = mergeQueryRunResults([numerator, formula], new Map())
		const previous = mergeQueryRunResults([calculate("A / B")], new Map(), { seriesSuffix: " (prev)" })
		const rows = combineRows([current, previous])
		appendPercentChangeSeries(rows, current.seriesNameByStableKey, previous.seriesNameByStableKey)
		expect(rows).toEqual([
			{ bucket: "T", A: 6, F: 3, "F (prev)": 3, "F (%Δ)": 0 },
			{ bucket: "U", A: 6, "F (prev)": 3 },
		])
	})

	it.each([null, 0])("retains a chart gap for %s when all operands are hidden", (second) => {
		const a = query("A", 6, 6)
		a.data.push({ bucket: "V", series: { all: 6 } })
		const formulas = buildFormulaResults(
			[
				{ id: "f", name: "F", legend: "", expression: "A / B" },
				{ id: "g", name: "G", legend: "", expression: "F + 1" },
			],
			[a, query("B", 2, second)],
			{ includeEmptyBuckets: true },
		)
		expect(combineRows([mergeQueryRunResults(formulas, new Map())])).toEqual([
			{ bucket: "T", F: 3, G: 4 },
			{ bucket: "U" },
		])
	})

	it("preserves empty readings when a hidden constant replaces a literal", () => {
		const [constant, chained, literal] = buildFormulaResults(
			[
				{ id: "c", name: "C", legend: "", expression: "42" },
				{ id: "f", name: "F", legend: "", expression: "A / C" },
				{ id: "g", name: "G", legend: "", expression: "A / 42" },
			],
			[query("A", 84, null)],
			{ includeEmptyBuckets: true },
		)
		expect(constant?.data).toEqual([
			{ bucket: "T", series: { C: 42 } },
			{ bucket: "U", series: {} },
		])
		expect(chained?.data).toEqual([
			{ bucket: "T", series: { F: 2 } },
			{ bucket: "U", series: {} },
		])
		expect(chained?.warnings).toEqual(literal?.warnings)
	})

	it("warns only about missing readings on the common operand grid", () => {
		const a = query("A", 6, 6)
		const b = query("B", 2, 2)
		a.data.push({ bucket: "V", series: {} })
		b.data.push({ bucket: "V", series: {} }, { bucket: "W", series: { all: 2 } })
		const [result] = buildFormulaResults(
			[{ id: "f", name: "F", legend: "", expression: "A / B" }],
			[a, b],
			{ includeEmptyBuckets: true },
		)
		expect(result?.warnings).toEqual([
			"Skipped 1 bucket due to missing values for formula operands (bucket: V)",
		])
	})
})
