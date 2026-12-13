import { createChartScene, type SceneNode } from "@tanstack/charts"
import { DateTime, Number as Num, Array as Arr, Option } from "effect"
import { describe, expect, test } from "vitest"
import { buildQueryBuilderArea } from "./area"
import { buildQueryBuilderBar } from "./bar"
import { linearYDomain } from "../plot/plot-scales"

const bucket = "2026-10-01T00:00:00Z"
const date = DateTime.toDateUtc(DateTime.makeUnsafe(bucket))
const shared = {
	data: [
		{ bucket, api: 60, web: 40, credit: -20 },
		{ bucket: "2026-10-02T00:00:00Z", api: 55, web: 45, credit: 0 },
	],
	colors: { s1: "red", s2: "green", s3: "blue" },
	fallbackColor: "gray",
	focusedKey: "s1",
	unit: "currency:USD",
	stacked: true,
	showTooltip: true,
	nowMs: Date.UTC(2026, 9, 5),
	timeZone: "UTC",
}
const bar = buildQueryBuilderBar({ _tag: "QueryBuilderBar", ...shared })
const areaSpec = {
	_tag: "QueryBuilderArea",
	...shared,
	hidden: [],
	chrome: { border: "gray", background: "white" },
	containerWidth: 600,
	gradientPrefix: "stack",
} as const
const area = buildQueryBuilderArea(areaSpec)
const flatten = (nodes: ReadonlyArray<SceneNode>): ReadonlyArray<SceneNode> =>
	Arr.flatMap(nodes, (node) => (node.kind === "group" ? flatten(node.children) : [node]))

describe("stacked series", () => {
	test("charges and credits occupy opposite sides of zero in the plot and axis", () => {
		expect(linearYDomain({ rows: shared.data, keys: ["api", "web", "credit"], stacked: true })).toEqual([
			-20, 100,
		])
		const { tooltip: _tooltip, ...bands } = area.definition
		if (!("marks" in bands)) throw new Error("Expected chart marks")
		const nodes = flatten(createChartScene(bands, { width: 600, height: 200 }).nodes)
		const bounds = (color: string) => {
			const band = Option.getOrThrow(
				Arr.findFirst(nodes, (node) => node.kind === "area" && node.style?.fill === color),
			)
			if (band.kind !== "area") throw new Error("Expected an area")
			const ys = Arr.map(band.points, ([, y]) => y)
			return { top: Num.ReducerMin.combineAll(ys), bottom: Num.ReducerMax.combineAll(ys) }
		}
		const charges = bounds("red")
		const credits = bounds("blue")
		expect(credits.top).toBeCloseTo(charges.bottom)
		expect(credits.bottom).toBeGreaterThan(credits.top)
	})

	test.each(["line", "area"] as const)(
		"a single %s reading keeps dimmed siblings visible, even when estimated",
		(mark) => {
			for (const partial of [false, true]) {
				const built = buildQueryBuilderArea({
					...areaSpec,
					mark,
					showPoints: true,
					data: [{ bucket, api: 10, web: 20, partial }],
				})
				const { tooltip: _tooltip, ...definition } = built.definition
				if (!("marks" in definition)) throw new Error("Expected chart marks")
				const nodes = flatten(createChartScene(definition, { width: 600, height: 200 }).nodes)
				expect(
					Arr.flatMap(nodes, (node) =>
						node.kind === "dot" && node.style?.stroke === undefined
							? [[node.style?.fill, node.style?.fillOpacity ?? 1]]
							: [],
					),
				).toEqual([
					["red", 1],
					["green", 0.18],
				])
			}
		},
	)

	test("bar and area tooltips include credits in the net total and use only positive values for shares", () => {
		const row = { bucket, date, s1: 60, s2: 40, s3: -20 }
		const point = {
			key: "s1:0",
			markId: "s1",
			group: "s1",
			groupLabel: "api",
			datumIndex: 0,
			xValue: date,
			yValue: 60,
			x: 0,
			y: 0,
			color: "red",
		}
		const cell = { row, key: "s1", color: "red", value: 60, base: 0, partial: false, top: false }
		for (const tip of [
			bar.tooltipOf([{ ...point, datum: cell }]),
			area.tooltipOf([{ ...point, datum: row }]),
		]) {
			const tooltip = Option.getOrThrow(tip)
			if (tooltip._tag !== "Bucket") throw new Error("Expected a bucket tooltip")
			expect(tooltip.total).toBe("$80.00")
			expect(Arr.map(tooltip.rows, (entry) => [entry.label, entry.secondary])).toEqual([
				["web", "40%"],
				["api", "60%"],
				["credit", undefined],
			])
		}
	})

	test("only sibling bars and area edges are dimmed when the first series is pinned", () => {
		const { tooltip: _barTooltip, ...bars } = bar.definition
		const { tooltip: _areaTooltip, ...bands } = area.definition
		if (!("marks" in bars && "marks" in bands)) throw new Error("Expected chart marks")
		const size = { width: 600, height: 200 }
		const rects = flatten(createChartScene(bars, size).nodes)
		const edges = flatten(createChartScene(bands, size).nodes)
		for (const [color, opacity] of [
			["red", 1],
			["green", 0.18],
		] as const) {
			expect(
				Arr.flatMap(rects, (node) =>
					node.kind === "rect" && node.style?.fill === color ? [node.style.fillOpacity ?? 1] : [],
				),
			).toEqual([opacity, opacity])
			expect(
				Arr.flatMap(edges, (node) =>
					node.kind === "polyline" && node.style?.stroke === color
						? [node.style.strokeOpacity ?? 1]
						: [],
				),
			).toEqual([opacity])
		}
	})
})
