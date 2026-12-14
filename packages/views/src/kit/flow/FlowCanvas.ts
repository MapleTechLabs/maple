// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import "../../service-map/xyflow/react-flow.css"
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { nonZeroOr } from "@maple/ui/lib/number"
import { getBezierPath, Position } from "@xyflow/system"
import { Number as Num, Array as Arr, Effect, Option, Queue, Stream } from "effect"
import {
	ANIMATION_ATTRIBUTE,
	attachFlowCanvas,
	animationAttribute,
	DEFAULT_GESTURES,
	type FlowCanvasReport,
	type FlowGestures,
	FlowLimits,
	LIMITS_ATTRIBUTE,
	limitsAttribute,
	MEASURE_EPOCH_ATTRIBUTE,
	VIEWPORT_ATTRIBUTE,
	viewportAttribute,
} from "../../service-map/xyflow/attach"
import {
	type ConnectionLine,
	Message as CanvasMessage,
	type Model as CanvasModel,
} from "../../service-map/xyflow/canvas"
import { FLOW_ID } from "../../service-map/xyflow/connect"
import type { PlacedNode, XY } from "../../service-map/xyflow/geometry"
import { measuredBounds, viewportTransform } from "../../service-map/xyflow/viewport"
import { Pressable } from "../Pressable"
import { styleText } from "../style-text"

// React Flow's DOM (Effect UI), as `../../service-map/xyflow/view` and `panels` draw it: the
// canvas, its nodes, handles and edges, the stock controls, minimap and dot background. The
// canvas state stays the Foldkit Submodel's (`xyflow/canvas`), folded by the host component.

const FILL = { position: "absolute", width: "100%", height: "100%", top: "0px", left: "0px" } as const

const NODE_DESCRIPTION =
	"Press enter or space to select a node. You can then use the arrow keys to move the node around. Press delete to remove it and escape to cancel."
const EDGE_DESCRIPTION =
	"Press enter or space to select an edge. You can then press delete to remove it or escape to cancel."

/**
 * On `.react-flow__renderer`: d3-zoom gestures, the pane size and node measurement, reported as
 * canvas Messages. Limit changes reach it through the renderer's `data-flow-limits`.
 */
const canvasReports = (renderer: HTMLElement, limits: FlowLimits, connect: boolean) =>
	Stream.callback<FlowCanvasReport>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() =>
				attachFlowCanvas(renderer, limits, (message) => Queue.offerUnsafe(queue, message), {
					connect,
				}),
			),
			(release) => Effect.sync(release),
		).pipe(Effect.flatMap(() => Effect.never)),
	)

export const AttachFlowCanvas = Mount.makeStream(
	"AttachFlowCanvas",
	{ args: FlowLimits },
	(renderer: HTMLElement, limits) => canvasReports(renderer, limits, false),
)

/** The same for an editable graph: a drag from a connectable output handle reports a connection. */
export const AttachConnectableFlowCanvas = Mount.makeStream(
	"AttachConnectableFlowCanvas",
	{ args: FlowLimits },
	(renderer: HTMLElement, limits) => canvasReports(renderer, limits, true),
)

export type FlowNodeOptions<M> = Readonly<{
	id: string
	type: string
	position: XY
	measured: boolean
	className?: string | undefined
	zIndex?: number | undefined
	style?: Readonly<Record<string, string>> | undefined
	/** `false` drops `tabindex` and the `group` role. */
	focusable?: boolean | undefined
	onClick?: M | undefined
}>

/**
 * `NodeWrapper`: positioned, hidden until measured, focusable `group`. Effect UI hands a click to the
 * innermost handler only, so a card's click never also reaches the pane's.
 */
export const FlowNode = <M>(h: Html.H<M>, node: FlowNodeOptions<M>) => {
	const focusable = node.focusable !== false
	const element = h.div.key(node.id).attrs({
		class: `react-flow__node react-flow__node-${node.type}${node.className ? ` ${node.className}` : ""}`,
		style: styleText({
			"z-index": String(node.zIndex ?? 0),
			transform: `translate(${node.position.x}px,${node.position.y}px)`,
			"pointer-events": "all",
			visibility: node.measured ? "visible" : "hidden",
			...node.style,
		}),
		"data-id": node.id,
		"data-testid": `rf__node-${node.id}`,
		tabindex: focusable ? "0" : undefined,
		role: focusable ? "group" : undefined,
		"aria-roledescription": "node",
		"aria-describedby": "react-flow__node-desc-1",
	})
	return node.onClick === undefined ? element : element.on("click", node.onClick)
}

export type FlowHandleOptions = Readonly<{
	/** `<Handle id>`: one of several handles on the node (an output port). */
	handleId?: string | undefined
	/** `isConnectable`: a source handle starts a connection on drag, a target handle accepts one. */
	isConnectable?: boolean | undefined
	/** Placement along the side, e.g. `{ left: "25%" }` for one of several bottom handles. */
	style?: Readonly<Record<string, string>> | undefined
	ariaLabel?: string | undefined
}>

/**
 * An input accepts a connection dropped on it but starts none, so it takes no pointer events
 * (`connectionindicator` turns them on): a press there selects the card.
 */
const connectableClasses = (type: "source" | "target", isConnectable: boolean): string =>
	!isConnectable ? "" : type === "source" ? " connectable connectionindicator" : " connectable"

/** `<Handle>`; `className` is the node's own handle classes. Not connectable unless asked. */
export const FlowHandle = <M>(
	h: Html.H<M>,
	nodeId: string,
	type: "source" | "target",
	side: "top" | "right" | "bottom" | "left",
	className: string,
	options: FlowHandleOptions = {},
) =>
	h.div.attrs({
		class: `react-flow__handle react-flow__handle-${side} nodrag nopan ${className} ${type} connectablestart connectableend${connectableClasses(type, options.isConnectable === true)}`,
		"data-handlepos": side,
		"data-id": `${FLOW_ID}-${nodeId}-${options.handleId ?? "null"}-${type}`,
		"data-nodeid": nodeId,
		"data-handleid": options.handleId,
		style: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(options.style), styleText)),
		"aria-label": options.ariaLabel,
	})

/** `<ConnectionLine>`: the curve a handle drag draws from its handle to the pointer. */
const FlowConnectionLine = <M>(h: Html.H<M>, connection: ConnectionLine) => {
	const [path] = getBezierPath({
		sourceX: connection.from.x,
		sourceY: connection.from.y,
		sourcePosition: Position.Bottom,
		targetX: connection.to.x,
		targetY: connection.to.y,
		targetPosition: Position.Top,
	})
	return h.svg.attrs({ class: "react-flow__connectionline react-flow__container" }).children(
		h.g.attrs({ class: "react-flow__connection" }).children(
			h.path.attrs({
				class: "react-flow__connection-path",
				d: path,
				"stroke-dasharray": "5 4",
				style: styleText({ stroke: "var(--primary)", "stroke-width": "1.5" }),
			}),
		),
	)
}

export type FlowEdgeOptions = Readonly<{
	id: string
	type: string
	source: string
	target: string
	ariaLabel?: string | undefined
	className?: string | undefined
	/** `false` drops `tabindex`; the edge is then an `img`. */
	focusable?: boolean | undefined
}>

/** `EdgeWrapper`: one `<svg>` per edge holding a focusable `group`; children go on the `<g>`. */
export const FlowEdge = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	edge: FlowEdgeOptions,
	children: C,
) => {
	const focusable = edge.focusable !== false
	return h.svg
		.key(edge.id)
		.attrs({ style: "z-index: 0" })
		.children(
			h.g
				.attrs({
					class: `react-flow__edge react-flow__edge-${edge.type} nopan${edge.className ? ` ${edge.className}` : ""} inactive`,
					"data-id": edge.id,
					"data-testid": `rf__edge-${edge.id}`,
					tabindex: focusable ? "0" : undefined,
					role: focusable ? "group" : "img",
					"aria-label": edge.ariaLabel ?? `Edge from ${edge.source} to ${edge.target}`,
					"aria-roledescription": "edge",
					"aria-describedby": focusable ? "react-flow__edge-desc-1" : undefined,
				})
				.children(children),
		)
}

export const EdgesLayer = <M>(h: Html.H<M>) => h.div.class("react-flow__edges")

export const NodesLayer = <M>(h: Html.H<M>) =>
	h.div.attrs({ class: "react-flow__nodes", style: styleText(FILL) })

export type FlowCanvasOptions<M, E, N, P, L = readonly []> = Readonly<{
	model: CanvasModel
	toMessage: (message: CanvasMessage) => M
	/** `react-flow__edges`, from {@link EdgesLayer}. */
	edges: E
	/** `react-flow__nodes`, from {@link NodesLayer}. */
	nodes: N
	/** After the renderer: controls, minimap, background. */
	panels: P
	/** Into `react-flow__edgelabel-renderer`: labels drawn over the edges. */
	edgeLabels?: L | undefined
	onPaneClick?: M | undefined
	ariaLabel?: string | undefined
	gestures?: FlowGestures | undefined
	/** Output handles start connections on drag (`ConnectedNodes`); off, the graph only reads. */
	isConnectable?: boolean | undefined
}>

/** `<ReactFlow>`: wrapper, zoom pane, pane, viewport and the a11y descriptions. */
export const FlowCanvas = <
	M,
	const E extends View.Children<M>,
	const N extends View.Children<M>,
	const P extends View.Children<M>,
	const L extends View.Children<M> = readonly [],
>(
	h: Html.H<M>,
	canvas: FlowCanvasOptions<M, E, N, P, L>,
) => {
	const limits = {
		minZoom: canvas.model.minZoom,
		maxZoom: canvas.model.maxZoom,
		gestures: canvas.gestures ?? DEFAULT_GESTURES,
	}
	const pane = h.div.attrs({ class: "react-flow__pane draggable", style: styleText(FILL) })
	return h.div
		.attrs({
			"aria-label": canvas.ariaLabel,
			class: "react-flow light",
			"data-testid": "rf__wrapper",
			role: "application",
			style: styleText({
				width: "100%",
				height: "100%",
				overflow: "hidden",
				position: "relative",
				"z-index": "0",
			}),
		})
		.children(
			h.div
				.attrs({
					class: "react-flow__renderer",
					style: styleText(FILL),
					[MEASURE_EPOCH_ATTRIBUTE]: String(canvas.model.measureEpoch),
					[LIMITS_ATTRIBUTE]: limitsAttribute(limits),
				})
				.onMount(
					(canvas.isConnectable === true
						? AttachConnectableFlowCanvas(limits)
						: AttachFlowCanvas(limits)
					).pipe(Mount.map(canvas.toMessage)),
				)
				.children(
					(canvas.onPaneClick === undefined ? pane : pane.on("click", canvas.onPaneClick)).children(
						h.div
							.attrs({
								class: "react-flow__viewport xyflow__viewport react-flow__container",
								style: `transform: ${viewportTransform(canvas.model.viewport)}`,
							})
							.children(
								canvas.edges,
								Option.getOrUndefined(
									Option.map(canvas.model.connection, (line) =>
										FlowConnectionLine(h, line),
									),
								),
								canvas.edgeLabels === undefined
									? h.div.class("react-flow__edgelabel-renderer")
									: h.div
											.class("react-flow__edgelabel-renderer")
											.children(canvas.edgeLabels),
								canvas.nodes,
								h.div.attrs({
									class: "react-flow__viewport-portal",
									[VIEWPORT_ATTRIBUTE]: viewportAttribute(canvas.model.viewport),
									[ANIMATION_ATTRIBUTE]: Option.getOrUndefined(
										Option.map(canvas.model.animation, animationAttribute),
									),
								}),
							),
					),
				),
			canvas.panels,
			h.div.attrs({ id: "react-flow__node-desc-1", style: "display: none" }).children(NODE_DESCRIPTION),
			h.div.attrs({ id: "react-flow__edge-desc-1", style: "display: none" }).children(EDGE_DESCRIPTION),
			h.div.attrs({
				id: "react-flow__aria-live-1",
				"aria-live": "assertive",
				"aria-atomic": "true",
				style: styleText({
					position: "absolute",
					width: "1px",
					height: "1px",
					margin: "-1px",
					border: "0px",
					padding: "0px",
					overflow: "hidden",
					clip: "rect(0px, 0px, 0px, 0px)",
					"clip-path": "inset(100%)",
				}),
			}),
		)
}

const SvgPath = <M>(h: Html.H<M>, viewBox: string, d: string) =>
	h.svg.attrs({ xmlns: "http://www.w3.org/2000/svg", viewBox }).children(h.path.attrs({ d }))

const PLUS = "M32 18.133H18.133V32h-4.266V18.133H0v-4.266h13.867V0h4.266v13.867H32z"
const MINUS = "M0 0h32v4.2H0z"
const FIT =
	"M3.692 4.63c0-.53.4-.938.939-.938h5.215V0H4.708C2.13 0 0 2.054 0 4.63v5.216h3.692V4.631zM27.354 0h-5.2v3.692h5.17c.53 0 .984.4.984.939v5.215H32V4.631A4.624 4.624 0 0027.354 0zm.954 24.83c0 .532-.4.94-.939.94h-5.215v3.768h5.215c2.577 0 4.631-2.13 4.631-4.707v-5.139h-3.692v5.139zm-23.677.94c-.531 0-.939-.4-.939-.94v-5.138H0v5.139c0 2.577 2.13 4.707 4.708 4.707h5.138V25.77H4.631z"

const ControlButton = <M>(h: Html.H<M>, kind: string, label: string, disabled: boolean, onClick: M) =>
	Pressable(h, {
		label,
		isDisabled: disabled,
		className: `react-flow__controls-button react-flow__controls-${kind}`,
	})
		.attrs({ title: label })
		.on("click", onClick)

/** `<Controls showInteractive={false} />`. */
export const FlowControls = <M>(h: Html.H<M>, model: CanvasModel, toMessage: (message: CanvasMessage) => M) =>
	h.div
		.attrs({
			class: "react-flow__panel react-flow__controls vertical bottom left",
			"data-testid": "rf__controls",
			"aria-label": "Control Panel",
		})
		.children(
			ControlButton(
				h,
				"zoomin",
				"Zoom In",
				model.viewport.zoom >= model.maxZoom,
				toMessage(CanvasMessage.ClickedZoomIn()),
			).children(SvgPath(h, "0 0 32 32", PLUS)),
			ControlButton(
				h,
				"zoomout",
				"Zoom Out",
				model.viewport.zoom <= model.minZoom,
				toMessage(CanvasMessage.ClickedZoomOut()),
			).children(SvgPath(h, "0 0 32 5", MINUS)),
			ControlButton(
				h,
				"fitview",
				"Fit View",
				false,
				toMessage(CanvasMessage.ClickedFitView()),
			).children(SvgPath(h, "0 0 32 30", FIT)),
		)

/** Read once: React Flow picks the minimap's shape rendering from the browser. */
const MINIMAP_NODE_RENDERING =
	typeof window !== "undefined" && "chrome" in window ? "crispEdges" : "geometricPrecision"

const MINIMAP_WIDTH = 200
const MINIMAP_HEIGHT = 150
const OFFSET_SCALE = 5

export type FlowMiniMapOptions = Readonly<{
	className: string
	maskColor: string
	nodeColor: (id: string) => string
}>

/**
 * `<MiniMap>` (not pannable, not zoomable) with a per-node colour and the stock mask. Its `<title>`
 * is a generic element (`h.el`): Effect UI's SVG vocabulary has none; the markup is the same.
 */
export const FlowMiniMap = <M>(
	h: Html.H<M>,
	model: CanvasModel,
	nodes: ReadonlyArray<PlacedNode>,
	options: FlowMiniMapOptions,
) => {
	const { viewport, pane } = model
	const view = {
		x: Num.divideUnsafe(-viewport.x, viewport.zoom),
		y: Num.divideUnsafe(-viewport.y, viewport.zoom),
		width: Num.divideUnsafe(pane.width, viewport.zoom),
		height: Num.divideUnsafe(pane.height, viewport.zoom),
	}
	const nodeBounds = measuredBounds(nodes)
	const bounds =
		nodeBounds === undefined
			? view
			: {
					x: Num.ReducerMin.combine(nodeBounds.x, view.x),
					y: Num.ReducerMin.combine(nodeBounds.y, view.y),
					width: Num.subtract(
						Num.ReducerMax.combine(
							Num.sum(nodeBounds.x, nodeBounds.width),
							Num.sum(view.x, view.width),
						),
						Num.ReducerMin.combine(nodeBounds.x, view.x),
					),
					height: Num.subtract(
						Num.ReducerMax.combine(
							Num.sum(nodeBounds.y, nodeBounds.height),
							Num.sum(view.y, view.height),
						),
						Num.ReducerMin.combine(nodeBounds.y, view.y),
					),
				}
	const scale = Num.ReducerMax.combine(
		Num.divideUnsafe(bounds.width, MINIMAP_WIDTH),
		Num.divideUnsafe(bounds.height, MINIMAP_HEIGHT),
	)
	const viewWidth = Num.multiply(scale, MINIMAP_WIDTH)
	const viewHeight = Num.multiply(scale, MINIMAP_HEIGHT)
	const offset = Num.multiply(OFFSET_SCALE, scale)
	const x = Num.subtract(
		Num.subtract(bounds.x, Num.divideUnsafe(Num.subtract(viewWidth, bounds.width), 2)),
		offset,
	)
	const y = Num.subtract(
		Num.subtract(bounds.y, Num.divideUnsafe(Num.subtract(viewHeight, bounds.height), 2)),
		offset,
	)
	const width = Num.sum(viewWidth, Num.multiply(offset, 2))
	const height = Num.sum(viewHeight, Num.multiply(offset, 2))
	return h.div
		.attrs({
			class: `react-flow__panel react-flow__minimap ${options.className} bottom right`,
			"data-testid": "rf__minimap",
			style: styleText({ "--xy-minimap-mask-background-color-props": options.maskColor }),
		})
		.children(
			h.svg
				.attrs({
					width: String(MINIMAP_WIDTH),
					height: String(MINIMAP_HEIGHT),
					viewBox: `${x} ${y} ${width} ${height}`,
					class: "react-flow__minimap-svg",
					role: "img",
					"aria-labelledby": "react-flow__minimap-desc-1",
				})
				.children(
					h.el("title").attrs({ id: "react-flow__minimap-desc-1" }).children("Mini Map"),
					Arr.flatMap(nodes, (node) =>
						node.measured === undefined
							? []
							: [
									h.rect.attrs({
										class: "react-flow__minimap-node",
										x: String(node.position.x),
										y: String(node.position.y),
										rx: "5",
										ry: "5",
										width: String(node.measured.width),
										height: String(node.measured.height),
										style: `fill: ${options.nodeColor(node.id)}`,
										"shape-rendering": MINIMAP_NODE_RENDERING,
									}),
								],
					),
					h.path.attrs({
						class: "react-flow__minimap-mask",
						d: `M${Num.subtract(x, offset)},${Num.subtract(y, offset)}h${Num.sum(width, Num.multiply(offset, 2))}v${Num.sum(height, Num.multiply(offset, 2))}h${Num.subtract(-width, Num.multiply(offset, 2))}z
        M${view.x},${view.y}h${view.width}v${view.height}h${-view.width}z`,
						"fill-rule": "evenodd",
						"pointer-events": "none",
					}),
				),
		)
}

/** `<Background variant="dots" gap size>`: a dot pattern that tracks the camera. */
export const DotBackground = <M>(h: Html.H<M>, model: CanvasModel, gap: number, size: number) => {
	const { x, y, zoom } = model.viewport
	const scaledGap = nonZeroOr(Num.multiply(gap, zoom), 1)
	const scaledSize = Num.multiply(size, zoom)
	const offset = Num.divideUnsafe(scaledGap, 2)
	return h.svg
		.attrs({
			class: "react-flow__background",
			"data-testid": "rf__background",
			style: styleText(FILL),
		})
		.children(
			h.pattern
				.attrs({
					id: "pattern-1",
					x: String(Num.remainder(x, scaledGap)),
					y: String(Num.remainder(y, scaledGap)),
					width: String(scaledGap),
					height: String(scaledGap),
					patternUnits: "userSpaceOnUse",
					patternTransform: `translate(-${offset},-${offset})`,
				})
				.children(
					h.circle.attrs({
						cx: String(Num.divideUnsafe(scaledSize, 2)),
						cy: String(Num.divideUnsafe(scaledSize, 2)),
						r: String(Num.divideUnsafe(scaledSize, 2)),
						class: "react-flow__background-pattern dots",
					}),
				),
			h.rect.attrs({ x: "0", y: "0", width: "100%", height: "100%", fill: "url(#pattern-1)" }),
		)
}
