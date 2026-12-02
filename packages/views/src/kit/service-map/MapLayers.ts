// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Array as Arr, type Option } from "effect"
import type { EffectiveGraph } from "../../service-map/map/graph"
import { drawableEdges, miniMapNodes, nodeData, particleTracks } from "../../service-map/map/layers"
import { Message, type Positions, positionOf } from "../../service-map/map/service-map"
import type { ColorMode } from "../../service-map/map/state"
import type { MeasuredNode } from "../../service-map/xyflow/geometry"
import { EdgesLayer, FlowEdge, FlowNode, NodesLayer } from "../flow/FlowCanvas"
import { ServiceMapEdge } from "./MapEdge"
import { NamespaceBoxes } from "./MapNamespaceGroup"
import { ServiceMapNode } from "./MapNodes"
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
) =>
	NodesLayer(h).children(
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
			}).children(ServiceMapNode(h, node.id, nodeData(graph, node, selectedId, colorMode))),
		),
	)

export const MapEdgesLayer = <M>(
	h: Html.H<M>,
	graph: EffectiveGraph,
	positions: Positions,
	measured: Measured,
) =>
	EdgesLayer(h).children(
		Arr.map(drawableEdges(graph, positions, measured), ({ edge, index, source, target }) =>
			FlowEdge(
				h,
				{ id: edge.id, type: "serviceEdge", source: edge.source, target: edge.target },
				ServiceMapEdge(h, edge, source, target, index),
			),
		),
	)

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
) => ParticleCanvas(h, particleTracks(graph, positions, measured))
