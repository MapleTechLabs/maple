import { createChartScene, type SceneNode } from "@tanstack/charts"
import { Array as Arr, Option } from "effect"
import { describe, expect, test } from "vitest"
import { buildQueryBuilderArea } from "./area"
import { buildQueryBuilderBar } from "./bar"

const bucket = "2026-10-01T00:00:00Z"
const date = new Date(bucket)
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
const area = buildQueryBuilderArea({
	_tag: "QueryBuilderArea",
	...shared,
	hidden: [],
	chrome: { border: "gray", background: "white" },
	containerWidth: 600,
	gradientPrefix: "stack",
})
const flatten = (nodes: ReadonlyArray<SceneNode>): ReadonlyArray<SceneNode> =>
	Arr.flatMap(nodes, (node) => (node.kind === "group" ? flatten(node.children) : [node]))

describe("stacked series", () => {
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
				["credit", undefined],
				["web", "40%"],
				["api", "60%"],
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
