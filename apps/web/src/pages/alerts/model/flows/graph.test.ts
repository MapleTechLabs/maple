import type { AlertFlowGraph } from "@maple/domain/alert-flows"
import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { shiftDownstream, UNSET_RULE } from "./graph"

const graph: AlertFlowGraph = {
	nodes: [
		{ id: "signal", kind: "signal", rule_id: UNSET_RULE, position: { x: 0, y: 0 } },
		{ id: "wait", kind: "wait", minutes: 3, recheck: true, position: { x: 0, y: 200 } },
		{ id: "end", kind: "end", outcome: "done", position: { x: 0, y: 400 } },
		{ id: "other", kind: "end", outcome: "recovered", position: { x: 300, y: 400 } },
	],
	edges: [
		{ from: "signal", to: "wait" },
		{ from: "wait.holds", to: "end" },
	],
}

describe("making room above a step", () => {
	test("the step and what follows it move down; steps before it and beside it stay", () => {
		const moved = shiftDownstream(graph, "wait", 150)
		expect(Arr.map(moved.nodes, (node) => [node.id, node.position?.y])).toEqual([
			["signal", 0],
			["wait", 350],
			["end", 550],
			["other", 400],
		])
	})
})
