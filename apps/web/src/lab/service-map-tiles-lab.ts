// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Html } from "effect/ui/html"
import { UiSchema } from "effect/ui"
import { formatErrorRate } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { pageBodyStyles, pageContentStyles } from "@maple/views/ui/page-layout.styles"
import { Array as Arr, Schema, String as Str } from "effect"
import {
	type Board,
	boardOf,
	healthDot,
	KIND_LABEL,
	labelOf,
	sortedLinks,
	STATE_LABEL,
	TilesView,
} from "../native/pages/service-map/TilesView"
import { formatLatency, formatRate } from "../native/model/service-map/three/spatial-layout"
import type { Node3D } from "../native/model/service-map/three/types"
import { biomeOf } from "../native/model/service-map/tiles/biome"
import type { Link, LinkState, Placements } from "../native/model/service-map/tiles/board"
import * as Tiles from "../native/model/service-map/tiles/update"
import { SERVICE_MAP_3D_TOPOLOGY } from "./service-map-3d/fixture"

// `/lab/service-map-tiles`: the tile map (Effect UI) over the sample topology, with a side rail of
// connections (or the selected service's) where the page has its service panel.

const topology = SERVICE_MAP_3D_TOPOLOGY

export const TilesLabProps = Schema.Struct({ reducedMotion: Schema.Boolean })
export type TilesLabProps = typeof TilesLabProps.Type

const Model = Schema.Struct({ tiles: Tiles.Model, selectedId: Schema.NullOr(Schema.String) })
type Model = typeof Model.Type

const Message = UiSchema.TaggedEnum({ GotTilesMessage: { message: Tiles.Message } })
type Message = typeof Message.Type

const toLab = (message: Tiles.Message) => Message.GotTilesMessage({ message })

type H = Html.H<Message>

const KIND_BUILDING = {
	edge: "a lighthouse by a pond",
	service: "a village",
	database: "an observatory",
	queue: "a windmill",
	external: "a keep",
} as const

const ROW_CLASS =
	"flex w-full flex-col gap-1 px-4 py-2 text-left hover:bg-surface-strong active:bg-surface-strong focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2"

const linkRow = (h: H, board: Board, link: Link, state: LinkState, towards: string) =>
	Pressable(h, { className: ROW_CLASS })
		.key(link.id)
		.on("click", toLab(Tiles.Message.PickedNode({ nodeId: towards })))
		.children(
			HStack(h, { gap: "2", align: "center", className: "w-full" }).children(
				healthDot(h, link.errorRate),
				Typography(h, { size: "xs", truncate: true, className: "min-w-0 flex-1" }).children(
					`${labelOf(board, link.source)} → ${labelOf(board, link.target)}`,
				),
				Badge(h, { variant: state === "road" ? "secondary" : "outline", size: "sm" }).children(
					STATE_LABEL[state],
				),
			),
			Typography(h, { size: "2xs", tone: "muted", numeric: true, className: "pl-3.5" }).children(
				`${formatRate(link.callsPerSecond)} · ${formatErrorRate(link.errorRate)} errors`,
			),
		)

const RAIL_CLASS =
	"flex max-h-120 min-h-80 flex-col overflow-y-auto border-t bg-background xl:max-h-none xl:min-h-0 xl:border-t-0 xl:border-l"

const inspector = (h: H, board: Board, cells: Placements, node: Node3D) => {
	const own = sortedLinks(
		cells,
		Arr.filter(board.links, (link) => link.source === node.id || link.target === node.id),
	)
	const biome = biomeOf(board.biomes, node.namespace)
	return h.aside
		.class(RAIL_CLASS)
		.attr("aria-label", "Service inspector")
		.children(
			VStack(h, { gap: "2", className: "border-b p-4" }).children(
				Button(
					h,
					{ variant: "ghost", size: "xs", className: "-ml-2 self-start text-muted-foreground" },
					["← All connections"],
				).on("click", toLab(Tiles.Message.PickedNode({ nodeId: null }))),
				HStack(h, { gap: "2", align: "center" }).children(
					healthDot(h, node.errorRate),
					Typography(h, {
						size: "sm",
						weight: "semibold",
						className: "min-w-0 break-all",
					}).children(node.label),
				),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					`${KIND_LABEL[node.kind]} in ${node.namespace}: ${KIND_BUILDING[node.kind]} in ${Str.toLowerCase(biome.label)} country, sending ${biome.produce.label}`,
				),
			),
			h.dl.class("grid grid-cols-3 gap-3 border-b p-4").children(
				Arr.map(
					[
						["Throughput", formatRate(node.throughput)],
						["Errors", formatErrorRate(node.errorRate)],
						["p95", formatLatency(node.p95LatencyMs)],
					] as const,
					([term, value]) =>
						h.div
							.key(term)
							.children(
								h.dt(Typography(h, { size: "2xs", tone: "muted" }).children(term)),
								h.dd(Typography(h, { size: "sm", numeric: true }).children(value)),
							),
				),
			),
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "px-4 pt-4 pb-2" }).children(
				`${own.length} connections`,
			),
			Arr.map(own, ({ link, state }) =>
				linkRow(h, board, link, state, link.source === node.id ? link.target : link.source),
			),
		)
}

/** Which country each namespace is, and what its tiles send down the road. */
const biomeLegend = (h: H, board: Board) =>
	VStack(h, { gap: "1.5", className: "border-b p-4" })
		.attr("aria-label", "Namespaces")
		.children(
			Typography(h, { size: "xs", weight: "semibold" }).children("Namespaces"),
			Arr.map([...board.biomes], ([namespace, biome]) =>
				HStack(h, { gap: "2", align: "center" })
					.key(namespace)
					.children(
						StatusDot(h, { tone: "custom" }).attr(
							"style",
							styleText({ backgroundColor: biome.swatch }),
						),
						Typography(h, { size: "xs", truncate: true, className: "min-w-0 flex-1" }).children(
							namespace,
						),
						Typography(h, {
							size: "2xs",
							tone: "muted",
							className: "whitespace-nowrap",
						}).children(`${biome.label} · ${biome.produce.label}`),
					),
			),
		)

const connections = (h: H, board: Board, cells: Placements) => {
	const all = sortedLinks(cells, board.links)
	const rails = Arr.filter(all, (entry) => entry.state === "rail").length
	return h.aside
		.class(RAIL_CLASS)
		.attr("aria-label", "Connections")
		.children(
			VStack(h, { gap: "1", className: "border-b p-4" }).children(
				Typography(h, { size: "xs", weight: "semibold" }).children("Connections"),
				Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
					rails === 0
						? "Every connection on the board goes by road."
						: `${rails} still go by rail. Rearrange to put their tiles side by side.`,
				),
			),
			biomeLegend(h, board),
			Arr.map(all, ({ link, state }) => linkRow(h, board, link, state, link.source)),
		)
}

const TilesLabDef = Html.component({
	name: "ServiceMapTilesLab",
	props: TilesLabProps,
	model: Model,
	message: Message,
})

const view = (h: H, model: Model, reducedMotion: boolean) => {
	const board = boardOf(topology)
	const cells = Tiles.placementsOf(model.tiles)
	const selected = model.selectedId === null ? undefined : board.nodesById.get(model.selectedId)
	return h.div
		.attrs({ class: pageBodyStyles, "data-slot": "page-body" })
		.children(
			h.main
				.attrs({ class: pageContentStyles, "data-slot": "page-content", id: "main-content" })
				.children(
					h.div
						.class(
							"grid h-full min-h-0 grid-cols-1 overflow-y-auto xl:grid-cols-[minmax(0,1fr)_288px] xl:overflow-hidden",
						)
						.children(
							h.div
								.class("h-[640px] min-h-0 xl:h-auto")
								.children(
									TilesView(
										h,
										model.tiles,
										{ topology, selectedId: model.selectedId, reducedMotion },
										toLab,
									),
								),
							selected === undefined
								? connections(h, board, cells)
								: inspector(h, board, cells, selected),
						),
				),
		)
}

/** The lab page: the tile board over the sample topology; a pick selects in the rail. */
export const TilesLab = TilesLabDef.make({
	init: ($) => $.set({ tiles: Tiles.sync(Tiles.init(), topology), selectedId: null }),
	update: {
		GotTilesMessage: ($, { message }) => {
			const next = Tiles.update($.model.tiles, message, topology)
			return $.set({
				tiles: next.model,
				selectedId: next.outMessage === undefined ? $.model.selectedId : next.outMessage.nodeId,
			})
		},
	},
	view: (h, model) => view(h, model, h.props.reducedMotion),
})
