import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { layoutPaths, toGraph } from "./paths-layout"

// Anchor fanning into 7 destinations: 5 named events + $other + ended.
const sevenNodeRows = [
	{ hop: 1, fromNode: "page_view", toNode: "signup", count: 40 },
	{ hop: 1, fromNode: "page_view", toNode: "docs", count: 30 },
	{ hop: 1, fromNode: "page_view", toNode: "pricing", count: 25 },
	{ hop: 1, fromNode: "page_view", toNode: "login", count: 20 },
	{ hop: 1, fromNode: "page_view", toNode: "blog", count: 15 },
	{ hop: 1, fromNode: "page_view", toNode: "$other", count: 10 },
	{ hop: 1, fromNode: "page_view", toNode: "", count: 10 },
]

describe("layoutPaths", () => {
	test("keeps positive ribbon heights for a seven-node column in a two-row tile", () => {
		const { nodes, links } = toGraph(sevenNodeRows)
		for (const height of [64, 88]) {
			const layout = layoutPaths(nodes, links, 400, height, false)
			expect(layout.links.length).toBe(7)
			expect(Arr.every(layout.links, (link) => link.h > 0)).toBe(true)
		}
	})

	test("uses the full 10px node gap when vertical room permits", () => {
		const { nodes, links } = toGraph(sevenNodeRows)
		const layout = layoutPaths(nodes, links, 400, 320, false)
		const first = layout.nodes.get("1:signup")
		const second = layout.nodes.get("1:docs")
		expect(first).toBeDefined()
		expect(second).toBeDefined()
		if (first !== undefined && second !== undefined) {
			expect(second.y - (first.y + first.h)).toBeCloseTo(10, 5)
		}
	})
})
