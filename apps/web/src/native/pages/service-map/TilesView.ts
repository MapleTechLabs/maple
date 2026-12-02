// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { formatErrorRate } from "@maple/ui/lib/format"
import { encodeJson } from "@maple/views/data/request-key"
import { Layer } from "@maple/views/kit/Layer"
import { styleText } from "@maple/views/kit/style-text"
import { Array as Arr, Option, Order, String as Str } from "effect"
import { Mount } from "@effect/ui"
import { MountTilesScene, WatchSceneTheme, WatchTilesClock } from "./SceneMounts"
import {
	connectedIds,
	formatRate,
	health,
	HEALTH_COLOR,
	HEALTH_LABEL,
} from "../../../page/service-map/three/spatial-layout"
import type { Node3D, Topology3D } from "../../../page/service-map/three/types"
import { type Biome, biomeOf, biomesFor } from "../../../page/service-map/tiles/biome"
import {
	type Link,
	type LinkState,
	linkState,
	linksOf,
	type Placements,
	prospect,
	tally,
} from "../../../page/service-map/tiles/board"
import { daylightAt } from "../../../page/service-map/tiles/daylight"
import {
	CELLS_ATTRIBUTE,
	COMMAND_ATTRIBUTE,
	heldIdOf,
	litClockOf,
	Message,
	type Model,
	placementsOf,
	STATE_ATTRIBUTE,
	TOPOLOGY_ATTRIBUTE,
} from "../../../page/service-map/tiles/update"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Meter } from "@maple/views/kit/Meter"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"

// The landscape column (Effect UI), as `page/service-map/tiles/view`: a toolbar, the map with its labels and overlays, and a footer. The parent
// passes the topology and the selection, and draws its own side panel for the selected service.

export interface ViewInputs {
	readonly topology: Topology3D
	readonly selectedId: string | null
	readonly reducedMotion: boolean
}

/** What every part of the view reads from the topology, worked out once per distinct topology. */
export interface Board {
	readonly topology: Topology3D
	readonly json: string
	readonly links: ReadonlyArray<Link>
	readonly nodesById: ReadonlyMap<string, Node3D>
	readonly biomes: ReadonlyMap<string, Biome>
}

const boards = new WeakMap<Topology3D, Board>()

/** The board for `topology`, worked out once per topology object (the page keeps one per graph). */
export const boardOf = (topology: Topology3D): Board => {
	const known = boards.get(topology)
	if (known !== undefined) return known
	const board: Board = {
		topology,
		json: encodeJson(topology),
		links: linksOf(topology),
		nodesById: new Map(Arr.map(topology.nodes, (node) => [node.id, node] as const)),
		biomes: biomesFor(Arr.map(topology.nodes, (node) => node.namespace)),
	}
	boards.set(topology, board)
	return board
}

export const labelOf = (board: Board, id: string): string => board.nodesById.get(id)?.label ?? id

export const KIND_LABEL = {
	edge: "Entry point",
	service: "Service",
	database: "Database",
	queue: "Queue",
	external: "External",
} as const

const PANEL_CLASS = "rounded-md border bg-surface-float text-popover-foreground shadow-popup backdrop-blur-sm"

/** The card at the foot of the map (the tile in hand, a clicked cart or train). Its width is
 * capped so that, centred, it always clears the camera controls in the bottom left corner. */
const CARD_CLASS = `absolute bottom-3 left-1/2 w-96 max-w-[calc(100%-6.5rem)] -translate-x-1/2 p-3 ${PANEL_CLASS}`

export const healthDot = <M>(h: Html.H<M>, errorRate: number) =>
	StatusDot(h, { tone: "custom" }).attr(
		"style",
		styleText({ backgroundColor: HEALTH_COLOR[health(errorRate)] }),
	)

const TIME_OF_DAY = { dawn: "Dawn", day: "Day", dusk: "Dusk", night: "Night" } as const

/** What the light button says: the held time of day, or that it follows the viewer's clock. */
const lightLabel = (model: Model): string =>
	model.light === "clock" ? "Light: auto" : `Light: ${Str.toLowerCase(TIME_OF_DAY[model.light])}`

const toolbar = <M>(h: Html.H<M>, toMessage: (message: Message) => M, model: Model, flowing: boolean) => {
	const dealing = model.stack.length > 0
	return HStack(h, { gap: "2", align: "center", wrap: true, className: "shrink-0 border-b px-4 py-2" })
		.onMount(WatchTilesClock().pipe(Mount.map(toMessage)))
		.children(
			Button(h, { size: "sm", variant: model.isBuilding && !dealing ? "secondary" : "outline" }, [
				Icon(h, "GridIcon"),
				model.isBuilding && !dealing ? "Done rearranging" : "Rearrange",
			])
				.attr("aria-pressed", model.isBuilding ? "true" : "false")
				.disabled(dealing)
				.on("click", toMessage(Message.ClickedRearrange())),
			Button(h, { size: "sm", variant: "outline" }, [Icon(h, "LayersIcon"), "Deal tiles"]).on(
				"click",
				toMessage(Message.ClickedDeal()),
			),
			Button(h, { size: "sm", variant: "ghost" }, [Icon(h, "SparkleIcon"), "Auto-arrange"]).on(
				"click",
				toMessage(Message.ClickedAutoArrange()),
			),
			Button(h, { size: "sm", variant: "ghost", className: "ml-auto" }, [
				model.isMuted ? "Sound off" : "Sound on",
			])
				.attr("aria-pressed", model.isMuted ? "false" : "true")
				.on("click", toMessage(Message.ClickedSound())),
			Button(h, { size: "sm", variant: "ghost" }, [lightLabel(model)])
				.attr(
					"title",
					model.light === "clock" && model.clock !== null
						? `Following your local time: ${Str.toLowerCase(TIME_OF_DAY[daylightAt(model.clock).timeOfDay])} now. Click for dawn, day, dusk, night.`
						: "Step through: your local time, dawn, day, dusk, night",
				)
				.on("click", toMessage(Message.ClickedLight())),
			Button(h, { size: "sm", variant: "ghost" }, [
				Icon(h, flowing ? "MediaPauseIcon" : "MediaPlayIcon"),
				flowing ? "Pause" : "Play",
			])
				.attr("aria-pressed", flowing ? "true" : "false")
				.on("click", toMessage(Message.ClickedTraffic({ isFlowing: flowing }))),
		)
}

interface CanvasInputs {
	readonly model: Model
	readonly board: Board
	readonly selectedId: string | null
	readonly flowing: boolean
	readonly isDark: boolean
	readonly clock: NonNullable<Model["clock"]>
}

const canvas = <M>(
	h: Html.H<M>,
	toMessage: (message: Message) => M,
	{ model, board, selectedId, flowing, isDark, clock }: CanvasInputs,
) =>
	h.div
		.class("absolute inset-0 overflow-hidden")
		.key("tiles-canvas")
		.children(
			h.canvas
				.class("block")
				.attr("tabindex", "-1")
				.attr(TOPOLOGY_ATTRIBUTE, board.json)
				.attr(CELLS_ATTRIBUTE, encodeJson(model.cells))
				.attr(
					STATE_ATTRIBUTE,
					encodeJson({
						selectedId,
						heldId: heldIdOf(model),
						building: model.isBuilding,
						flowing,
						dark: isDark,
						muted: model.isMuted,
						clock: litClockOf(model, clock),
					}),
				)
				.attr(COMMAND_ATTRIBUTE, encodeJson(model.command))
				.onMount(MountTilesScene().pipe(Mount.map(toMessage))),
		)

/** One name plate per tile on the board. The scene moves them; a plate starts hidden. */
const labels = <M>(
	h: Html.H<M>,
	toMessage: (message: Message) => M,
	model: Model,
	board: Board,
	selectedId: string | null,
): ReadonlyArray<View.Content<M>> => {
	const related = connectedIds(board.topology, selectedId)
	return Arr.flatMap(board.topology.nodes, (node) => {
		if (!(node.id in model.cells)) return []
		const isSelected = selectedId === node.id
		const faded = related !== null && !related.has(node.id)
		return [
			Pressable(h, {
				isSelected,
				className: `absolute top-0 left-0 flex max-w-36 items-center gap-1 rounded-sm border px-1.5 py-px font-mono text-4xs whitespace-nowrap ${model.isBuilding ? "pointer-events-none" : "pointer-events-auto"} ${isSelected ? "border-primary bg-popover text-popover-foreground" : "bg-popover text-popover-foreground hover:border-border-strong active:border-border-strong"} ${faded ? "opacity-40" : ""}`,
			})
				.attrs({
					"data-tile-label": node.id,
					title: `${node.label} · ${formatRate(node.throughput)} · ${formatErrorRate(node.errorRate)} errors`,
				})
				.key(node.id)
				.attr("style", styleText({ visibility: "hidden" }))
				.on(
					"click",
					model.isBuilding && model.stack.length === 0
						? toMessage(Message.PickedUpTile({ nodeId: node.id }))
						: toMessage(Message.PickedNode({ nodeId: isSelected ? null : node.id })),
				)
				.children(healthDot(h, node.errorRate), MiddleTruncate(h, { text: node.label, tail: 8 })),
		]
	})
}

const scorePanel = <M>(h: Html.H<M>, model: Model, board: Board, cells: Placements) => {
	const score = tally(board.links, cells)
	const gain = model.lastGain
	return VStack(h, {
		gap: "1.5",
		className: `absolute top-3 left-3 px-3 py-2 @xl/page:w-64 @xl/page:p-3 ${PANEL_CLASS}`,
	})
		.attr("aria-label", "Map score")
		.children(
			HStack(h, { gap: "2", align: "baseline", justify: "between" }).children(
				Typography(h, { size: "xs", tone: "muted" }).children("Connections by road"),
				HStack(h, { gap: "1.5", align: "baseline", as: "span" }).children(
					gain === null || gain === 0
						? []
						: [
								Typography(h, {
									size: "2xs",
									numeric: true,
									className: gain > 0 ? "text-severity-info" : "text-severity-error",
								}).children(`${gain > 0 ? "+" : "−"}${Math.abs(gain)}`),
							],
					Typography(h, {
						size: "sm",
						weight: "semibold",
						numeric: true,
						className: "whitespace-nowrap",
					}).children(`${score.roads} / ${score.total}`),
				),
			),
			VStack(h, { gap: "1.5", className: "hidden @xl/page:flex" }).children(
				Meter(h, { value: score.roads, max: Math.max(1, score.total), label: "Connections by road" }),
				Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
					score.waiting > 0
						? `${model.stack.length} tiles in the stack · ${score.rails} by rail`
						: `${score.rails} by rail · ${Math.round(score.roadTraffic * 100)}% of traffic goes by road`,
				),
			),
		)
}

/** The tile in hand: what it is, how many of its neighbours are down, and what this cell would give it. */
const tileCard = <M>(
	h: Html.H<M>,
	toMessage: (message: Message) => M,
	model: Model,
	board: Board,
	cells: Placements,
	node: Node3D,
) => {
	const own = Arr.filter(board.links, (link) => link.source === node.id || link.target === node.id)
	const onBoard = Arr.filter(own, (link) =>
		cells.has(link.source === node.id ? link.target : link.source),
	).length
	const here = Option.flatMap(Option.fromNullishOr(model.hover), (cell) =>
		prospect(board.links, cells, node.id, cell),
	)
	const dealing = model.pickedId === null
	return VStack(h, { gap: "2", className: CARD_CLASS })
		.attrs({ "aria-label": "Tile in hand", "aria-live": "polite" })
		.children(
			HStack(h, { gap: "2", align: "center" }).children(
				healthDot(h, node.errorRate),
				Typography(h, {
					size: "sm",
					weight: "semibold",
					truncate: true,
					className: "min-w-0 flex-1",
				}).children(node.label),
				Badge(h, { variant: "outline", size: "sm" }).children(KIND_LABEL[node.kind]),
			),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				Option.match(here, {
					onNone: () =>
						own.length === 0
							? "Calls nothing on this map. Put it on any pale cell."
							: `${onBoard} of its ${own.length} connections are on the board. Move over a pale cell.`,
					onSome: (outcome) =>
						`Here: ${outcome.roads} by road, ${outcome.rails} by rail${outcome.gain === 0 ? "" : ` · ${outcome.gain > 0 ? "+" : "−"}${Math.abs(outcome.gain)} roads overall`}`,
				}),
			),
			HStack(h, { gap: "2", align: "center", justify: "between" }).children(
				Typography(h, { size: "2xs", tone: "muted", className: "whitespace-nowrap" }).children(
					dealing ? `${model.stack.length} left in the stack` : "Click a tile to trade places",
				),
				dealing
					? Button(h, { size: "xs", variant: "outline" }, ["Place the rest for me"]).on(
							"click",
							toMessage(Message.ClickedPlaceRest()),
						)
					: Button(h, { size: "xs", variant: "outline" }, ["Put it back"]).on(
							"click",
							toMessage(Message.CancelledHold()),
						),
			),
		)
}

export const STATE_LABEL = { road: "Road", rail: "Rail", waiting: "In stack" } satisfies Record<
	LinkState,
	string
>
const STATE_RANK = { rail: 0, waiting: 1, road: 2 } satisfies Record<LinkState, number>

/** The cart or train that was clicked: what it carries, between which two services, and how the link is doing. */
const linkCard = <M>(
	h: Html.H<M>,
	toMessage: (message: Message) => M,
	board: Board,
	cells: Placements,
	link: Link,
) => {
	const state = linkState(cells, link)
	const source = board.nodesById.get(link.source)
	const produce = biomeOf(board.biomes, source?.namespace ?? "").produce.label
	const stop = (id: string) =>
		Button(h, { size: "xs", variant: "outline", className: "min-w-0" }, [
			MiddleTruncate(h, { text: labelOf(board, id), tail: 8 }),
		]).on("click", toMessage(Message.PickedNode({ nodeId: id })))
	return VStack(h, { gap: "2", className: CARD_CLASS })
		.attrs({ "aria-label": "Connection", "aria-live": "polite" })
		.children(
			HStack(h, { gap: "2", align: "center" }).children(
				healthDot(h, link.errorRate),
				Typography(h, {
					size: "sm",
					weight: "semibold",
					truncate: true,
					className: "min-w-0 flex-1",
				}).children(`${state === "rail" ? "Train" : "Cart"} of ${produce}`),
				Badge(h, { variant: state === "road" ? "secondary" : "outline", size: "sm" }).children(
					STATE_LABEL[state],
				),
			),
			Typography(h, { size: "xs", tone: "muted", numeric: true, as: "p" }).children(
				`${formatRate(link.callsPerSecond)} · ${formatErrorRate(link.errorRate)} errors · ${HEALTH_LABEL[health(link.errorRate)]}`,
			),
			HStack(h, { gap: "2", align: "center" }).children(
				stop(link.source),
				Typography(h, { size: "xs", tone: "muted" }).children("→"),
				stop(link.target),
				Button(h, { size: "xs", variant: "ghost", className: "ml-auto" }, ["Close"]).on(
					"click",
					toMessage(Message.ClosedLinkCard()),
				),
			),
		)
}

const cameraControls = <M>(h: Html.H<M>, toMessage: (message: Message) => M) => {
	const camera = (action: "reset" | "in" | "out") => toMessage(Message.ClickedCamera({ action }))

	return h.fieldset
		.class(`absolute bottom-3 left-3 flex flex-col gap-0.5 p-0.5 ${PANEL_CLASS}`)
		.attr("aria-label", "Camera controls")
		.children(
			IconButton(h, { size: "icon-xs", label: "Zoom in" }, ["+"]).on("click", camera("in")),
			IconButton(h, { size: "icon-xs", label: "Zoom out" }, ["−"]).on("click", camera("out")),
			IconButton(h, { size: "icon-xs", label: "Reset camera" }, [
				Icon(h, "ArrowRotateAnticlockwiseIcon"),
			]).on("click", camera("reset")),
		)
}

const sceneFailed = <M>(h: Html.H<M>) =>
	VStack(h, {
		gap: "2",
		align: "center",
		justify: "center",
		className: "absolute inset-0 p-8 text-center",
	}).children(
		Typography(h, { size: "sm", as: "p" }).children("3D rendering is unavailable."),
		Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
			"The 2D view shows the same services and connections. Reload to try again.",
		),
	)

const viewport = <M>(
	h: Html.H<M>,
	toMessage: (message: Message) => M,
	model: Model,
	board: Board,
	inputs: ViewInputs,
	flowing: boolean,
) => {
	const cells = placementsOf(model)
	const heldId = heldIdOf(model)
	const held = heldId === null ? undefined : board.nodesById.get(heldId)
	const poked = Option.getOrUndefined(Arr.findFirst(board.links, (link) => link.id === model.pokedLinkId))
	return h.section
		.class("relative min-h-0 flex-1 overflow-hidden bg-background")
		.attrs({ "aria-label": "Service map landscape", "data-tiles-root": "" })
		.onMount(
			WatchSceneTheme().pipe(Mount.map(({ isDark }) => toMessage(Message.ResolvedTheme({ isDark })))),
		)
		.children(
			model.isFailed
				? sceneFailed(h)
				: model.isDark === null || model.clock === null
					? h.div
					: canvas(h, toMessage, {
							model,
							board,
							selectedId: inputs.selectedId,
							flowing,
							isDark: model.isDark,
							clock: model.clock,
						}),
			Layer(h, { clip: true })
				.attr("aria-label", "Services on the map")
				.children(labels(h, toMessage, model, board, inputs.selectedId)),
			scorePanel(h, model, board, cells),
			cameraControls(h, toMessage),
			held === undefined ? [] : [tileCard(h, toMessage, model, board, cells, held)],
			held === undefined && poked !== undefined ? [linkCard(h, toMessage, board, cells, poked)] : [],
		)
}

// One line whatever the hint says: a footer that wraps when a tile is lifted would shrink the
// map under the pointer.
const footer = <M>(h: Html.H<M>, model: Model) =>
	HStack(h, {
		gap: "3",
		align: "center",
		justify: "between",
		className: "shrink-0 border-t px-4 py-2 text-3xs text-muted-foreground",
	}).children(
		Typography(h, { truncate: true, className: "min-w-0" }).children(
			heldIdOf(model) !== null
				? model.pickedId === null
					? "Click a pale cell to put the tile down · or arrow keys, then Enter"
					: "Click a pale cell or another tile · or arrow keys, then Enter · Esc puts it back"
				: model.isBuilding
					? `Click a tile to lift it, or press Enter on its name · drag to pan · right-drag to turn`
					: `Click anything · drag to pan · right-drag to turn`,
		),
		HStack(h, { gap: "3", as: "span", className: "shrink-0 whitespace-nowrap" }).children(
			Typography(h, { className: "hidden @5xl/page:inline" }).children(
				"Touching tiles share a road · the rest go by rail",
			),
			Arr.map(["healthy", "elevated", "degraded"] as const, (status) =>
				HStack(h, { gap: "1", as: "span" }).children(
					StatusDot(h, { tone: "custom" }).attr(
						"style",
						styleText({ backgroundColor: HEALTH_COLOR[status] }),
					),
					HEALTH_LABEL[status],
				),
			),
		),
	)

export interface LinkEntry {
	readonly link: Link
	readonly state: LinkState
}

/** Railways first (the ones a better layout would fix), then by traffic. */
export const sortedLinks = (cells: Placements, own: ReadonlyArray<Link>): ReadonlyArray<LinkEntry> =>
	Arr.sort(
		Arr.map(own, (link): LinkEntry => ({ link, state: linkState(cells, link) })),
		Order.combine(
			Order.mapInput(Order.Number, (entry: LinkEntry) => STATE_RANK[entry.state]),
			Order.flip(Order.mapInput(Order.Number, (entry: LinkEntry) => entry.link.callsPerSecond)),
		),
	)

/** The landscape column (Effect UI) over the parent's topology; the parent folds `Message` with `update`. */
export const TilesView = <M>(
	h: Html.H<M>,
	model: Model,
	inputs: ViewInputs,
	toMessage: (message: Message) => M,
) => {
	const board = boardOf(inputs.topology)
	const flowing = model.traffic ?? !inputs.reducedMotion
	return VStack(h, { className: "h-full min-h-0" })
		.attr("data-service-map-renderer", "tiles")
		.children(
			toolbar(h, toMessage, model, flowing),
			viewport(h, toMessage, model, board, inputs, flowing),
			footer(h, model),
		)
}
