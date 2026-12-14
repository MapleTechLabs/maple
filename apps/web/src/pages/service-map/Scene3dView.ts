// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { encodeJson } from "@maple/views/data/request-key"
import { FlightView } from "./FlightView"
import { liveTopology } from "./model/three/live-topology"
import { mapPalette, paperBackground } from "./model/three/palette"
import {
	connectedIds,
	type District,
	formatLatency,
	formatRate,
	health,
	HEALTH_LABEL,
} from "./model/three/spatial-layout"
import type { Edge3D, Topology3D } from "./model/three/types"
import type { WorldEntity } from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import { Mount } from "effect/ui"
import { Option, Array as Arr } from "effect"
import type * as ServiceMap from "@maple/views/service-map/map/service-map"
import * as ToggleGroupModel from "@maple/views/kit/toggle-group.helpers"
import { ToggleGroup } from "@maple/views/kit/ToggleGroup"
import { Layer } from "@maple/views/kit/Layer"
import { styleText } from "@maple/views/kit/style-text"
import { machineBadge } from "./model/badge"
import {
	COMMAND_ATTRIBUTE,
	Message,
	type Model,
	STATE_ATTRIBUTE,
	TOPOLOGY_ATTRIBUTE,
	WORLD_ATTRIBUTE,
} from "./model/scene3d"
import { MountScene3d, WatchSceneTheme } from "./SceneMounts"
import {
	type CustomLayout,
	customLayoutOf,
	type LinkLabel,
	linkLabels,
	topologyKeyOf,
} from "./model/scene-layout"
import { optimisticEntities } from "./model/factory/edits"
import { CustomizeControls, EditPanel } from "./Customize"
import { stripClass } from "@maple/views/kit/rule.helpers"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"

// The 3D viewport (Effect UI), as `page/service-map/view-scene3d`: the perspective bar, the
// paper section with the canvas wrappers, the timber sign labels, the HUD, legend and camera
// controls, and the footer. The scene Mount positions the labels each frame.

const VIEW_COPY = {
	atlas: {
		title: "Atlas",
		description: "Infrastructure, organized by namespace.",
		encoding: "Machine height · request volume",
	},
	cascade: {
		title: "Cascade",
		description: "Layers follow the longest dependency path.",
		encoding: "Layer height · dependency depth",
	},
} as const

// Labels are timber signs. Styling lives in classes because the camera rig
// rewrites inline style every frame, keeping only position and colour.
const NAIL =
	"before:absolute before:top-1/2 before:size-[2px] before:-translate-y-1/2 before:rounded-full before:bg-current after:absolute after:top-1/2 after:size-[2px] after:-translate-y-1/2 after:rounded-full after:bg-current"
const SIGN_CLASS = "items-center gap-1 rounded-sm py-px px-1.5 font-semibold shadow-raised"
const TAG_CLASS =
	"rounded-l-lg-inset rounded-r-xs border-current/50 pr-1 pl-2.5 before:absolute before:top-1/2 before:left-[3px] before:size-[3px] before:-translate-y-1/2 before:rounded-full before:border before:border-current/70 after:absolute after:bottom-full after:left-[4px] after:h-1.5 after:w-px after:bg-current/50"
const PLANK_CLASS = `rounded-xs px-2.5 py-px font-semibold before:left-[4px] after:right-[4px] ${NAIL}`

const PANEL_CLASS = "rounded-xs border border-(--map-sign-ink)/35 bg-(--map-sign) text-(--map-sign-ink)"

const LABEL = "data-scene-label"

function edgeLatency(edge: Edge3D) {
	return edge.p95LatencyMs !== undefined
		? `${formatLatency(edge.p95LatencyMs)} p95`
		: `${formatLatency(edge.avgLatencyMs)} avg · ${formatLatency(edge.maxLatencyMs)} max`
}

export type Scene3dOptions<M> = Readonly<{
	model: Model
	map: ServiceMap.Model
	/** The viewer's permissions: Customize needs `service_map:edit`. */
	grants: ReadonlyArray<Policy.Permission>
	toMessage: (message: Message) => M
}>

/** The viewport's options: a fixed topology, as the 3D lab passes it with `sample`. */
export type ViewportOptions<M> = Readonly<{
	model: Model
	topology: Topology3D
	selectedId: string | null
	reducedMotion: boolean
	sample?: boolean
	grants: ReadonlyArray<Policy.Permission>
	toMessage: (message: Message) => M
}>

type Palette = ReturnType<typeof mapPalette>

const topologies = new WeakMap<ServiceMap.Model["graph"], Topology3D>()

/** The 3D topology from the map's effective graph and its dimming, built once per graph. */
export const topologyOf = (map: ServiceMap.Model): Topology3D => {
	const known = topologies.get(map.graph)
	if (known !== undefined) return known
	const topology = liveTopology(
		map.graph.nodes,
		map.graph.edges,
		map.graph.declutter.dimmedNodeIds,
		map.graph.declutter.dimmedEdgeIds,
	)
	topologies.set(map.graph, topology)
	return topology
}

const perspectiveBar = <M>(h: Html.H<M>, { model, reducedMotion, grants, toMessage }: ViewportOptions<M>) => {
	const flowing = model.traffic ?? !reducedMotion
	if (model.flight !== null)
		return HStack(h, {
			gap: "2",
			align: "center",
			className: stripClass("head", "shrink-0 h-11"),
		}).children(
			Icon(h, "PaperPlaneIcon"),
			h.strong.class("text-xs").children("Maple Air"),
			Typography(h, { size: "2xs", tone: "muted", as: "span" }).children("Island mail route"),
		)
	return HStack(h, {
		gap: "2",
		align: "center",
		wrap: true,
		className: stripClass("head", "shrink-0"),
	}).children(
		ToggleGroup(h, {
			label: model.perspectiveGroup.label,
			values: model.perspectiveGroup.values,
			highlightedIndex: model.perspectiveGroup.highlightedIndex,
			onClick: (value, index) =>
				toMessage(
					Message.GotPerspectiveMessage({
						message: ToggleGroupModel.Message.ClickedItem({ value, index }),
					}),
				),
			onArrow: (index) =>
				toMessage(
					Message.GotPerspectiveMessage({
						message: ToggleGroupModel.Message.PressedArrowKey({ index }),
					}),
				),
			variant: "outline",
			size: "xs",
			items: [
				{
					value: "atlas",
					label: "Atlas",
					children: [Icon(h, "CubeIcon", { size: 14 }), "Atlas"],
				},
				{
					value: "cascade",
					label: "Cascade",
					children: [Icon(h, "LayersIcon", { size: 14 }), "Cascade"],
				},
			],
		}),
		h.span
			.class("ml-3 hidden text-2xs text-muted-foreground sm:block")
			.attr("title", VIEW_COPY[model.perspective].description)
			.children(VIEW_COPY[model.perspective].encoding),
		CustomizeControls(h, model, grants, toMessage),
		Button(h, { size: "sm", variant: "ghost", className: "ml-auto" }, [
			Icon(h, flowing ? "MediaPauseIcon" : "MediaPlayIcon"),
			flowing ? "Pause traffic" : "Play traffic",
		])
			.attrs({
				"aria-pressed": flowing ? "true" : "false",
				title: reducedMotion && !flowing ? "Paused for your reduced-motion setting" : undefined,
			})
			.on("click", toMessage(Message.ClickedTraffic({ isFlowing: flowing }))),
	)
}

/** The labels' inline style before the rig first places them. */
const signStyle = (palette: Palette): Record<string, string> => ({
	visibility: "hidden",
	"background-color": palette.sign,
	color: palette.signInk,
})

/** A node sign's style also carries its opacity, between visibility and colours. */
const nodeSignStyle = (palette: Palette, opacity: number): Record<string, string> => ({
	visibility: "hidden",
	opacity: String(opacity),
	"background-color": palette.sign,
	color: palette.signInk,
})

const nodeLabels = <M>(
	h: Html.H<M>,
	topology: Topology3D,
	selectedId: string | null,
	palette: Palette,
	toMessage: (message: Message) => M,
): ReadonlyArray<View.Content<M>> => {
	const related = connectedIds(topology, selectedId)
	return Arr.map(topology.nodes, (node) => {
		const badge = machineBadge(node)
		const isSelected = selectedId === node.id
		return Pressable(h, {
			isSelected,
			label: `Select ${node.label}${badge ? `, ${badge.label}` : ""}`,
			className: `pointer-events-auto absolute top-0 left-0 flex max-w-40 border font-mono text-3xs leading-normal whitespace-nowrap focus-visible:outline-2 focus-visible:outline-ring focus-visible:ring-0 ${SIGN_CLASS} ${isSelected ? "border-current" : "border-current/60 hover:border-current active:border-current"}`,
		})
			.attr("title", badge ? `${node.label} · ${badge.label}` : node.label)
			.key(node.id)
			.attr(LABEL, node.id)
			.attr(
				"style",
				styleText(
					nodeSignStyle(palette, node.dimmed || (related && !related.has(node.id)) ? 0.4 : 1),
				),
			)
			.on("click", toMessage(Message.PickedNode({ nodeId: isSelected ? null : node.id })))
			.children(
				h.span
					.class("size-1.5 shrink-0 rounded-full")
					.attr("style", styleText({ backgroundColor: `var(--map-${health(node.errorRate)})` })),
				MiddleTruncate(h, { text: node.label, tail: 10 }),
			)
	})
}

const linkTags = <M>(
	h: Html.H<M>,
	topology: Topology3D,
	links: ReadonlyArray<LinkLabel>,
	selectedId: string | null,
	palette: Palette,
	toMessage: (message: Message) => M,
): ReadonlyArray<View.Content<M>> => {
	const labelOf = (id: string) =>
		Option.getOrUndefined(
			Option.map(
				Arr.findFirst(topology.nodes, (node) => node.id === id),
				(node) => node.label,
			),
		)
	return Arr.map(
		Arr.filter(
			Arr.filter(links, (link) => !link.edge.relation),
			// Rates only for the selected service's calls: on every busy belt they bury the map.
			(link) =>
				selectedId !== null && (link.edge.source === selectedId || link.edge.target === selectedId),
		),
		(link) => {
			const rate = formatRate(link.edge.callsPerSecond, link.edge.hasSampling)
			return Pressable(h, {
				label: `Inspect connection to ${labelOf(link.edge.target)}, ${rate}`,
				className: `pointer-events-auto absolute top-0 left-0 flex cursor-pointer items-center border text-4xs leading-normal tabular-nums hover:border-current active:border-current focus-visible:outline-2 focus-visible:outline-ring focus-visible:ring-0 ${TAG_CLASS}`,
			})
				.attr(
					"title",
					`${labelOf(link.edge.source)} → ${labelOf(link.edge.target)} · ${rate} calls · ${edgeLatency(link.edge)}`,
				)
				.key(link.id)
				.attr(LABEL, link.id)
				.attr("style", styleText(signStyle(palette)))
				.on("click", toMessage(Message.PickedNode({ nodeId: link.edge.target })))
				.children(rate)
		},
	)
}

const districtPlanks = <M>(
	h: Html.H<M>,
	districts: ReadonlyArray<District>,
	perspective: string,
	palette: Palette,
): ReadonlyArray<View.Content<M>> =>
	Arr.map(districts, (district) =>
		h.span
			.class(`absolute top-0 left-0 font-mono text-4xs uppercase tracking-overline ${PLANK_CLASS}`)
			.key(`${perspective}:${district.id}`)
			.attr(LABEL, `district:${district.id}`)
			.attr(
				"style",
				styleText({ visibility: "hidden", backgroundColor: palette.trunk, color: palette.tape }),
			)
			.children(district.label),
	)

/** Two wrapper divs and the canvas: `startScene` sizes to the inner one and listens on the outer. */
const canvas = <M>(
	h: Html.H<M>,
	input: {
		topology: Topology3D
		selectedId: string | null
		model: Model
		flowing: boolean
		isDark: boolean
		reducedMotion: boolean
		entities: ReadonlyArray<WorldEntity>
	},
	toMessage: (message: Message) => M,
) =>
	h.div
		.key("scene-canvas")
		.attr(
			"style",
			styleText({
				position: "absolute",
				width: "100%",
				height: "100%",
				overflow: "hidden",
				pointerEvents: "auto",
				inset: "0px",
			}),
		)
		.children(
			h.div.attr("style", styleText({ width: "100%", height: "100%" })).children(
				h.canvas
					.attr("style", styleText({ display: "block" }))
					.attr("tabindex", "-1")
					.attr(
						"aria-label",
						input.model.flight === null ? "3D service map" : "Maple Air flight controls",
					)
					.attr(TOPOLOGY_ATTRIBUTE, encodeJson(input.topology))
					.attr(
						STATE_ATTRIBUTE,
						encodeJson({
							selectedId: input.selectedId,
							view: input.model.perspective,
							flowing: input.flowing,
							dark: input.isDark,
							editing: input.model.isEditing,
							flight: input.model.flight,
							sound: input.model.sound,
							reducedMotion: input.reducedMotion,
						}),
					)
					.attr(COMMAND_ATTRIBUTE, encodeJson(input.model.command))
					.attr(WORLD_ATTRIBUTE, encodeJson({ entities: input.entities }))
					.onMount(MountScene3d().pipe(Mount.map(toMessage))),
			),
		)

const sceneFailed = <M>(h: Html.H<M>) =>
	h.div
		.class("absolute inset-0 grid place-content-center gap-2 p-8 text-center text-sm")
		.children(
			h.p("3D rendering is unavailable."),
			Typography(h, { tone: "muted", as: "p" }).children(
				"Use the service list to inspect connections, or reload to retry.",
			),
		)

const overlays = <M>(
	h: Html.H<M>,
	isDark: boolean,
	showLabels: boolean,
	toMessage: (message: Message) => M,
): ReadonlyArray<View.Content<M>> => {
	const camera = (action: "reset" | "in" | "out") => toMessage(Message.ClickedCamera({ action }))

	// Only the camera controls sit on the map; the view's name lives in the bar, the legend below.
	return [
		h.fieldset
			.class(
				`absolute bottom-3 left-3 flex flex-col gap-0.5 p-0.5 [&_button]:text-current opacity-90 transition-opacity hover:opacity-100 active:opacity-100 focus-within:opacity-100 ${PANEL_CLASS}`,
			)
			.attr("aria-label", "Camera controls")
			.attr(LABEL, "overlay:controls")
			.children(
				IconButton(h, { size: "icon-xs", label: showLabels ? "Hide labels" : "Show labels" }, [
					Icon(h, "EyeIcon"),
				]).on("click", toMessage(Message.ClickedLabels())),
				IconButton(h, { size: "icon-xs", label: isDark ? "Switch to daylight" : "Switch to night" }, [
					Icon(h, isDark ? "SunIcon" : "MoonIcon"),
				]).on("click", toMessage(Message.ClickedLight())),
				IconButton(h, { size: "icon-xs", label: "Zoom in" }, ["+"]).on("click", camera("in")),
				IconButton(h, { size: "icon-xs", label: "Zoom out" }, ["−"]).on("click", camera("out")),
				IconButton(h, { size: "icon-xs", label: "Reset camera" }, [
					Icon(h, "ArrowRotateAnticlockwiseIcon"),
				]).on("click", camera("reset")),
			),
	]
}

/** The last `customLayoutOf`: the view renders on every message (hover, camera, belts), but the
 * layout changes only with the topology, perspective or world. */
interface LayoutCache {
	key: string
	value: CustomLayout | null
}
const layoutCache: LayoutCache = { key: "", value: null }

const cachedLayout = (
	topology: Topology3D,
	perspective: Model["perspective"],
	entities: ReadonlyArray<WorldEntity>,
): CustomLayout => {
	// Platform picks the default building, and the topology key leaves it out.
	const platforms = Arr.map(topology.nodes, (node) => [node.id, node.platform])
	const key = encodeJson([topologyKeyOf(topology), platforms, perspective, entities])
	if (layoutCache.value === null || layoutCache.key !== key) {
		layoutCache.key = key
		layoutCache.value = customLayoutOf(topology, perspective, entities)
	}
	return layoutCache.value
}

/** The 3D view: the map's `renderScene` in 3D. Labels and overlays are DOM; the scene draws behind them. */
export const Scene3dView = <M>(h: Html.H<M>, { model, map, grants, toMessage }: Scene3dOptions<M>) =>
	ViewportView(h, {
		model,
		grants,
		topology: topologyOf(map),
		selectedId: Option.getOrNull(map.selectedId),
		reducedMotion: map.reducedMotion,
		toMessage,
	})

/** The viewport over any topology. */
export const ViewportView = <M>(h: Html.H<M>, options: ViewportOptions<M>) => {
	const { model, topology, selectedId, toMessage } = options
	const isDark = model.night ?? model.isDark ?? true
	const mode = isDark ? "night" : "day"
	const palette = {
		...mapPalette(isDark),
		sign: `var(--map-${mode}-sign)`,
		signInk: `var(--map-${mode}-signink)`,
		paper: `var(--map-${mode}-paper)`,
		dots: `var(--map-${mode}-dots)`,
		trunk: `var(--map-${mode}-trunk)`,
		tape: `var(--map-${mode}-tape)`,
	}
	const flowing = model.traffic ?? !options.reducedMotion
	const entities = Arr.map(optimisticEntities(model.world.value), ({ entity }) => entity)
	const custom = cachedLayout(topology, model.perspective, entities)
	const layout = custom.layout
	const related = connectedIds(topology, selectedId)
	const background = paperBackground(palette)
	const isWorldPending = model.worldState === "idle" || model.worldState === "loading"
	const scene = model.isFailed
		? sceneFailed(h)
		: // The canvas waits for the saved world, so buildings never jump from the automatic layout.
			model.isDark === null || isWorldPending
			? h.div
			: canvas(
					h,
					{
						topology,
						selectedId,
						model,
						flowing,
						isDark,
						entities,
						reducedMotion: options.reducedMotion,
					},
					toMessage,
				)
	return VStack(h, { className: "h-full min-h-0" })
		.attr("data-service-map-renderer", "3d")
		.onMount(WatchSceneTheme().pipe(Mount.map(toMessage)))
		.children(
			perspectiveBar(h, options),
			h.section
				.class("relative min-h-0 flex-1 overflow-hidden")
				.attrs({
					"aria-label": `${VIEW_COPY[model.perspective].title} 3D service map`,
					"data-scene-root": "",
				})
				.attr(
					"style",
					styleText({
						backgroundColor: background.backgroundColor,
						backgroundImage: background.backgroundImage,
						backgroundSize: background.backgroundSize,
						"--map-sign": palette.sign,
						"--map-sign-ink": palette.signInk,
					}),
				)
				.children(
					scene,
					Layer(h).attrs({
						"aria-hidden": "true",
						style: styleText({
							"background-image": `radial-gradient(ellipse at center, transparent 63%, color-mix(in srgb, ${palette.paper} 27%, transparent) 100%)`,
						}),
					}),
					Layer(h, { clip: true })
						.attr("data-labels", model.showLabels ? "shown" : "hidden")
						.attr("aria-label", "Map nodes")
						.children(
							isWorldPending || model.flight !== null
								? []
								: [
										...nodeLabels(h, topology, selectedId, palette, toMessage),
										...linkTags(
											h,
											topology,
											linkLabels(topology, layout),
											selectedId,
											palette,
											toMessage,
										),
										...districtPlanks(h, layout.districts, model.perspective, palette),
									],
						),
					model.flight === null
						? overlays(h, isDark, model.showLabels, toMessage)
						: FlightView(h, model, toMessage),
					model.flight === null &&
						!model.isEditing &&
						!model.isFailed &&
						!isWorldPending &&
						topology.nodes.length > 0
						? Arr.map(
								[
									["seaplane", "Board the seaplane"],
									["lighthouse", "Toggle the lighthouse"],
									["sailboat", "Signal from the sailboat"],
									["campfire", "Stoke the campfire"],
								] as const,
								([id, label]) =>
									Pressable(h, { className: "island-spot", label }).attr("data-island", id),
							)
						: null,
					EditPanel(h, {
						model,
						topology,
						selectedId,
						custom,
						className: PANEL_CLASS,
						toMessage,
					}),
				),
			HStack(h, {
				gap: "2",
				align: "center",
				justify: "between",
				wrap: true,
				className: "shrink-0 border-t px-4 py-2 text-3xs text-muted-foreground",
			}).children(
				h.span(
					model.flight !== null
						? "Steer with WASD, arrows or touch · Esc to pause"
						: model.isEditing
							? "Drag a building to move it · drag the ground to pan"
							: "Drag to pan · scroll to zoom",
				),
				model.flight !== null
					? h.span("Quick pickups multiply your score")
					: HStack(h, { gap: "3", wrap: true, as: "span" }).children(
							h.span(
								selectedId
									? `${related?.size ?? 0} connected nodes · click the canvas to clear`
									: options.sample === true
										? "Crates · calls / Logs · queues / Sap · databases / Mail · external"
										: "Rates over this window · ~ sampled estimate",
							),
							Arr.map(["healthy", "elevated", "degraded"] as const, (status) =>
								HStack(h, { gap: "1", as: "span" }).children(
									StatusDot(h, { tone: "custom" }).attr(
										"style",
										styleText({
											backgroundColor: `var(--map-${status})`,
										}),
									),
									HEALTH_LABEL[status],
								),
							),
						),
			),
		)
}
