// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command } from "effect/ui"
import { Html as EffectHtml } from "effect/ui/html"
import { EdgesLayer, FlowCanvas, FlowNode, NodesLayer } from "@maple/views/kit/flow/FlowCanvas"
import { styleText } from "@maple/views/kit/style-text"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { Number as Num, Array as Arr, Effect, Option, Schema } from "effect"
import { DashboardPage } from "../kit/DashboardPage"
import {
	edgeLabel,
	edgeView,
	nodeChildren,
	ProvenanceMessage,
} from "../pages/investigations/detail/view-canvas"
import { buildNodeCatalogue } from "./node-catalogue/node-catalogue"

// `/lab/nodes`: every provenance-canvas node and edge state in the investigation page's renderer
// (Effect UI), at 1:1.

const CATALOGUE = buildNodeCatalogue()
/** Breathing room around the grid, and the offset the default viewport opens at. */
const PAD = 24

/** A card's link leaves the studio for the page it names. */
const LoadNodeLink = Command.make("LoadNodeLinkFromLab", { args: { href: Schema.String } }, ({ href }) =>
	Effect.sync(() => window.location.assign(href)),
)

const ANCHORS = new Map(Arr.map(CATALOGUE.nodes, (node) => [node.id, node]))
const someOf = <A>(value: A | null) => Option.toArray(Option.fromNullishOr(value))

/** The catalogue on the investigation canvas's own renderer, with its own camera. */
export const NodesLab = EffectHtml.component({
	name: "NodesLab",
	props: Schema.Struct({ nowMs: Schema.Number, timeZone: Schema.String }),
	model: Schema.Struct({ canvas: Canvas.Model }),
	message: ProvenanceMessage,
}).make({
	// `defaultViewport={{ x: PAD, y: PAD, zoom: 1 }}`, `minZoom={0.2}`, `maxZoom={1.5}`.
	init: () => ({
		canvas: {
			...Canvas.init({ minZoom: 0.2, maxZoom: 1.5, fitOnInit: Option.none() }),
			viewport: { x: PAD, y: PAD, zoom: 1 },
		},
	}),
	update: {
		GotCanvasMessage: ($, { message }) =>
			$.evolve({ canvas: Canvas.update($.model.canvas, message, []) }),
		ClickedNodeLink: ($, { href }) => $.run(LoadNodeLink.make({ href }).pipe(Command.asNoop)),
		ClickedAction: ($) => $.model,
		ClickedPlaceGraph: ($) => $.model,
	},
	view: (h, model) => {
		const clock = { nowMs: h.props.nowMs, timeZone: h.props.timeZone }
		return DashboardPage(h, {}, [
			h.div.class("flex flex-col").children(
				h.div
					.class("border-b px-4 py-3")
					.children(
						h.h1.class("text-sm font-semibold").children("Node Lab"),
						h.p
							.class("text-xs text-muted-foreground")
							.children(
								"Every provenance-canvas node and edge state, in the production renderer, at 1:1. Scroll the page; pan and zoom inside the canvas.",
							),
					),
				h.div
					.attr(
						"style",
						styleText({
							height: `${Num.sum(CATALOGUE.height, Num.multiply(PAD, 2))}px`,
							width: "100%",
						}),
					)
					.children(
						FlowCanvas(h, {
							model: model.canvas,
							toMessage: (message) => ProvenanceMessage.GotCanvasMessage({ message }),
							edges: [
								EdgesLayer(h).children(
									Arr.flatMap(CATALOGUE.edges, (edge) =>
										someOf(edgeView(h, edge, ANCHORS)),
									),
								),
							],
							edgeLabels: Arr.flatMap(CATALOGUE.edges, (edge) =>
								someOf(edgeLabel(h, edge, ANCHORS)),
							),
							nodes: [
								NodesLayer(h).children(
									Arr.map(CATALOGUE.nodes, (node) =>
										FlowNode(h, {
											id: node.id,
											type: node.type,
											position: node.position,
											measured: true,
											style: { width: `${node.width}px`, height: `${node.height}px` },
										}).children(nodeChildren(h, node, clock)),
									),
								),
							],
							panels: [],
						}),
					),
			),
		])
	},
})
