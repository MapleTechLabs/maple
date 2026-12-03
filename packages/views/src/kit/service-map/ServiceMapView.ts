// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Option } from "effect"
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
import { ServiceMapToolbar } from "./MapToolbar"
import { miniMapNodes } from "../../service-map/map/layers"

// The service map (Effect UI), as `service-map/map/view`: a view function over the Foldkit map's
// Model, which its owner keeps and folds with `update` (its Commands through `mapCommands`).

export type ServiceMapViewOptions<M, R = never> = Readonly<{
	model: Model
	onMessage: (message: Message) => M
	/** The side panel for the selected node. */
	detailPanel?: ((selectedId: string) => View.Content<M, R>) | undefined
	/** Shown when the graph has no nodes at all. */
	emptyState?: View.Content<M, R> | undefined
	/** A scene (3D, tiles) that replaces the canvas, without presentation controls or legend. */
	renderScene?: (() => View.Content<M, R>) | undefined
}>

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

const canvasArea = <M>(h: Html.H<M>, model: Model, toMessage: (message: Message) => M) => {
	const toCanvas = (message: CanvasMessage) => toMessage(Message.GotCanvasMessage({ message }))
	const { graph, selectedId, colorMode, positions } = model
	const measured = model.canvas.measured
	const draggingId = Option.match(model.drag, { onNone: () => null, onSome: (drag) => drag.id })
	return FlowCanvas(h, {
		model: model.canvas,
		toMessage: toCanvas,
		edges: [MapEdgesLayer(h, graph, positions, measured)],
		nodes: [MapNodesLayer(h, graph, positions, measured, selectedId, colorMode, toMessage, draggingId)],
		onPaneClick: toMessage(Message.ClickedPane()),
		panels: [
			model.reducedMotion ? null : MapParticleLayer(h, graph, positions, measured),
			ServiceMapControls(h, model.canvas, toCanvas),
			ServiceMapMiniMap(
				h,
				model.canvas,
				miniMapNodes(graph, positions, measured, selectedId, colorMode),
				MapMiniMapRects(h, graph, positions, measured, selectedId, colorMode),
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
		// Built again only when the map's Model or the mapping changes: a host re-render (a reload's
		// busy flag) reuses every node and edge.
		FillRegion(h, {}).children(scene === undefined ? h.lazy(canvasArea, model, toMessage) : scene()),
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
