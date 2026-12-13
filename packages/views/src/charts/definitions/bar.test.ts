import { createChartScene, type SceneNode } from "@tanstack/charts"
import { DateTime, Array as Arr, Option } from "effect"
import { describe, expect, test } from "vitest"
import type { TimeseriesRow } from "../timeseries-rows"
import { buildQueryBuilderBar, cellsOf, visibleSeries } from "./bar"

const SERIES = [
	{ key: "s1", label: "api", color: "red" },
	{ key: "s2", label: "web", color: "green" },
	{ key: "s3", label: "worker", color: "blue" },
]

const row = (minute: number, values: Readonly<Record<string, number>>): TimeseriesRow => ({
	bucket: `2026-10-01 12:0${minute}:00`,
	date: DateTime.toDateUtc(DateTime.makeUnsafe(Date.UTC(2026, 9, 1, 12, minute))),
	...values,
})

/** The series keys whose cell is the top of its column, one entry per bucket. */
const topsOf = (rows: ReadonlyArray<TimeseriesRow>): ReadonlyArray<ReadonlyArray<string>> =>
	Arr.map(rows, (bucket) =>
		Arr.map(
			Arr.filter(cellsOf(rows, SERIES, -1, true), (cell) => cell.row === bucket && cell.top),
			(cell) => cell.key,
		),
	)

describe("visibleSeries", () => {
	const definitions = [
		{ chartKey: "s1", rawKey: "api" },
		{ chartKey: "s2", rawKey: "web" },
		{ chartKey: "s3", rawKey: "worker" },
	]
	const colors = { s1: "red", s2: "green", s3: "blue" }

	test("a series the legend hid is left out, and the rest keep their keys and colours", () => {
		expect(visibleSeries(definitions, colors, "grey", ["s2"])).toEqual([
			{ key: "s1", label: "api", color: "red" },
			{ key: "s3", label: "worker", color: "blue" },
		])
	})

	test("a hidden series adds nothing to its column's stack", () => {
		const cells = cellsOf(
			[row(0, { s1: 5, s2: 3, s3: 2 })],
			visibleSeries(definitions, colors, "grey", ["s2"]),
			-1,
			true,
		)

		expect(Arr.map(cells, (cell) => [cell.key, cell.base, cell.value])).toEqual([
			["s1", 0, 5],
			["s3", 5, 2],
		])
	})
})

describe("cellsOf", () => {
	test("the top of a stack is its last series with a value, not the last series", () => {
		const rows = [
			row(0, { s1: 5, s2: 3, s3: 0 }),
			row(1, { s1: 0, s2: 0, s3: 2 }),
			row(2, { s1: 4, s2: 0, s3: 0 }),
		]

		expect(topsOf(rows)).toEqual([["s2"], ["s3"], ["s1"]])
	})

	test("an empty bucket has no top", () => {
		expect(topsOf([row(0, { s1: 0, s2: 0, s3: 0 })])).toEqual([[]])
	})

	test("credits stack downward separately from positive charges", () => {
		const cells = cellsOf([row(0, { s1: -10, s2: 40, s3: -15 })], SERIES, -1, true)
		expect(Arr.map(cells, (cell) => cell.base)).toEqual([0, 0, -10])
	})

	test("a stacked cell starts where the series under it end", () => {
		const cells = cellsOf([row(0, { s1: 5, s2: 3, s3: 2 })], SERIES, -1, true)

		expect(Arr.map(cells, (cell) => cell.base)).toEqual([0, 5, 8])
	})
})

const flatten = (nodes: ReadonlyArray<SceneNode>): ReadonlyArray<SceneNode> =>
	Arr.flatMap(nodes, (node) => (node.kind === "group" ? flatten(node.children) : [node]))

describe("buildQueryBuilderBar", () => {
	test("grouped bars keep positive width across 60 buckets and 5 series at 600px", () => {
		const start = Date.UTC(2026, 9, 1, 12, 0)
		const data = Arr.makeBy(60, (index) => ({
			bucket: DateTime.formatIso(DateTime.makeUnsafe(start + index * 60_000)),
			a: 10 + index,
			b: 20 + index,
			c: 15 + index,
			d: 8 + index,
			e: 5 + index,
		}))
		const built = buildQueryBuilderBar({
			_tag: "QueryBuilderBar",
			data,
			colors: { a: "#111", b: "#222", c: "#333", d: "#444", e: "#555" },
			fallbackColor: "#999",
			unit: null,
			stacked: false,
			showTooltip: false,
			nowMs: start + 120 * 60_000,
			timeZone: "UTC",
		})
		const { tooltip: _tooltip, ...definition } = built.definition
		const nodes =
			"marks" in definition
				? flatten(createChartScene(definition, { width: 600, height: 200 }).nodes)
				: []
		const bars = Arr.filter(nodes, (node) => node.kind === "rect")
		expect(bars.length).toBe(300)
		expect(Arr.every(bars, (bar) => bar.width > 0)).toBe(true)
	})

	test("stacked bars keep positive width across 60 buckets in a narrow 200px chart", () => {
		const start = Date.UTC(2026, 9, 1, 12, 0)
		const data = Arr.makeBy(60, (index) => ({
			bucket: DateTime.formatIso(DateTime.makeUnsafe(start + index * 60_000)),
			a: 10 + index,
			b: 20 + index,
		}))
		const built = buildQueryBuilderBar({
			_tag: "QueryBuilderBar",
			data,
			colors: { a: "#111", b: "#222" },
			fallbackColor: "#999",
			unit: null,
			stacked: true,
			showTooltip: false,
			nowMs: start + 120 * 60_000,
			timeZone: "UTC",
		})
		const { tooltip: _tooltip, ...definition } = built.definition
		const nodes =
			"marks" in definition
				? flatten(createChartScene(definition, { width: 200, height: 160 }).nodes)
				: []
		const bars = Arr.filter(nodes, (node) => node.kind === "rect")
		expect(bars.length).toBe(120)
		expect(Arr.every(bars, (bar) => bar.width > 0)).toBe(true)
	})

	test("stacked bar tooltips read top-down with shares, total, quiet zeros, partial badge, and vs avg", () => {
		const start = Date.UTC(2026, 9, 1, 0, 0)
		const data = [
			{
				bucket: DateTime.formatIso(DateTime.makeUnsafe(start)),
				aws: 60,
				anthropic: 40,
				other: 0,
				partial: true,
			},
		]
		const built = buildQueryBuilderBar({
			_tag: "QueryBuilderBar",
			data,
			colors: { s1: "#111", s2: "#222", s3: "#333" },
			fallbackColor: "#999",
			focusedKey: "s2",
			partialBadge: "estimated",
			referenceAvg: 80,
			unit: "currency:USD",
			stacked: true,
			showTooltip: true,
			nowMs: start + 24 * 3600_000,
			timeZone: "UTC",
		})
		const firstRow = data[0]
		expect(firstRow).toBeDefined()
		const tip = built.tooltipOf([
			{
				key: "bars:s1:0",
				markId: "bars",
				group: "s1",
				groupLabel: "s1",
				datum: {
					row: {
						bucket: firstRow?.bucket ?? "",
						date: DateTime.toDateUtc(DateTime.makeUnsafe(start)),
						s1: 60,
						s2: 40,
						s3: 0,
						partial: true,
					},
					key: "s1",
					color: "#111",
					value: 60,
					base: 0,
					partial: true,
					top: false,
				},
				datumIndex: 0,
				xValue: DateTime.toDateUtc(DateTime.makeUnsafe(start)),
				yValue: 60,
				x: 0,
				y: 0,
				color: "#111",
			},
		])
		const tooltip = Option.getOrThrow(tip)
		if (tooltip._tag !== "Bucket") throw new Error("Expected a bucket tooltip")
		expect(tooltip.badge).toBe("estimated")
		expect(tooltip.highlighted).toBe("anthropic")
		expect(Arr.map(tooltip.rows, (r) => [r.label, r.quiet ?? false, r.secondary])).toEqual([
			["other", true, undefined],
			["anthropic", false, "40%"],
			["aws", false, "60%"],
		])
		expect(tooltip.total).toBe("$100.00")
		expect(tooltip.summary).toEqual([{ label: "vs daily avg", value: "+25%" }])
	})
})
