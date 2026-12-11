import { describe, expect, it } from "vitest"
import { spanIdOf, spanNode } from "../fixtures/trace-fixture"
import { toSpanNode, toSpanNodes } from "./trace-data"
import { Option } from "effect"

const tree = [spanNode("root", 0, [spanNode("child", 1, [])], { spanAttributes: { "http.method": "GET" } })]

describe("toSpanNodes", () => {
	it("copies the tree into the helpers' shape, children included", () => {
		const [root] = toSpanNodes(tree)
		expect(root?.spanId).toBe(spanIdOf("root"))
		expect(root?.spanAttributes).toEqual({ "http.method": "GET" })
		expect(root?.children[0]?.spanId).toBe(spanIdOf("child"))
	})

	it("hands back one copy per tree, and per node, however often it is asked", () => {
		expect(toSpanNodes(tree)).toBe(toSpanNodes(tree))
		const [root] = toSpanNodes(tree)
		const [child] = tree[0]?.children ?? []
		expect(Option.getOrUndefined(Option.map(Option.fromUndefinedOr(child), toSpanNode))).toBe(
			root?.children[0],
		)
	})

	it("copies another tree with equal content on its own", () => {
		const other = [spanNode("root", 0, [spanNode("child", 1, [])])]
		expect(toSpanNodes(other)).not.toBe(toSpanNodes(tree))
	})
})
