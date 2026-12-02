import { getServiceMapNodeColor } from "../graph/service-map-utils"
import { Option, Schema, Array as Arr } from "effect"
import { type HandleBounds, handlePoint, type MeasuredNode } from "../xyflow/geometry"
import { edgeGeometry } from "./edge"
import type { EffectiveGraph, FlowNode } from "./graph"
import { type MiniMapNode } from "./panels"
import { type Positions, positionOf } from "./service-map"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

// The node, edge, minimap and particle layers. Each depends on the graph, layout, measurements
// and selection only, never on the camera, so the view memoizes them across pan and zoom.

export type Measured = Readonly<Record<string, MeasuredNode>>
type ColorMode = "service" | "health" | "platform"

export const nodeData = (
	graph: EffectiveGraph,
	node: FlowNode,
	selectedId: Option.Option<string>,
	colorMode: ColorMode,
) => ({
	...node.data,
	selected: Option.contains(selectedId, node.id),
	colorMode,
	dimmed: graph.declutter.dimmedNodeIds.has(node.id),
})

/** The node's handle of `type`: a plain scan, since this runs per edge on every render. */
const handleOf = (
	measured: MeasuredNode | undefined,
	type: HandleBounds["type"],
): HandleBounds | undefined => {
	if (measured === undefined) return undefined
	for (const handle of measured.handles) if (handle.type === type) return handle
	return undefined
}

/** Each drawable edge with its endpoints, in render order. */
export const drawableEdges = (graph: EffectiveGraph, positions: Positions, measured: Measured) =>
	Arr.flatMap(graph.edges, (edge, index) => {
		const sourceMeasured = measured[edge.source]
		const targetMeasured = measured[edge.target]
		const sourceHandle = handleOf(sourceMeasured, "source")
		const targetHandle = handleOf(targetMeasured, "target")
		if (
			sourceMeasured === undefined ||
			targetMeasured === undefined ||
			sourceHandle === undefined ||
			targetHandle === undefined
		)
			return []
		const at = (id: string, m: MeasuredNode) => ({
			id,
			position: positions[id] ?? { x: 0, y: 0 },
			measured: m,
		})
		const data =
			edge.data && graph.declutter.dimmedEdgeIds.has(edge.id)
				? { ...edge.data, dimmed: true }
				: edge.data
		return [
			{
				edge: { ...edge, data },
				index,
				source: handlePoint(at(edge.source, sourceMeasured), sourceHandle),
				target: handlePoint(at(edge.target, targetMeasured), targetHandle),
			},
		]
	})

/** The edges the particle canvas animates (relation edges carry no traffic), serialized. */
export const particleTracks = (graph: EffectiveGraph, positions: Positions, measured: Measured): string =>
	encodeJson(
		Arr.flatMap(drawableEdges(graph, positions, measured), ({ edge, source, target }) => {
			if (edge.data?.relation !== undefined) return []
			const geometry = edgeGeometry(edge, source, target)
			return [
				{
					id: edge.id,
					path: geometry.path,
					sourceColor: geometry.sourceColor,
					callsPerSecond: geometry.callsPerSecond,
					strokeWidth: geometry.strokeWidth,
				},
			]
		}),
	)

export const miniMapNodes = (
	graph: EffectiveGraph,
	positions: Positions,
	measured: Measured,
	selectedId: Option.Option<string>,
	colorMode: ColorMode,
): ReadonlyArray<MiniMapNode> =>
	Arr.flatMap(graph.nodes, (node) => {
		const size = measured[node.id]
		if (size === undefined) return []
		const { x, y } = positionOf(positions, node)
		const fill = getServiceMapNodeColor(nodeData(graph, node, selectedId, colorMode), colorMode)
		return [{ x, y, width: size.width, height: size.height, fill }]
	})
