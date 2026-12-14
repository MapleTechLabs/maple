// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { getServiceColor } from "@maple/ui/lib/colors"
import { Number as Num, Array as Arr, Option, Schema } from "effect"
import { findSpanById } from "../../service-map/trace-flow/flow-graph"
import {
	buildFlowGraph,
	type FlowGraph,
	FIT_ALL,
	FLOW_FIT,
	init as initFlow,
	isNodeSelected,
	MAX_FLOW_NODES,
	Message as FlowMessage,
	Model as FlowModel,
	update as updateFlow,
} from "../../service-map/trace-flow/trace-flow"
import {
	handlePoint,
	type HandleBounds,
	type MeasuredNode,
	type PlacedNode,
	type Viewport,
} from "../../service-map/xyflow/geometry"
import { Message as CanvasMessage } from "../../service-map/xyflow/canvas"
import { isRectVisible } from "../../service-map/xyflow/viewport"
import { SpanNodeData, toSpanNodes } from "../../traces/trace-data"
import { Button } from "../Button"
import { FlowIcon } from "../FlowIcon"
import { HStack, VStack } from "../Stack"
import { Typography } from "../Typography"
import {
	DotBackground,
	EdgesLayer,
	FlowCanvas,
	FlowControls,
	FlowEdge,
	FlowMiniMap,
	FlowNode,
	NodesLayer,
} from "./FlowCanvas"
import { FlowLegend, FlowSpanNode, TraceFlowEdge } from "./TraceFlowParts"

// The trace page's Flow tab (Effect UI), as `../../service-map/trace-flow`: the span graph on the
// React Flow canvas with its controls, minimap and legend. The page owns the selection: a node
// click asks for it (`SelectedSpan`); the canvas camera, fit and edge hover live here.

export const TraceFlowProps = Schema.Struct({
	rootSpans: Schema.Array(SpanNodeData),
	totalDurationMs: Schema.Number,
	/** The services the legend lists, in the order they first appear. */
	services: Schema.Array(Schema.String),
	selectedSpanId: Schema.NullOr(Schema.String),
	/** The first fit frames every node however small (`FIT_ALL`), not the legible default zoom. */
	isFitAll: Schema.optional(Schema.Boolean),
})
export type TraceFlowProps = typeof TraceFlowProps.Type

/** The shared flow Model; its `selectedSpanId` stays unset, the props hold the selection. */
export const TraceFlowModel = FlowModel
export type TraceFlowModel = typeof TraceFlowModel.Type

export const TraceFlowMessage = UiSchema.TaggedEnum({
	GotCanvasMessage: { message: CanvasMessage },
	ClickedSpanNode: { nodeId: Schema.String },
	HoveredEdge: { edgeId: Schema.String },
	LeftEdge: { edgeId: Schema.String },
	ClickedFitView: {},
})
export type TraceFlowMessage = typeof TraceFlowMessage.Type

export const TraceFlowEvents = UiSchema.TaggedEnum({
	/** A node was clicked: the page selects its span. */
	SelectedSpan: { spanId: Schema.String },
})
export type TraceFlowEvents = typeof TraceFlowEvents.Type

const graphs = new WeakMap<ReadonlyArray<SpanNodeData>, FlowGraph>()

/** The laid-out graph, built once per trace (the props' `rootSpans` array). */
export const flowGraphOf = (props: TraceFlowProps): FlowGraph => {
	const cached = graphs.get(props.rootSpans)
	if (cached !== undefined) return cached
	const graph = buildFlowGraph({
		rootSpans: toSpanNodes(props.rootSpans),
		totalDurationMs: props.totalDurationMs,
		services: props.services,
	})
	graphs.set(props.rootSpans, graph)
	return graph
}

/** The shared flow's message for one of ours: the same fold runs the camera, fit and hover. */
const flowMessage = (message: TraceFlowMessage): FlowMessage =>
	TraceFlowMessage.match(message, {
		GotCanvasMessage: ({ message: inner }) => FlowMessage.GotCanvasMessage({ message: inner }),
		ClickedSpanNode: ({ nodeId }) => FlowMessage.ClickedSpanNode({ nodeId }),
		HoveredEdge: ({ edgeId }) => FlowMessage.HoveredEdge({ edgeId }),
		LeftEdge: ({ edgeId }) => FlowMessage.LeftEdge({ edgeId }),
		ClickedFitView: () => FlowMessage.ClickedFitView(),
	})

const TraceFlowDef = Html.component({
	name: "TraceFlow",
	props: TraceFlowProps,
	model: TraceFlowModel,
	message: TraceFlowMessage,
	events: TraceFlowEvents,
})

type H = Html.H<TraceFlowMessage>
type Pane = TraceFlowModel["canvas"]["pane"]

/** The node's handle of `type`. */
const handleOf = (measured: MeasuredNode | undefined, type: HandleBounds["type"]): HandleBounds | undefined =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(measured), (measured) =>
			Arr.findFirst(measured.handles, (handle) => handle.type === type).pipe(Option.getOrUndefined),
		),
	)

const visible = (node: PlacedNode, viewport: Viewport, pane: Pane): boolean =>
	node.measured === undefined ||
	isRectVisible(
		{ ...node.position, width: node.measured.width, height: node.measured.height },
		viewport,
		pane,
	)

const edgeVisible = (source: PlacedNode, target: PlacedNode, viewport: Viewport, pane: Pane): boolean => {
	if (source.measured === undefined || target.measured === undefined) return false
	const x = Num.ReducerMin.combine(source.position.x, target.position.x)
	const y = Num.ReducerMin.combine(source.position.y, target.position.y)
	const x2 = Num.ReducerMax.combine(
		Num.sum(source.position.x, source.measured.width),
		Num.sum(target.position.x, target.measured.width),
	)
	const y2 = Num.ReducerMax.combine(
		Num.sum(source.position.y, source.measured.height),
		Num.sum(target.position.y, target.measured.height),
	)
	return isRectVisible(
		{ x, y, width: x2 === x ? 1 : Num.subtract(x2, x), height: y2 === y ? 1 : Num.subtract(y2, y) },
		viewport,
		pane,
	)
}

const placedById = (graph: FlowGraph, model: TraceFlowModel): ReadonlyMap<string, PlacedNode> =>
	new Map(Arr.map(graph.nodes, (node) => [node.id, { ...node, measured: model.canvas.measured[node.id] }]))

/** `onlyRenderVisibleElements`: nodes overlapping the pane, plus any still unmeasured. */
const Nodes = (h: H, graph: FlowGraph, model: TraceFlowModel, selected: Option.Option<string>) => {
	const placed = placedById(graph, model)
	return NodesLayer(h).children(
		Arr.flatMap(graph.nodes, (node) => {
			const at = placed.get(node.id)
			if (at === undefined || !visible(at, model.canvas.viewport, model.canvas.pane)) return []
			return [
				FlowNode(h, {
					id: node.id,
					type: "span",
					position: node.position,
					measured: at.measured !== undefined,
					onClick: TraceFlowMessage.ClickedSpanNode({ nodeId: node.id }),
				}).children(FlowSpanNode(h, node.id, node.data, isNodeSelected(node, selected))),
			]
		}),
	)
}

const Edges = (h: H, graph: FlowGraph, model: TraceFlowModel) => {
	const placed = placedById(graph, model)
	return EdgesLayer(h).children(
		Arr.flatMap(graph.edges, (edge) => {
			const source = placed.get(edge.source)
			const target = placed.get(edge.target)
			if (source === undefined || target === undefined) return []
			if (!edgeVisible(source, target, model.canvas.viewport, model.canvas.pane)) return []
			const sourceHandle = handleOf(source.measured, "source")
			const targetHandle = handleOf(target.measured, "target")
			if (sourceHandle === undefined || targetHandle === undefined) return []
			return [
				FlowEdge(
					h,
					{
						id: edge.id,
						type: "flowEdge",
						source: edge.source,
						target: edge.target,
						className: "animated",
					},
					TraceFlowEdge(
						h,
						handlePoint(source, sourceHandle),
						handlePoint(target, targetHandle),
						edge.data,
						Option.contains(model.hoveredEdgeId, edge.id),
						{
							onEnter: TraceFlowMessage.HoveredEdge({ edgeId: edge.id }),
							onLeave: TraceFlowMessage.LeftEdge({ edgeId: edge.id }),
						},
					),
				),
			]
		}),
	)
}

const minimapColor = (graph: FlowGraph) => {
	const byId = new Map(Arr.map(graph.nodes, (node) => [node.id, node.data.span]))
	return (id: string): string => {
		const span = byId.get(id)
		if (span === undefined) return ""
		return span.statusCode === "Error" ? "var(--severity-error)" : getServiceColor(span.serviceName)
	}
}

const Header = (h: H) =>
	HStack(h, {
		align: "center",
		justify: "between",
		className: "border-b bg-surface-sunken px-3 py-2 shrink-0",
	}).children(
		Typography(h, { size: "xs", tone: "muted", weight: "medium" }).children("Flow view"),
		Button(h, { variant: "ghost", size: "xs" }, [FlowIcon(h, "EyeIcon"), "Fit view"]).on(
			"click",
			TraceFlowMessage.ClickedFitView(),
		),
	)

const toCanvas = (message: CanvasMessage) => TraceFlowMessage.GotCanvasMessage({ message })

/** The flow: `TraceFlow(h, { props, onEmit: { SelectedSpan } })`. */
export const TraceFlow = TraceFlowDef.make({
	init: ($) => initFlow($.props.isFitAll === true ? FIT_ALL : FLOW_FIT),
	update: ($, message) => {
		if (message._tag === "ClickedSpanNode") {
			const span = findSpanById([...flowGraphOf($.props).input.rootSpans], message.nodeId)
			return span === undefined
				? $.model
				: $.emit(TraceFlowEvents.SelectedSpan({ spanId: span.spanId }))
		}
		return updateFlow(flowGraphOf($.props))($.model, flowMessage(message))
	},
	view: (h, model) => TraceFlowView(h, model, h.props),
})

/** The flow drawn at a given Model (a measured, panned or hovered canvas): tests and lab stills. */
export const traceFlowProbe = (model: TraceFlowModel) =>
	TraceFlowDef.make({
		init: () => model,
		update: ($) => $.model,
		view: (h, current) => TraceFlowView(h, current, h.props),
	})

/** The flow for a Model and its props: the component's view. */
const TraceFlowView = (h: H, model: TraceFlowModel, props: TraceFlowProps) => {
	const graph = flowGraphOf(props)
	if (graph.nodeCount > MAX_FLOW_NODES)
		return h.div
			.class("border p-8 text-center")
			.children(
				Typography(h, { tone: "muted", as: "p" }).children("Trace too large for the flow view"),
				Typography(h, { size: "xs", tone: "muted", as: "p", className: "mt-1" }).children(
					`${graph.nodeCount.toLocaleString("en-US")} nodes, the limit is ${MAX_FLOW_NODES.toLocaleString("en-US")}. Use the timeline instead.`,
				),
			)
	const selected = Option.fromNullishOr(props.selectedSpanId)
	const placed = Arr.map(graph.nodes, (node) => ({ ...node, measured: model.canvas.measured[node.id] }))
	return VStack(h, { className: "h-full overflow-hidden" }).children(
		Header(h),
		h.div.class("flex-1 min-h-0").children(
			FlowCanvas(h, {
				model: model.canvas,
				toMessage: toCanvas,
				edges: [Edges(h, graph, model)],
				nodes: [Nodes(h, graph, model, selected)],
				panels: [
					FlowControls(h, model.canvas, toCanvas),
					FlowMiniMap(h, model.canvas, placed, {
						className: "!bg-surface-sunken !border-border",
						maskColor: "var(--trace-flow-mask)",
						nodeColor: minimapColor(graph),
					}),
					DotBackground(h, model.canvas, 16, 1),
				],
			}),
		),
		FlowLegend(h, graph.input.services, graph.categories),
	)
}
