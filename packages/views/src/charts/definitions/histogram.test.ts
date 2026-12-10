import { createChartScene, type SceneNode } from "@tanstack/charts"
import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { buildCategoricalHistogram, buildNumericHistogram } from "./histogram"

const flatten = (nodes: ReadonlyArray<SceneNode>): ReadonlyArray<SceneNode> =>
	Arr.flatMap(nodes, (node) => (node.kind === "group" ? flatten(node.children) : [node]))

describe("histogram definitions", () => {
	test("numeric histogram keeps small positive bins visible at 100px plot height and zero bins at zero", () => {
		const built = buildNumericHistogram({
			_tag: "NumericHistogram",
			bins: [
				{ x1: 0, x2: 10, value: 1000 },
				{ x1: 10, x2: 20, value: 1 },
				{ x1: 20, x2: 30, value: 0 },
			],
			color: "#f80",
			unit: null,
			useLogY: false,
			showTooltip: false,
		})
		const { tooltip: _tooltip, ...definition } = built.definition
		const nodes =
			"marks" in definition
				? flatten(createChartScene(definition, { width: 400, height: 100 }).nodes)
				: []
		const rects = Arr.filter(nodes, (node) => node.kind === "rect")
		expect(rects.length).toBe(3)
		expect(rects[1]?.height).toBeGreaterThanOrEqual(0.5)
		expect(rects[2]?.height).toBe(0)
	})

	test("categorical histogram keeps bars visible with 200 prebucketed categories at 380px width", () => {
		const built = buildCategoricalHistogram({
			_tag: "CategoricalHistogram",
			bins: Arr.makeBy(200, (index) => ({ name: `cat-${index}`, value: (index % 10) + 1 })),
			color: "#f80",
			useLogY: false,
			showTooltip: false,
		})
		const { tooltip: _tooltip, ...definition } = built.definition
		const nodes =
			"marks" in definition
				? flatten(createChartScene(definition, { width: 380, height: 160 }).nodes)
				: []
		const rects = Arr.filter(nodes, (node) => node.kind === "rect")
		expect(rects.length).toBe(200)
		expect(Arr.every(rects, (rect) => rect.width > 0)).toBe(true)
	})
})
