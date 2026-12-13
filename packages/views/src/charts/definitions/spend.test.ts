import { createChartScene, type SceneNode } from "@tanstack/charts"
import { DateTime, Number as Num, Array as Arr, Option, String as Str } from "effect"
import { describe, expect, test } from "vitest"
import { buildSpendCumulative } from "./spend"

const DAY = 86_400_000
const day = (
	index: number,
	bands: Record<string, number | null>,
	future: boolean,
	projected: number | null,
) => ({
	date: Str.slice(0, 10)(DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 9, 1 + index)))),
	dayMs: Date.UTC(2026, 9, 1) + index * DAY,
	bands,
	projected,
	future,
})

// Day 0 and 1 happened ($20 then $30 spent); days 2 to 5 are to come, landing at $80.
const built = buildSpendCumulative({
	_tag: "SpendCumulative",
	points: [
		day(0, { base: 10, logs: 10 }, false, null),
		day(1, { base: 10, logs: 20 }, false, 30),
		day(2, { base: null, logs: null }, true, null),
		day(3, { base: null, logs: null }, true, null),
		day(4, { base: null, logs: null }, true, null),
		day(5, { base: null, logs: null }, true, 80),
	],
	bands: [
		{ key: "base", label: "Base plan", color: "#555" },
		{ key: "logs", label: "Logs", color: "#0af" },
	],
	primary: "#f80",
	chrome: { border: "#ccc", background: "#fff" },
	projected: 80,
	yMax: 100,
	currency: "usd",
})

const hover = (point: ReturnType<typeof day>) => {
	const tooltip = Option.getOrUndefined(
		built.tooltipOf([
			{
				key: "projected",
				markId: "projected",
				group: null,
				groupLabel: "",
				datum: point,
				datumIndex: 0,
				xValue: DateTime.toDateUtc(DateTime.makeUnsafe(point.dayMs)),
				yValue: 0,
				x: 0,
				y: 0,
				color: "#f80",
			},
		]),
	)
	return tooltip?._tag === "Bucket" ? tooltip : undefined
}

describe("spend chart tooltip", () => {
	test("a day to come reads its point on the projection line", () => {
		const tooltip = hover(day(3, { base: null, logs: null }, true, null))
		expect(
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(tooltip), (tooltip) =>
					Arr.map(tooltip.rows, (row) => [row.label, row.value]),
				),
			),
		).toEqual([["Projected", "$55.00"]])
	})

	test("a day that happened lists each band and the total", () => {
		const tooltip = hover(day(1, { base: 10, logs: 20 }, false, 30))
		expect(
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(tooltip), (tooltip) =>
					Arr.map(tooltip.rows, (row) => row.value),
				),
			),
		).toEqual(["$10.00", "$20.00"])
		expect(tooltip?.total).toBe("$30.00")
	})
})

const flatten = (nodes: ReadonlyArray<SceneNode>): ReadonlyArray<SceneNode> =>
	Arr.flatMap(nodes, (node) => (node.kind === "group" ? flatten(node.children) : [node]))

describe("spend chart stacked band geometry", () => {
	test("draws fill-only stacked areas with separate top-edge lines at cumulative bounds", () => {
		const { tooltip: _tooltip, ...definition } = built.definition
		const scene = "marks" in definition ? createChartScene(definition, { width: 600, height: 200 }) : null
		expect(scene).not.toBeNull()
		if (scene === null) return
		const nodes = flatten(scene.nodes)
		const areas = Arr.filter(nodes, (node) => node.kind === "area")
		const polylines = Arr.filter(nodes, (node) => node.kind === "polyline")
		expect(areas.length).toBe(2)
		expect(
			Arr.every(areas, (node) => node.style?.stroke === "none" || node.style?.stroke === undefined),
		).toBe(true)

		// Each band's closed polygon ring holds [top0, top1, bottom1, bottom0].
		const baseArea = Arr.findFirst(areas, (node) => node.style?.fill === "#555")
		const logsArea = Arr.findFirst(areas, (node) => node.style?.fill === "#0af")
		const baseEdge = Arr.findFirst(polylines, (node) => node.style?.stroke === "#555")
		const logsEdge = Arr.findFirst(polylines, (node) => node.style?.stroke === "#0af")
		expect(Option.isSome(baseArea)).toBe(true)
		expect(Option.isSome(logsArea)).toBe(true)
		expect(Option.isSome(baseEdge)).toBe(true)
		expect(Option.isSome(logsEdge)).toBe(true)
		if (
			Option.isNone(baseArea) ||
			Option.isNone(logsArea) ||
			Option.isNone(baseEdge) ||
			Option.isNone(logsEdge)
		)
			return

		expect(baseEdge.value.points.length).toBe(2)
		expect(logsEdge.value.points.length).toBe(2)

		// Day 1: `base` spans 0->10 and `logs` spans 10->30 on a 0..100 y-axis.
		const day1X = baseEdge.value.points[1]?.[0]
		expect(day1X).toBeDefined()
		const yBoundsAt = (points: ReadonlyArray<readonly [number, number]>, x: number) => {
			const ys = Arr.flatMap(points, ([px, py]) => (Math.abs(px - x) < 1e-3 ? [py] : []))
			return { top: Num.ReducerMin.combineAll(ys), bottom: Num.ReducerMax.combineAll(ys) }
		}
		if (day1X === undefined) return
		const baseDay1 = yBoundsAt(baseArea.value.points, day1X)
		const logsDay1 = yBoundsAt(logsArea.value.points, day1X)
		expect(baseDay1.bottom).toBeGreaterThan(baseDay1.top)
		expect(logsDay1.bottom).toBeCloseTo(baseDay1.top, 3)
		expect(logsDay1.top).toBeLessThan(logsDay1.bottom)
		// `logs` (10->30, span 20) is twice as tall as `base` (0->10, span 10).
		expect((logsDay1.bottom - logsDay1.top) / (baseDay1.bottom - baseDay1.top)).toBeCloseTo(2, 3)
		// Each band's separate top-edge line sits on its area's upper boundary.
		expect(baseEdge.value.points[1]?.[1]).toBeCloseTo(baseDay1.top, 3)
		expect(logsEdge.value.points[1]?.[1]).toBeCloseTo(logsDay1.top, 3)
	})
})
