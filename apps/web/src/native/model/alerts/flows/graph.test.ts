import type { AlertFlowGraph } from "@maple/domain/alert-flows"
import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { addNodeAt, canPlaceAt, shiftDownstream, UNSET_RULE, wiredPorts } from "./graph"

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

const edgesOf = (next: AlertFlowGraph) => Arr.map(next.edges, (edge) => `${edge.from}->${edge.to}`)

describe("adding a step at an anchor", () => {
	test("after a free output, the step hangs from that output and follows its source in the list", () => {
		const added = addNodeAt(graph, "notify", { nodeId: "wait", port: "recovered", before: null })
		expect(added?.id).toBe("notify")
		expect(edgesOf(added?.graph ?? graph)).toEqual([
			"signal->wait",
			"wait.holds->end",
			"wait.recovered->notify",
		])
		expect(Arr.map(added?.graph.nodes ?? [], (node) => node.id)).toEqual([
			"signal",
			"wait",
			"notify",
			"end",
			"other",
		])
	})

	test("on an edge, the step takes the edge's place and its first output carries on", () => {
		const added = addNodeAt(graph, "gate", { nodeId: "wait", port: "holds", before: "end" })
		expect(edgesOf(added?.graph ?? graph)).toEqual(["signal->wait", "wait.holds->gate", "gate.pass->end"])
	})

	test("a kind that cannot sit there is refused", () => {
		const after = { nodeId: "signal", port: "out", before: null }
		const onEdge = { nodeId: "signal", port: "out", before: "wait" }
		expect(canPlaceAt("signal", null)).toBe(true)
		expect(canPlaceAt("signal", after)).toBe(false)
		expect(canPlaceAt("end", after)).toBe(true)
		expect(canPlaceAt("end", onEdge)).toBe(false)
		expect(addNodeAt(graph, "incident_event", after)).toBeUndefined()
		expect(
			addNodeAt(graph, "notify", { nodeId: "signal", port: "missing", before: null }),
		).toBeUndefined()
	})

	test("the outputs an edge leaves through are the wired ones", () => {
		expect(Arr.fromIterable(wiredPorts(graph))).toEqual(["signal.out", "wait.holds"])
	})
})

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
