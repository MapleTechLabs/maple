import type { Html } from "effect/ui/html"
import { formatRate } from "@maple/ui/lib/format"
import { Array as Arr, type Option } from "effect"
import type { EffectiveGraph } from "../../service-map/map/graph"
import { drawableEdges, miniMapNodes, nodeData, particleTracks } from "../../service-map/map/layers"
import { Message, type Positions, positionOf } from "../../service-map/map/service-map"
import type { ColorMode } from "../../service-map/map/state"
import { DRAG_LAYOUT_ATTRIBUTE } from "../../service-map/xyflow/attach"
import type { MeasuredNode } from "../../service-map/xyflow/geometry"
import { EdgesLayer, FlowEdge, FlowNode, NodesLayer } from "../flow/FlowCanvas"
import { ServiceMapEdge, ServiceMapEdgeLabel, wiringStatus } from "./MapEdge"
import { NamespaceBoxes } from "./MapNamespaceGroup"
import { type ServiceCardAction, ServiceMapNode } from "./MapNodes"
import { MiniMapRects } from "./MapPanels"
import { ParticleCanvas } from "./MapParticles"

// The node, edge, minimap and particle layers (Effect UI), as `service-map/map/layers`, which keeps
// what they draw. Effect UI renders per component, so there is no memo slot here.

type Measured = Readonly<Record<string, MeasuredNode>>

export const MapNodesLayer = <M>(
	h: Html.H<M>,
	graph: EffectiveGraph,
	positions: Positions,
	measured: Measured,
	selectedId: Option.Option<string>,
	colorMode: ColorMode,
	toMessage: (message: Message) => M,
	draggingId: string | null,
	serviceAction?: ServiceCardAction<M>,
) => {
	// A service and a database may share the scale but use different units.
	const busiest = Arr.reduce(graph.nodes, graph.nodes[0], (current, node) =>
		!current || node.data.throughput > current.data.throughput ? node : current,
	)
	const layer = NodesLayer(h).attr(DRAG_LAYOUT_ATTRIBUTE, graph.signature)
	return layer.children(
		...NamespaceBoxes(h, graph, positions, measured, (namespace) =>
			toMessage(Message.ClickedCollapseNamespace({ namespace })),
		),
		...Arr.map(graph.nodes, (node) =>
			FlowNode(h, {
				id: node.id,
				type: "serviceNode",
				className: node.id === draggingId ? "nopan draggable dragging" : "nopan draggable",
				position: positionOf(positions, node),
				measured: measured[node.id] !== undefined,
				onClick: toMessage(Message.ClickedNode({ nodeId: node.id })),
			}).children(
				ServiceMapNode(
					h,
					node.id,
					nodeData(graph, node, selectedId, colorMode),
					busiest?.data,
					serviceAction,
				),
			),
		),
	)
}

export const MapEdgesLayer = <M>(
	h: Html.H<M>,
	graph: EffectiveGraph,
	positions: Positions,
	measured: Measured,
	colorMode: ColorMode,
) => {
	const links = drawableEdges(graph, positions, measured, colorMode)
	return EdgesLayer(h).children(
		Arr.map(links, (link) => {
			// A rate can be visually hidden to avoid overlaps. Keep it on the focusable edge.
			const data = link.edge.data
			const wiring = data?.wiring
			const pair = `Edge from ${link.sourceLabel} to ${link.targetLabel}`
			const status = wiring
				? `, ${wiringStatus[wiring.status]}${wiring.declaration ? ` · Declared binding ${wiring.declaration.binding}` : ""}`
				: ""
			const ariaLabel =
				data === undefined || data.relation !== undefined
					? undefined
					: wiring?.status === "declaredOnly"
						? `${pair}${status}`
						: `${pair}, ${data.hasSampling ? "estimated " : ""}${formatRate(link.rate)} calls per second${status}`
			return FlowEdge(
				h,
				{
					id: link.edge.id,
					type: "serviceEdge",
					source: link.sourceLabel,
					target: link.targetLabel,
					ariaLabel,
				},
				ServiceMapEdge(h, link),
			)
		}),
		// Paint every label above the entire set of curves, including crossing links.
		Arr.flatMap(links, (link) => (link.label ? [ServiceMapEdgeLabel(h, link, link.label)] : [])),
	)
}

/** The minimap's rects for the measured nodes in their colours. */
export const MapMiniMapRects = <M>(
	h: Html.H<M>,
	graph: EffectiveGraph,
	positions: Positions,
	measured: Measured,
	selectedId: Option.Option<string>,
	colorMode: ColorMode,
) => MiniMapRects(h, miniMapNodes(graph, positions, measured, selectedId, colorMode))

/** The particle canvas over the drawable edges. */
export const MapParticleLayer = <M>(
	h: Html.H<M>,
	graph: EffectiveGraph,
	positions: Positions,
	measured: Measured,
	colorMode: ColorMode,
) => ParticleCanvas(h, particleTracks(graph, positions, measured, colorMode))
