// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Message, type Model } from "../../service-map/xyflow/canvas"
import type { MiniMapNode } from "../../service-map/map/panels"
import { Array as Arr } from "effect"
import { nonZeroOr } from "@maple/ui/lib/number"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Icon } from "../Icon"
import { Pressable } from "../Pressable"
import { styleText } from "../style-text"

// The service map's controls, minimap and background (Effect UI), as `service-map/map/panels`.

const controlButton = <M>(
	h: Html.H<M>,
	kind: string,
	label: string,
	disabled: boolean,
	onClick: M,
	icon: View.Content<M>,
) =>
	Pressable(h, {
		label,
		isDisabled: disabled,
		className: `react-flow__controls-button react-flow__controls-${kind}`,
	})
		.attr("title", label)
		.on("click", onClick)
		.children(icon)

export const ServiceMapControls = <M>(h: Html.H<M>, model: Model, toMessage: (message: Message) => M) =>
	h.div
		.class("react-flow__panel react-flow__controls vertical bottom left")
		.attrs({ "data-testid": "rf__controls", "aria-label": "Control panel" })
		.children(
			controlButton(
				h,
				"zoomin",
				"Zoom in",
				model.viewport.zoom >= model.maxZoom,
				toMessage(Message.ClickedZoomIn()),
				Icon(h, "PlusIcon", { className: "size-3" }),
			),
			controlButton(
				h,
				"zoomout",
				"Zoom out",
				model.viewport.zoom <= model.minZoom,
				toMessage(Message.ClickedZoomOut()),
				Icon(h, "MinusIcon", { className: "size-3" }),
			),
			controlButton(
				h,
				"fitview",
				"Fit view",
				false,
				toMessage(Message.ClickedFitView()),
				Icon(h, "MaximizeIcon", { className: "size-3" }),
			),
		)

const GAP = 20
const DOT_SIZE = 1
const PATTERN_ID = "service-map-dot-pattern"

/** React Flow's dotted background, tracking the camera. */
export const ServiceMapBackground = <M>(h: Html.H<M>, model: Model) => {
	const { x, y, zoom } = model.viewport
	const scaledGap = nonZeroOr(GAP * zoom, 1)
	const radius = (DOT_SIZE * zoom) / 2
	const offset = 1 + scaledGap / 2
	return h.svg
		.class("react-flow__background")
		.attrs({ "data-testid": "rf__background", "aria-hidden": "true" })
		.attr("style", styleText({ position: "absolute", width: "100%", height: "100%", inset: "0px" }))
		.children(
			h.pattern
				.id(PATTERN_ID)
				.attrs({
					patternUnits: "userSpaceOnUse",
					x: String(x % scaledGap),
					y: String(y % scaledGap),
					width: String(scaledGap),
					height: String(scaledGap),
					patternTransform: `translate(-${offset},-${offset})`,
				})
				.children(
					h.circle
						.class("react-flow__background-pattern dots opacity-40")
						.attrs({ cx: String(radius), cy: String(radius), r: String(radius) }),
				),
			h.rect.attrs({ x: "0", y: "0", width: "100%", height: "100%", fill: `url(#${PATTERN_ID})` }),
		)
}

const MINIMAP_WIDTH = 156
const MINIMAP_HEIGHT = 104
const MINIMAP_OFFSET = 5
const MINIMAP_MASK = "color-mix(in oklab, var(--background) 78%, transparent)"

/** The minimap's node rects; memoized by the caller so camera moves only touch the viewBox and mask. */
export const MiniMapRects = <M>(h: Html.H<M>, nodes: ReadonlyArray<MiniMapNode>) =>
	h.g(
		Arr.map(nodes, (node) =>
			h.rect.attrs({
				x: String(node.x),
				y: String(node.y),
				width: String(node.width),
				height: String(node.height),
				rx: "5",
				ry: "5",
				fill: node.fill,
				"shape-rendering": "crispEdges",
			}),
		),
	)

/** Read-only overview; `nodes` are the measured, non-group nodes in render order. */
export const ServiceMapMiniMap = <M>(
	h: Html.H<M>,
	model: Model,
	nodes: ReadonlyArray<MiniMapNode>,
	rects: View.Content<M>,
) => {
	const { viewport, pane } = model
	const zoom = Math.max(viewport.zoom, 0.001)
	const view = {
		x: -viewport.x / zoom,
		y: -viewport.y / zoom,
		width: pane.width / zoom,
		height: pane.height / zoom,
	}
	let minX = Number.POSITIVE_INFINITY
	let minY = Number.POSITIVE_INFINITY
	let maxX = Number.NEGATIVE_INFINITY
	let maxY = Number.NEGATIVE_INFINITY
	for (const node of nodes) {
		minX = Math.min(minX, node.x)
		minY = Math.min(minY, node.y)
		maxX = Math.max(maxX, node.x + node.width)
		maxY = Math.max(maxY, node.y + node.height)
	}
	const content = Number.isFinite(minX)
		? {
				x: Math.min(minX, view.x),
				y: Math.min(minY, view.y),
				width: Math.max(maxX, view.x + view.width) - Math.min(minX, view.x),
				height: Math.max(maxY, view.y + view.height) - Math.min(minY, view.y),
			}
		: view
	const scale = Math.max(content.width / MINIMAP_WIDTH, content.height / MINIMAP_HEIGHT, 0.001)
	const offset = MINIMAP_OFFSET * scale
	const viewWidth = scale * MINIMAP_WIDTH + offset * 2
	const viewHeight = scale * MINIMAP_HEIGHT + offset * 2
	const x = content.x - (viewWidth - content.width) / 2
	const y = content.y - (viewHeight - content.height) / 2
	return h.div
		.class(
			"react-flow__panel bottom right react-flow__minimap pointer-events-none overflow-hidden rounded-lg border !bg-card !border-border max-sm:hidden",
		)
		.attr("style", styleText({ "--xy-minimap-mask-background-color-props": MINIMAP_MASK }))
		.children(
			h.svg
				.class("react-flow__minimap-svg")
				.attrs({
					width: String(MINIMAP_WIDTH),
					height: String(MINIMAP_HEIGHT),
					role: "img",
					"aria-label": "Service map overview",
					viewBox: `${x} ${y} ${viewWidth} ${viewHeight}`,
				})
				.children(
					rects,
					h.path.class("react-flow__minimap-mask").attrs({
						fill: MINIMAP_MASK,
						"fill-rule": "evenodd",
						d: `M${x},${y}h${viewWidth}v${viewHeight}h${-viewWidth}z M${view.x},${view.y}h${view.width}v${view.height}h${-view.width}z`,
					}),
					h.rect.class("fill-none stroke-foreground/35").attrs({
						x: String(view.x),
						y: String(view.y),
						width: String(view.width),
						height: String(view.height),
						"stroke-width": "1",
						"vector-effect": "non-scaling-stroke",
					}),
				),
		)
}
