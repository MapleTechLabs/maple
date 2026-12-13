// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Flow view: each turn a lane of its steps, joined left to right, on the React Flow canvas. */
import type { Html } from "effect/ui/html"
import { formatDuration } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import {
	EdgesLayer,
	FlowCanvas,
	FlowEdge,
	FlowHandle,
	FlowNode,
	NodesLayer,
} from "@maple/views/kit/flow/FlowCanvas"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { Message as CanvasMessage } from "@maple/views/service-map/xyflow/canvas"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { getSmoothStepPath, Position } from "@xyflow/system"
import { Number as Num, Array as Arr } from "effect"
import { shortTarget } from "../model/kit/span-filters"
import type { SessionData } from "./data"
import {
	CANVAS_PADDING,
	type FlowLane,
	type FlowNode as LaidNode,
	layoutLanes,
	MAX_ZOOM,
	MIN_ZOOM,
	NODE_HEIGHT,
	NODE_WIDTH,
	translateExtentOf,
} from "./flow-layout"
import { SpansFilteredEmpty } from "./Kit"
import { SessionMessage as Msg, type SessionModel } from "./messages"
import { CATEGORY_ICON, CATEGORY_TEXT } from "./span-visuals"

type H = Html.H<Msg>

const HANDLE = "!size-0 !min-h-0 !min-w-0 !border-0 !bg-transparent"
const EDGE_STYLE = styleText({
	stroke: "var(--muted-foreground)",
	"stroke-width": "2",
	"stroke-linecap": "round",
	"stroke-dasharray": "0.5, 5",
})

const toCanvas = (message: CanvasMessage) => Msg.GotFlowCanvasMessage({ message })

/** The lanes the Flow draws for the model's filters. */
export const flowLanesOf = (model: SessionModel, data: SessionData) =>
	layoutLanes(data.turns, {
		mergeRepeats: model.options.mergeRepeats,
		query: model.query,
		agentSpansOnly: model.options.agentSpansOnly,
	})

const StepNode = (h: H, node: LaidNode, isSelected: boolean) => [
	FlowHandle(h, node.key, "target", "left", HANDLE),
	FlowHandle(h, node.key, "source", "right", HANDLE),
	Pressable(h, {
		className: cn(
			"flex size-full flex-col justify-center gap-1 rounded-md border bg-card px-2.5 py-2 text-left hover:border-border-strong active:border-border-strong",
			"focus-visible:ring-ring",
			node.isErrored ? "border-severity-error-a4" : "border-border",
			isSelected && "border-primary bg-primary-a1",
		),
	})
		.attrs({
			"aria-current": isSelected ? "true" : undefined,
			"aria-haspopup": "dialog",
			"data-span-id": node.span.spanId,
		})
		.on("click", Msg.ClickedSpan({ spanId: isSelected ? undefined : node.span.spanId }))
		.children(
			HStack(h, { gap: "1.5", as: "span" }).children(
				Icon(h, node.isErrored ? "CircleXmarkIcon" : CATEGORY_ICON[node.category], {
					size: 12,
					className: cn(
						"shrink-0",
						node.isErrored ? "text-severity-error" : CATEGORY_TEXT[node.category],
					),
				}),
				Typography(h, { size: "xs", truncate: true, className: "min-w-0" })
					.attr("title", node.title)
					.children(shortTarget(node.title)),
				node.count > 1 &&
					Typography(h, {
						size: "2xs",
						tone: "muted",
						numeric: true,
						className: "shrink-0",
					}).children("×", String(node.count)),
			),
			h.span
				.class(
					cn(
						typographyClass({ size: "2xs", truncate: true }),
						node.isErrored ? "text-severity-error" : "text-muted-foreground",
					),
				)
				.children(node.subtitle),
		),
]

const LaneLabel = (h: H, lane: FlowLane) => {
	const top = lane.nodes[0]?.y ?? CANVAS_PADDING
	return FlowNode(h, {
		id: `lane:${lane.turn.id}`,
		type: "laneLabel",
		position: { x: CANVAS_PADDING, y: Num.sum(top, 4) },
		measured: true,
		focusable: false,
		style: { "pointer-events": "none" },
	}).children(
		h.div
			.class("pointer-events-none w-28 text-xs")
			.children(
				Eyebrow(h, { as: "p", tone: "primary" }, ["Turn ", String(lane.turn.index)]),
				h.p
					.class(
						cn(
							"tabular-nums",
							lane.turn.failed ? "text-severity-error" : "text-muted-foreground",
						),
					)
					.children(formatDuration(lane.turn.durationMs)),
				lane.turn.failed && Typography(h, { size: "xs", tone: "error", as: "p" }).children("failed"),
			),
	)
}

const Nodes = (h: H, lanes: ReadonlyArray<FlowLane>, openSpanId: string | undefined) =>
	NodesLayer(h).children(
		Arr.flatMap(lanes, (lane) => [
			LaneLabel(h, lane),
			...Arr.map(lane.nodes, (node) =>
				FlowNode(h, {
					id: node.key,
					type: "step",
					position: { x: node.x, y: node.y },
					measured: true,
					focusable: false,
					style: { width: `${NODE_WIDTH}px`, height: `${NODE_HEIGHT}px` },
				}).children(StepNode(h, node, openSpanId === node.span.spanId)),
			),
		]),
	)

const Edges = (h: H, lanes: ReadonlyArray<FlowLane>, isRelaid: boolean) =>
	EdgesLayer(h).children(
		Arr.flatMap(lanes, (lane) =>
			Arr.map(lane.edges, ([from, to]) => {
				const [path] = getSmoothStepPath({
					sourceX: Num.sum(Num.sum(from.x, NODE_WIDTH), isRelaid ? 1 : 0),
					sourceY: Num.sum(Num.sum(from.y, Num.divideUnsafe(NODE_HEIGHT, 2)), isRelaid ? 0.5 : 0),
					sourcePosition: Position.Right,
					targetX: to.x,
					targetY: Num.sum(Num.sum(to.y, Num.divideUnsafe(NODE_HEIGHT, 2)), isRelaid ? 0.5 : 0),
					targetPosition: Position.Left,
					borderRadius: 0,
				})
				return FlowEdge(
					h,
					{
						id: `${from.key}->${to.key}`,
						type: "step",
						source: from.key,
						target: to.key,
						focusable: false,
					},
					[
						h.path.attrs({
							class: "react-flow__edge-path",
							d: path,
							fill: "none",
							style: EDGE_STYLE,
						}),
						h.path.attrs({
							class: "react-flow__edge-interaction",
							d: path,
							fill: "none",
							"stroke-opacity": "0",
							"stroke-width": "20",
						}),
					],
				)
			}),
		),
	)

const LEGEND = ["agent", "inference", "tool"] as const

/** In, out, and back to the top of the session at 1:1. */
const Controls = (h: H, model: SessionModel) => {
	const { zoom } = model.flowCanvas.viewport
	return HStack(h, {
		gap: "1",
		align: "center",
		className: "pointer-events-auto rounded-md bg-surface-float p-0.5 backdrop-blur-sm",
	}).children(
		IconButton(h, { label: "Zoom in", isDisabled: zoom >= MAX_ZOOM }, [Icon(h, "PlusIcon")]).on(
			"click",
			toCanvas(CanvasMessage.ClickedZoomIn()),
		),
		IconButton(h, { label: "Zoom out", isDisabled: zoom <= MIN_ZOOM }, [Icon(h, "MinusIcon")]).on(
			"click",
			toCanvas(CanvasMessage.ClickedZoomOut()),
		),
		IconButton(h, { label: "Reset view" }, [Icon(h, "MaximizeIcon")]).on(
			"click",
			Msg.ClickedResetFlowView(),
		),
	)
}

const Floor = (h: H, model: SessionModel) =>
	VStack(h, { className: "sticky bottom-0 z-10 mt-auto" }).children(
		HStack(h, {
			gap: "4",
			align: "end",
			justify: "between",
			className: "pointer-events-none p-3",
		}).children(
			HStack(h, {
				align: "stretch",
				wrap: true,
				className:
					"pointer-events-auto gap-x-4 gap-y-1 rounded-md bg-surface-float px-2 py-1 text-muted-foreground text-xs backdrop-blur-sm",
			}).children(
				...Arr.map(LEGEND, (category) =>
					HStack(h, { gap: "1.5", as: "span" })
						.key(category)
						.children(
							Icon(h, CATEGORY_ICON[category], {
								size: 12,
								className: cn("shrink-0", CATEGORY_TEXT[category]),
							}),
							category,
						),
				),
				HStack(h, { gap: "1.5", as: "span" }).children(
					Icon(h, "CircleXmarkIcon", { size: 12, className: "shrink-0 text-severity-error" }),
					"error",
				),
			),
			Controls(h, model),
		),
	)

export const Flow = (
	h: H,
	options: Readonly<{ model: SessionModel; data: SessionData; openSpanId: string | undefined }>,
) => {
	const { model } = options
	const lanes = flowLanesOf(model, options.data)
	const extent = translateExtentOf(lanes)
	return VStack(h, { className: "relative grow" }).children(
		lanes.length === 0
			? [SpansFilteredEmpty(h)]
			: [
					h.div.class("relative min-h-48 grow").children(
						FlowCanvas(h, {
							model: model.flowCanvas,
							toMessage: toCanvas,
							edges: [Edges(h, lanes, model.isFlowRelaid)],
							nodes: [Nodes(h, lanes, options.openSpanId)],
							panels: [],
							ariaLabel: "Session flow graph",
							gestures: {
								panOnScroll: true,
								zoomOnScroll: false,
								zoomOnDoubleClick: false,
								preventScrolling: true,
								translateExtent: [
									[extent[0][0], extent[0][1]],
									[extent[1][0], extent[1][1]],
								],
							},
						}),
					),
					Floor(h, model),
				],
	)
}
