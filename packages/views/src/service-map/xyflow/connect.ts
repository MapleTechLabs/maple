import * as XYSystem from "@xyflow/system"
import { Number as Num, Array as Arr } from "effect"
import type { HandleBounds, MeasuredNode, Viewport, XY } from "./geometry"

// Connecting edges: the pure half of a handle drag (`XYHandle`), what the Mount hands
// @xyflow/system and how a drop becomes a connection. `attach.ts` wires it to the DOM.

/** The `flowId` in every handle's `data-id` (`1-<node>-<handle>-<type>`), as `flowHandle` writes it. */
export const FLOW_ID = "1"

const POSITIONS = {
	top: XYSystem.Position.Top,
	right: XYSystem.Position.Right,
	bottom: XYSystem.Position.Bottom,
	left: XYSystem.Position.Left,
} as const satisfies Record<HandleBounds["position"], XYSystem.Position>

export interface LookupNode {
	readonly position: XY
	readonly measured: MeasuredNode
}

const systemHandle = (nodeId: string, handle: HandleBounds): XYSystem.HandleBounds => ({
	id: handle.id ?? null,
	nodeId,
	x: handle.x,
	y: handle.y,
	position: POSITIONS[handle.position],
	type: handle.type,
	width: handle.width,
	height: handle.height,
})

/** React Flow's `nodeLookup` for XYHandle: each node's absolute position and measured handles. */
export const nodeLookupOf = (nodes: ReadonlyArray<LookupNode>): Map<string, XYSystem.InternalNodeBase> =>
	new Map(
		Arr.map(nodes, ({ position, measured }) => {
			const handles = Arr.map(measured.handles, (handle) => systemHandle(measured.id, handle))
			const node: XYSystem.InternalNodeBase = {
				id: measured.id,
				position: { x: position.x, y: position.y },
				data: {},
				measured: { width: measured.width, height: measured.height },
				internals: {
					positionAbsolute: { x: position.x, y: position.y },
					z: 0,
					userNode: { id: measured.id, position: { x: position.x, y: position.y }, data: {} },
					handleBounds: {
						source: Arr.filter(handles, (handle) => handle.type === "source"),
						target: Arr.filter(handles, (handle) => handle.type === "target"),
					},
					isParent: false,
				},
			}
			return [measured.id, node] as const
		}),
	)

/** A pane-relative screen point in flow space. */
export const toFlowPoint = (point: XY, viewport: Viewport): XY => ({
	x: Num.divideUnsafe(Num.subtract(point.x, viewport.x), viewport.zoom),
	y: Num.divideUnsafe(Num.subtract(point.y, viewport.y), viewport.zoom),
})

export interface DroppedConnection {
	readonly source: string
	readonly sourceHandle: string | null
	readonly target: string
	readonly targetHandle: string | null
}

/**
 * Where a handle drag lands: the target handle XYHandle found, else the node under the pointer,
 * so dropping anywhere on a node's card connects to it. Never the node it started from.
 */
export const droppedConnection = (
	from: { readonly source: string; readonly sourceHandle: string | null },
	handle: DroppedConnection | null,
	nodeUnderPointer: string | null,
): DroppedConnection | null => {
	if (handle !== null && handle.target !== from.source) return handle
	if (nodeUnderPointer === null || nodeUnderPointer === from.source) return null
	return { ...from, target: nodeUnderPointer, targetHandle: null }
}
