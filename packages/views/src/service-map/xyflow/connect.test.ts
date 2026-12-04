import { describe, expect, test } from "vitest"
import { Array as Arr, Option } from "effect"
import * as Canvas from "./canvas"
import { droppedConnection, nodeLookupOf, toFlowPoint } from "./connect"

const gate = {
	position: { x: 100, y: 40 },
	measured: {
		id: "gate",
		width: 200,
		height: 80,
		handles: [
			{ type: "target" as const, position: "top" as const, x: 97, y: -3, width: 6, height: 6 },
			{
				id: "pass",
				type: "source" as const,
				position: "bottom" as const,
				x: 47,
				y: 77,
				width: 6,
				height: 6,
			},
			{
				id: "suppressed",
				type: "source" as const,
				position: "bottom" as const,
				x: 147,
				y: 77,
				width: 6,
				height: 6,
			},
		],
	},
}

describe("node lookup for a handle drag", () => {
	test("splits a node's handles by type and keeps each output's id", () => {
		const node = nodeLookupOf([gate]).get("gate")
		expect(node?.internals.positionAbsolute).toEqual({ x: 100, y: 40 })
		const ids = (handles: ReadonlyArray<{ readonly id?: string | null }> | null | undefined) =>
			Arr.map(handles ?? [], (handle) => handle.id)
		expect(ids(node?.internals.handleBounds?.source)).toEqual(["pass", "suppressed"])
		expect(ids(node?.internals.handleBounds?.target)).toEqual([null])
	})
})

describe("where a handle drag lands", () => {
	const from = { source: "gate", sourceHandle: "pass" }

	test("a handle it snapped to wins over the node under the pointer", () => {
		const handle = { ...from, target: "wait", targetHandle: null }
		expect(droppedConnection(from, handle, "notify")).toEqual(handle)
	})

	test("dropped on a node's card, it connects to that node", () => {
		expect(droppedConnection(from, null, "wait")).toEqual({ ...from, target: "wait", targetHandle: null })
	})

	test("dropped on the pane or back on its own node, nothing connects", () => {
		expect(droppedConnection(from, null, null)).toBeNull()
		expect(droppedConnection(from, null, "gate")).toBeNull()
		expect(droppedConnection(from, { ...from, target: "gate", targetHandle: null }, null)).toBeNull()
	})
})

describe("the drawn connection line", () => {
	test("a pane point maps into flow space through the camera", () => {
		expect(toFlowPoint({ x: 250, y: 140 }, { x: 50, y: 40, zoom: 2 })).toEqual({ x: 100, y: 50 })
	})

	test("moves with the pointer and clears when the drag ends", () => {
		const canvas = Canvas.init({ minZoom: 0.5, maxZoom: 2, fitOnInit: Option.none() })
		const line = {
			source: "gate",
			sourceHandle: "pass",
			from: { x: 150, y: 120 },
			to: { x: 180, y: 260 },
		}
		const moving = Canvas.update(canvas, Canvas.Message.MovedConnection({ connection: line }), [])
		expect(Option.getOrNull(moving.connection)).toEqual(line)
		const ended = Canvas.update(moving, Canvas.Message.EndedConnection(), [])
		expect(Option.isNone(ended.connection)).toBe(true)
	})
})
