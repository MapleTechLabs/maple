import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Array as Arr, Option } from "effect"
import { Message, type Model } from "../../service-map/map/service-map"
import type { Message as CanvasMessage } from "../../service-map/xyflow/canvas"
import { Button } from "../Button"
import { FlowCanvas } from "../flow/FlowCanvas"
import { Resizable } from "../Resizable"
import { FillRegion } from "../ScrollRegion"
import { HStack, VStack } from "../Stack"
import { Typography } from "../Typography"
import { MapEdgesLayer, MapMiniMapRects, MapNodesLayer, MapParticleLayer } from "./MapLayers"
import { ServiceMapLegend } from "./MapLegend"
import { ServiceMapLoading } from "./MapLoading"
import { ServiceMapBackground, ServiceMapControls, ServiceMapMiniMap } from "./MapPanels"
import type { ServiceCardAction } from "./MapNodes"
import { ServiceMapToolbar } from "./MapToolbar"
import { miniMapNodes } from "../../service-map/map/layers"
import type { ColorMode } from "../../service-map/map/state"

// The service map (Effect UI), as `service-map/map/view`: a view function over the Foldkit map's
// Model, which its owner keeps and folds with `update` (its Commands through `mapCommands`).

export type ServiceMapViewOptions<M, R = never> = Readonly<{
	model: Model
	onMessage: (message: Message) => M
	/** Keep the same function across camera moves so the node layer stays cached. */
	serviceAction?: ServiceCardAction<M> | undefined
	/** The side panel for the selected node. */
	detailPanel?: ((selectedId: string) => View.Content<M, R>) | undefined
	/** Shown when the graph has no nodes at all. */
	emptyState?: View.Content<M, R> | undefined
	/** A scene (3D, tiles) that replaces the canvas, without presentation controls or legend. */
	renderScene?: (() => View.Content<M, R>) | undefined
}>

// `h.lazy` adapters: the first argument names the layer, so the four never share a cache key.
const edgesLayer = <M>(h: Html.H<M>, _key: "edges", ...args: [...LayerArgs, ColorMode]) =>
	MapEdgesLayer(h, ...args)
const particleLayer = <M>(h: Html.H<M>, _key: "particles", ...args: [...LayerArgs, ColorMode]) =>
	MapParticleLayer(h, ...args)
const nodesLayer = <M>(
	h: Html.H<M>,
	_key: "nodes",
	...args: [
		...LayerArgs,
		Model["selectedId"],
		ColorMode,
		(message: Message) => M,
		string | null,
		ServiceCardAction<M> | undefined,
	]
) => MapNodesLayer(h, ...args)
const miniMapLayer = <M>(
	h: Html.H<M>,
	_key: "minimap",
	...args: [...LayerArgs, Model["selectedId"], ColorMode]
) => MapMiniMapRects(h, ...args)

type LayerArgs = [Model["graph"], Model["positions"], Model["canvas"]["measured"]]

/** Declutter hid every node: offer a reset instead of the "no instrumentation" empty state. */
const hiddenState = <M>(h: Html.H<M>, model: Model, toMessage: (message: Message) => M) =>
	HStack(h, { justify: "center", className: "h-full" }).children(
		h.div
			.class("space-y-3 text-center")
			.children(
				Typography(h, { size: "sm", tone: "foreground", weight: "medium", as: "p" }).children(
					"Everything is hidden by the current filters",
				),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					String(model.source.rawNodes.length),
					" services are below the traffic threshold or outside the focus.",
				),
				Button(h, { variant: "outline", size: "sm" }, ["Reset filters"]).on(
					"click",
					toMessage(Message.ClickedResetFilters()),
				),
			),
	)

/**
 * The minimap's nodes, kept while their inputs are the same objects: a pan or zoom changes only the
 * camera, so it reuses them as `h.lazy` reuses the layers.
 */
interface MiniMapMemo {
	args: ReadonlyArray<unknown>
	nodes: ReturnType<typeof miniMapNodes>
}

const miniMapNodesOf = (() => {
	const last: MiniMapMemo = {
		args: [],
		nodes: [],
	}
	return (...args: Parameters<typeof miniMapNodes>) => {
		if (args.length !== last.args.length || !Arr.every(args, (arg, index) => arg === last.args[index])) {
			last.args = args
			last.nodes = miniMapNodes(...args)
		}
		return last.nodes
	}
})()

/**
 * The canvas. The node, edge, minimap and particle layers depend on the graph, layout, measurements
 * and selection, never on the camera, so they are `h.lazy`: a pan step rebuilds only the camera's
 * transform, background and minimap viewport. Each layer's first argument is its own key.
 */
const canvasArea = <M, R>(h: Html.H<M>, options: ServiceMapViewOptions<M, R>) => {
	const { model, onMessage: toMessage, serviceAction } = options
	const toCanvas = (message: CanvasMessage) => toMessage(Message.GotCanvasMessage({ message }))
	const { graph, selectedId, colorMode, positions } = model
	const measured = model.canvas.measured
	const draggingId = Option.match(model.drag, { onNone: () => null, onSome: (drag) => drag.id })
	return FlowCanvas(h, {
		model: model.canvas,
		toMessage: toCanvas,
		edges: [h.lazy(edgesLayer, "edges", graph, positions, measured, colorMode)],
		nodes: [
			h.lazy(
				nodesLayer,
				"nodes",
				graph,
				positions,
				measured,
				selectedId,
				colorMode,
				toMessage,
				draggingId,
				serviceAction,
			),
		],
		onPaneClick: toMessage(Message.ClickedPane()),
		panels: [
			model.reducedMotion
				? null
				: h.lazy(particleLayer, "particles", graph, positions, measured, colorMode),
			ServiceMapControls(h, model.canvas, toCanvas),
			ServiceMapMiniMap(
				h,
				model.canvas,
				miniMapNodesOf(graph, positions, measured, selectedId, colorMode),
				h.lazy(miniMapLayer, "minimap", graph, positions, measured, selectedId, colorMode),
			),
			ServiceMapBackground(h, model.canvas),
		],
	})
}

/** The map column: toolbar, canvas and legend. */
const mapColumn = <M, R>(h: Html.H<M>, options: ServiceMapViewOptions<M, R>) => {
	const { model, onMessage: toMessage, renderScene: scene } = options
	return VStack(h, { className: "h-full" }).children(
		ServiceMapToolbar(h, {
			focus: model.focus,
			services: model.source.services,
			minTrafficPct: model.minTrafficPct,
			colorMode: model.colorMode,
			hiddenNodeCount: model.graph.declutter.hiddenNodeCount,
			hiddenEdgeCount: model.graph.declutter.hiddenEdgeCount,
			showPresentationControls: scene === undefined,
			toMessage,
		}),
		// The canvas's node, edge and minimap layers are each built with h.lazy, so a host re-render
		// (a reload's busy flag) and a pan step reuse them.
		FillRegion(h, {}).children(scene === undefined ? canvasArea(h, options) : scene()),
		scene === undefined
			? ServiceMapLegend(h, {
					colorMode: model.colorMode,
					services: model.source.services,
					isMoreOpen: model.isLegendOpen,
					onMoreOpenChange: (isOpen) => toMessage(Message.ChangedLegendOpen({ isOpen })),
				})
			: null,
	)
}

/**
 * The map: empty or all-hidden state, the loading skeleton until the first layout lands, then
 * the split of map column and the selected node's panel.
 */
export const ServiceMapView = <M, R = never>(h: Html.H<M>, options: ServiceMapViewOptions<M, R>) => {
	const { model, onMessage: toMessage } = options
	if (model.graph.nodes.length === 0) {
		if (model.source.rawNodes.length > 0) return hiddenState(h, model, toMessage)
		return options.emptyState ?? h.div
	}
	if (!model.revealed && options.renderScene === undefined) return ServiceMapLoading(h)
	const detail = Option.flatMap(model.selectedId, (id) =>
		options.detailPanel === undefined ? Option.none() : Option.some(options.detailPanel(id)),
	)
	return VStack(h, { className: "h-full" })
		.attr("data-elk-status", model.layout.status)
		.children(
			Resizable(
				h,
				{
					model: model.split,
					onMessage: (message) => toMessage(Message.GotSplitMessage({ message })),
					withHandle: [true],
					className: "flex-1 min-h-0",
				},
				[[mapColumn(h, options)], ...Option.toArray(Option.map(detail, (panel) => [panel]))],
			),
		)
}
