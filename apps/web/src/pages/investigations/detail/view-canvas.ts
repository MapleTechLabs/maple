import type { V2Investigation } from "@maple/domain/http/v2"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { ActionKind } from "@maple/web-data/investigations/action-target"
import {
	ACTION_WIDTH,
	type ActionNodeData,
	type FlowGlyph,
	type PendingVerdictNodeData,
	type ProvenanceEdge,
	type ProvenanceGraph,
	type ProvenanceNode,
	SPINE_WIDTH,
	type SpineNodeData,
} from "@maple/web-data/investigations/provenance-graph"
import { getSmoothStepPath, Position } from "@xyflow/system"
import { Number as Num, Option, Array as Arr, String as Str } from "effect"
import { DEFAULT_GESTURES } from "@maple/views/service-map/xyflow/attach"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import {
	EdgesLayer,
	FlowCanvas,
	FlowEdge,
	FlowHandle,
	FlowNode,
	NodesLayer,
} from "@maple/views/kit/flow/FlowCanvas"
import type { IconName } from "@maple/views/kit/Icon"
import { Mount, UiSchema } from "effect/ui"
import { Schema } from "effect"
import { clickStream, NODE_LINK_ATTRIBUTE, nodeLinkClick } from "../clicks"
import { ElapsedClock } from "./ElapsedClock"
import { CONTROL_GUTTER, fitScale, graphOf, HEADING_GUTTER } from "./graph"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { RelativeTime } from "../../../kit/RelativeTime"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { Skeleton, SkeletonMeter } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

/** What the canvas tells its page: a node's action, a canvas gesture, a node link, a re-fit. */
export const ProvenanceFields = {
	ClickedAction: { index: Schema.Number },
	/** A link inside a canvas node: the node's own click must not also open the action panel. */
	ClickedNodeLink: { href: Schema.String },
	GotCanvasMessage: { message: Canvas.Message },
	ClickedPlaceGraph: {},
} as const

export const ProvenanceMessage = UiSchema.TaggedEnum(ProvenanceFields)
export type ProvenanceMessage = typeof ProvenanceMessage.Type
const Message = ProvenanceMessage

/** The canvas draws into any page whose messages include its own. */
type H<M> = Html.H<M | ProvenanceMessage>

/** Routes a plain click on a node link in place; others open natively. Never the card's click. */
export const MountNodeLinks = Mount.makeStream("MountInvestigationNodeLinks", {}, (element: Element) =>
	clickStream<ProvenanceMessage>(element, true, (event, emit) => {
		const link = nodeLinkClick({
			button: event.button,
			metaKey: event.metaKey,
			ctrlKey: event.ctrlKey,
			shiftKey: event.shiftKey,
			altKey: event.altKey,
			defaultPrevented: event.defaultPrevented,
			target: event.target instanceof Element ? event.target : null,
		})
		if (link === null) return
		event.stopPropagation()
		if (!link.isPlain) return
		event.preventDefault()
		emit(Message.ClickedNodeLink({ href: link.href }))
	}),
)

const GLYPH = {
	issue: "CircleWarningIcon",
	check: "RadioCheckedIcon",
	incident: "BellIcon",
	investigation: "MagnifierIcon",
	verdict: "CircleCheckIcon",
} as const satisfies Record<FlowGlyph, IconName>

export const ACTION_GLYPH = {
	rollback: { icon: "RocketIcon", label: "Deploy or rollback" },
	alert: { icon: "BellIcon", label: "Alerting" },
	dashboard: { icon: "ChartBarIcon", label: "Dashboard" },
	traces: { icon: "PulseIcon", label: "Traces" },
	logs: { icon: "FileIcon", label: "Logs" },
	issue: { icon: "CircleWarningIcon", label: "Error issue" },
	config: { icon: "SlidersIcon", label: "Configuration" },
	code: { icon: "CodeIcon", label: "Code change" },
	service: { icon: "ServerIcon", label: "Service setup" },
	task: { icon: "BoltIcon", label: "Action" },
} as const satisfies Record<ActionKind, { icon: IconName; label: string }>

const HANDLE = "!size-0 !min-h-0 !min-w-0 !border-0 !bg-transparent"

const ports = <M>(h: H<M>, id: string): ReadonlyArray<View.Content<M | ProvenanceMessage>> => [
	FlowHandle(h, id, "target", "left", HANDLE),
	FlowHandle(h, id, "source", "right", HANDLE),
]

/** A short amber sweep; `edge` pins it to the card's bottom edge. */
const liveBar = <M>(h: H<M>, isEdge: boolean) =>
	h.span
		.class(
			cn(
				"overflow-hidden bg-primary-a3",
				isEdge
					? "absolute inset-x-0 bottom-0 h-[3px]"
					: "relative block h-[3px] w-full shrink-0 rounded-full",
			),
		)
		.attr("aria-hidden", "true")
		.children(
			h.span.class(
				cn(
					"provenance-progress-fill absolute inset-y-0 w-2/5 bg-primary",
					isEdge ? null : "rounded-full",
				),
			),
		)

type Clock = Readonly<{ nowMs: number; timeZone: string }>

const spineNode = <M>(
	h: H<M>,
	id: string,
	data: SpineNodeData,
	clock: Clock,
): ReadonlyArray<View.Content<M | ProvenanceMessage>> => {
	const isCurrent = data.current === true
	const body = [
		HStack(h, { gap: "1.5" }).children(
			HStack(h, {
				as: "span",
				justify: "center",
				className: cn(
					"relative size-5.5 shrink-0 rounded-sm",
					isCurrent ? "bg-primary text-primary-foreground" : "bg-muted",
					data.lifted === true && !isCurrent ? "bg-background" : null,
				),
			}).children(
				Icon(h, GLYPH[data.glyph], {
					size: 14,
					className: cn(
						"relative",
						isCurrent ? null : data.glyph === "verdict" ? TONE_TEXT.info : TONE_TEXT.crit,
					),
				}),
			),
			Eyebrow(
				h,
				{
					tone: isCurrent ? "primary" : "muted",
					className: "min-w-0 flex-1 truncate",
				},
				[data.eyebrow],
			),
		),
		Typography(h, {
			as: "p",
			mono: true,
			size: isCurrent ? "sm" : "xs",
			tone: "foreground",
			truncate: !/\s/.test(data.title),
			className: /\s/.test(data.title) ? "line-clamp-2 break-words leading-snug" : "leading-snug",
		})
			.attr("title", data.titleHint ?? data.title)
			.children(data.title),
		...(data.phase
			? [
					Eyebrow(h, { as: "p", size: "micro", tone: "primary", className: "truncate" }, [
						data.phase,
					]).attr("title", data.phase),
				]
			: []),
		...(data.live === true ? [liveBar(h, false)] : []),
		...(data.status
			? [
					h.p.class("flex items-baseline gap-1 text-4xs leading-3").children(
						h.span
							.class(
								cn(
									"shrink-0 font-medium tracking-caption",
									TONE_TEXT[data.statusTone ?? "crit"],
								),
							)
							.children(data.status),
						data.detail
							? [
									Typography(h, {
										tone: "muted",
										truncate: true,
										className: "min-w-0 flex-1",
									}).children(data.detail),
								]
							: [],
					),
				]
			: []),
		...(data.note
			? [
					Typography(h, {
						size: "3xs",
						tone: "muted",
						as: "p",
						className: "whitespace-pre-line leading-snug",
					}).children(data.note, isCurrent ? ["\nyou are here"] : []),
				]
			: []),
		...(data.at
			? [
					RelativeTime(h, {
						value: data.at,
						nowMs: clock.nowMs,
						timeZone: clock.timeZone,
						variant: "orDate",
						mono: true,
						className: "mt-auto pt-0.5 text-4xs leading-3 text-foreground-subtle",
					}),
				]
			: []),
	]
	const shell = cn(
		"flex size-full flex-col gap-1.5 overflow-hidden rounded-md border p-3",
		data.at ? "justify-start" : "justify-center",
		isCurrent
			? "border-primary bg-card"
			: data.lifted === true
				? "border-border bg-muted"
				: "border-border bg-card",
	)
	return [
		...ports(h, id),
		data.href
			? h.a
					.class(cn(shell, "hover:border-primary-a4 active:border-primary-a4"))
					.attrs({ href: data.href, title: data.titleHint ?? data.title })
					.attr(NODE_LINK_ATTRIBUTE, "")
					.children(body)
			: VStack(h, { className: shell }).children(body),
	]
}

/** The step after the investigation while no verdict exists. */
const pendingVerdictNode = <M>(
	h: H<M>,
	id: string,
	data: PendingVerdictNodeData,
): ReadonlyArray<View.Content<M | ProvenanceMessage>> => [
	...ports(h, id),
	VStack(h, {
		gap: "1.5",
		justify: "center",
		className: "relative size-full overflow-hidden rounded-md border border-dashed bg-background p-3",
	}).children(
		HStack(h, { gap: "1.5", align: "start" }).children(
			HStack(h, {
				align: "center",
				justify: "center",
				as: "span",
				className: "size-5.5 shrink-0 rounded-sm border border-dashed",
			}).children(Icon(h, "ClockIcon", { size: 14, className: "text-muted-foreground" })),
			Eyebrow(h, { leading: "tight", className: "min-w-0 flex-1" }, [data.word]),
		),
		data.note
			? [
					Typography(h, {
						size: "3xs",
						tone: "muted",
						as: "p",
						className: "leading-snug",
					}).children(data.note),
				]
			: [],
		VStack(h, { gap: "1", className: "pt-0.5" })
			.attr("aria-hidden", "true")
			.children(SkeletonMeter(h), SkeletonMeter(h, "half")),
		liveBar(h, true),
	),
]

/** A proposed action that has not been proposed yet. */
const actionGhostNode = <M>(h: H<M>, id: string): ReadonlyArray<View.Content<M | ProvenanceMessage>> => [
	...ports(h, id),
	HStack(h, {
		gap: "2.5",
		align: "center",
		className: "pointer-events-none size-full rounded-md border border-dashed bg-surface-faint px-3",
	})
		.attr("aria-hidden", "true")
		.children(
			VStack(h, {
				gap: "1.5",
				align: "center",
				as: "span",
				className: "w-4 shrink-0 self-start pt-3",
			}).children(
				Skeleton(h, { className: "h-1.5 w-3 rounded-full" }),
				Skeleton(h, { className: "size-3.5 rounded-sm" }),
			),
			VStack(h, { gap: "1.5", shrink: true, grow: true, className: "py-2.5" }).children(
				Skeleton(h, { className: "h-2 w-full rounded-full" }),
				Skeleton(h, { className: "h-2 w-2/3 rounded-full" }),
				Skeleton(h, { className: "h-1.5 w-16 rounded-full" }),
			),
		),
]

const openKey = (index: number) => (key: string) =>
	key === "Enter" || key === " " ? Option.some(Message.ClickedAction({ index })) : Option.none()

/** The whole card opens the action's detail; its link goes where the action is done. */
const actionNode = <M>(
	h: H<M>,
	id: string,
	data: ActionNodeData,
): ReadonlyArray<View.Content<M | ProvenanceMessage>> => {
	const glyph = ACTION_GLYPH[data.kind]
	return [
		...ports(h, id),
		HStack(h, {
			gap: "2.5",
			align: "center",
			className:
				"size-full cursor-pointer rounded-md border bg-card px-3 hover:border-primary-a4 active:border-primary-a4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
		})
			.attrs({
				role: "button",
				tabindex: "0",
				"aria-label": `Proposed action ${data.ordinal}: ${data.text}`,
			})
			.on("click", Message.ClickedAction({ index: data.index }))
			.on("keydown", ({ key }) => Option.getOrUndefined(openKey(data.index)(key)), {
				preventDefault: true,
			})
			.children(
				VStack(h, {
					gap: "1.5",
					align: "center",
					as: "span",
					className: "w-4 shrink-0 self-start pt-3",
				}).children(
					Typography(h, {
						size: "3xs",
						tone: "muted",
						numeric: true,
						className: "leading-3",
					}).children(data.ordinal),
					HStack(h, {
						align: "center",
						justify: "center",
						as: "span",
						className: "size-3.5 text-muted-foreground",
					})
						.attr("title", glyph.label)
						.children(Icon(h, glyph.icon, { size: 12 }).attr("aria-label", glyph.label)),
				),
				VStack(h, { gap: "1.5", shrink: true, grow: true, className: "py-2.5" }).children(
					Typography(h, {
						size: "xs",
						tone: "foreground",
						as: "p",
						className: "line-clamp-2 leading-snug",
					}).children(data.text),
					h.p.class(hstackClass({ gap: "1.5" })).children(
						data.target === null
							? []
							: [
									TextLink(h, {
										href: data.target.href,
										size: "caption",
										className: "shrink-0",
									})
										.attr(NODE_LINK_ATTRIBUTE, "")
										.children(data.target.label, " →"),
								],
						h.span
							.class(
								"min-w-0 flex-1 truncate text-right text-4xs tracking-caption text-foreground-subtle",
							)
							.children(data.promise),
					),
				),
			),
	]
}

export const nodeChildren = <M>(
	h: H<M>,
	node: ProvenanceNode,
	clock: Clock,
): ReadonlyArray<View.Content<M | ProvenanceMessage>> => {
	switch (node.type) {
		case "spine":
			return spineNode(h, node.id, node.data, clock)
		case "pendingVerdict":
			return pendingVerdictNode(h, node.id, node.data)
		case "actionGhost":
			return actionGhostNode(h, node.id)
		case "action":
			return actionNode(h, node.id, node.data)
		case "heading":
			return [
				Eyebrow(
					h,
					{
						size: "micro",
						tracking: "overline",
						className: "pointer-events-none block whitespace-nowrap",
					},
					[node.data.text],
				),
			]
	}
}

type Anchors = ReadonlyMap<string, ProvenanceNode>

/** The handle points: zero-size ports centred on each card's left and right edges. */
const sourceOf = (node: ProvenanceNode) => ({
	x: Num.sum(node.position.x, node.width),
	y: Num.sum(node.position.y, Num.divideUnsafe(node.height, 2)),
})
const targetOf = (node: ProvenanceNode) => ({
	x: node.position.x,
	y: Num.sum(node.position.y, Num.divideUnsafe(node.height, 2)),
})

const geometryOf = (edge: ProvenanceEdge, anchors: Anchors) => {
	const source = anchors.get(edge.source)
	const target = anchors.get(edge.target)
	if (source === undefined || target === undefined) return null
	const from = sourceOf(source)
	const to = targetOf(target)
	const [path, labelX] = getSmoothStepPath({
		sourceX: from.x,
		sourceY: from.y,
		targetX: to.x,
		targetY: to.y,
		sourcePosition: Position.Right,
		targetPosition: Position.Left,
		borderRadius: 8,
		offset: 16,
	})
	return { from, to, path, labelX }
}

/** Dashed strand and its two port dots; a live strand takes the amber. */
export const edgeView = <M>(h: H<M>, edge: ProvenanceEdge, anchors: Anchors) => {
	const geometry = geometryOf(edge, anchors)
	if (geometry === null) return null
	const isLive = edge.live === true
	const dot = isLive ? "fill-primary" : "fill-muted-foreground"
	const originRing = isLive ? "fill-background stroke-primary" : "fill-background stroke-muted-foreground"
	const toX = geometry.to.x
	const toY = geometry.to.y
	return FlowEdge(
		h,
		{
			id: edge.id,
			type: "provenance",
			source: edge.source,
			target: edge.target,
		},
		[
			h.path
				.class(
					cn(
						"react-flow__edge-path",
						isLive
							? edge.kind === "roadmap"
								? "provenance-strand-roadmap"
								: "provenance-strand"
							: null,
					),
				)
				.attrs({ d: geometry.path, fill: "none" })
				.attr(
					"style",
					styleText({
						stroke: isLive ? "var(--primary)" : "var(--muted-foreground)",
						strokeOpacity: isLive ? "0.7" : "0.45",
						strokeWidth: "1",
						strokeDasharray: edge.kind === "roadmap" ? "4, 4" : "3, 3",
					}),
				),
			h.path
				.class("react-flow__edge-interaction")
				.attrs({ d: geometry.path, fill: "none", "stroke-opacity": "0", "stroke-width": "20" }),
			// Static directional cue: hollow ring at source, filled chevron at target so direction
			// remains clear on settled strands and under `prefers-reduced-motion: reduce`.
			h.circle.class(originRing).attrs({
				cx: String(geometry.from.x),
				cy: String(geometry.from.y),
				r: "2.5",
				"stroke-width": "1.25",
			}),
			h.path.class(dot).attrs({
				d: `M ${Num.subtract(toX, 5)} ${Num.subtract(toY, 3.2)} L ${Num.sum(toX, 1.5)} ${toY} L ${Num.subtract(toX, 5)} ${Num.sum(toY, 3.2)} Z`,
			}),
		],
	)
}

/** The edge's word, parked above the midpoint of its straight run. */
export const edgeLabel = <M>(h: H<M>, edge: ProvenanceEdge, anchors: Anchors) => {
	const geometry = edge.label ? geometryOf(edge, anchors) : null
	if (geometry === null || !edge.label) return null
	return Eyebrow(
		h,
		{
			variant: "mono",
			size: "micro",
			tone: "muted",
			className: "pointer-events-none absolute z-10 whitespace-pre text-center",
		},
		[Str.replace(" ", "\n")(edge.label)],
	).attr(
		"style",
		styleText({
			transform: `translate(-50%, -100%) translate(${geometry.labelX}px, ${Num.subtract(geometry.from.y, 7)}px)`,
		}),
	)
}

const CONTROL =
	"flex size-6.5 items-center justify-center text-muted-foreground hover:text-foreground active:text-foreground"

/** The four zoom buttons: the wheel scrolls the page here. */
const controls = <M>(h: H<M>) =>
	HStack(h, {
		align: "stretch",
		className: "absolute bottom-0 left-0 divide-x rounded-sm border bg-background",
	}).children(
		HStack(h, { as: "span", className: cn(CONTROL, "cursor-default") })
			.attr("aria-hidden", "true")
			.children(Icon(h, "CursorIcon", { size: 12 })),
		Pressable(h, { label: "Zoom in", className: CONTROL })
			.on("click", Message.GotCanvasMessage({ message: Canvas.Message.ClickedZoomIn() }))
			.children(Icon(h, "PlusIcon", { size: 12 })),
		Pressable(h, { label: "Zoom out", className: CONTROL })
			.on("click", Message.GotCanvasMessage({ message: Canvas.Message.ClickedZoomOut() }))
			.children(Icon(h, "MinusIcon", { size: 12 })),
		Pressable(h, { label: "Fit the graph to the view", className: CONTROL })
			.on("click", Message.ClickedPlaceGraph())
			.children(Icon(h, "MaximizeIcon", { size: 12 })),
	)

const outlineText = (node: ProvenanceNode): string | null => {
	switch (node.type) {
		case "spine":
			return `${node.data.eyebrow}: ${node.data.title}${node.data.status ? `, ${node.data.status}` : ""}${node.data.phase ? `, ${node.data.phase}` : ""}`
		case "pendingVerdict":
			return `${node.data.word}${node.data.note ? `: ${node.data.note}` : ""}`
		case "actionGhost":
			return node.data.slot === 0 ? "Proposed actions pending" : null
		default:
			return null
	}
}

/** The same chain as a list: the keyboard and screen-reader route into the canvas. */
const outline = <M>(h: H<M>, graph: ProvenanceGraph) =>
	h.ol.class("sr-only").children(
		Arr.map(
			Arr.filter(graph.nodes, (node) => node.type !== "heading"),
			(node) =>
				h.li.key(node.id).children(
					node.type === "action"
						? [
								Pressable(h)
									.on("click", Message.ClickedAction({ index: node.data.index }))
									.children(`Proposed action ${node.data.ordinal}: ${node.data.text}`),
							]
						: Option.toArray(Option.fromNullishOr(outlineText(node))),
				),
		),
	)

const PROVENANCE_HINT = "what produced this investigation, and what it produced"

/** A running pass counts up against the page clock. */
const caption = <M>(h: H<M>, graph: ProvenanceGraph, nowMs: number) => {
	const running = graph.runningSince
	return HStack(h, { gap: "2.5" }).children(
		Eyebrow(h, {}, ["Provenance"]),
		Typography(h, { size: "xs", tone: "muted", truncate: true, className: "min-w-0 flex-1" }).children(
			PROVENANCE_HINT,
		),
		graph.caption
			? [
					HStack(h, {
						gap: "1.5",
						align: "center",
						as: "span",
						className: cn(
							"shrink-0",
							typographyClass({ size: "xs", tone: "muted", numeric: true }),
						),
					}).children(
						running === null ? [] : [StatusDot(h, { tone: "live" })],
						graph.caption,
						running === null
							? []
							: [
									ElapsedClock(h, {
										key: "provenance-elapsed",
										props: { sinceMs: running, nowMs, variant: "inline" },
									}),
								],
					),
				]
			: [],
	)
}

const PANEL = "shrink-0 gap-3.5 px-6 pb-5.5 pt-4.5"

export type ProvenanceCanvasOptions = Readonly<{
	investigation: V2Investigation
	canvas: Canvas.Model
	nowMs: number
	timeZone: string
}>

/** A chain of fewer than two cards draws nothing (or the ghost, mid-run). */
export const ProvenanceCanvas = <M>(h: H<M>, options: ProvenanceCanvasOptions) => {
	const { investigation, canvas, nowMs, timeZone } = options
	const graph = graphOf(investigation, timeZone)
	if (Arr.filter(graph.nodes, (node) => node.type !== "heading").length < 2)
		return investigation.status === "investigating" ? ProvenanceLoading(h) : null
	const anchors: Anchors = new Map(Arr.map(graph.nodes, (node) => [node.id, node]))
	const clock = { nowMs, timeZone }
	const scale = fitScale(canvas.pane.width, graph)
	return Panel(h, { tone: "faint", className: PANEL }).children(
		caption(h, graph, nowMs),
		h.div
			.class("relative w-full")
			.attr(
				"style",
				styleText({
					height: `${Num.sum(Num.sum(Num.multiply(graph.height, scale), HEADING_GUTTER), CONTROL_GUTTER)}px`,
				}),
			)
			.onMount(MountNodeLinks())
			.children(
				FlowCanvas(h, {
					model: canvas,
					toMessage: (message) => Message.GotCanvasMessage({ message }),
					ariaLabel: "Investigation provenance graph",
					gestures: {
						...DEFAULT_GESTURES,
						zoomOnScroll: false,
						zoomOnDoubleClick: false,
						preventScrolling: false,
					},
					edges: [
						EdgesLayer(h).children(
							Arr.flatMap(graph.edges, (edge) =>
								Option.toArray(Option.fromNullishOr(edgeView(h, edge, anchors))),
							),
						),
					],
					edgeLabels: Arr.flatMap(graph.edges, (edge) =>
						Option.toArray(Option.fromNullishOr(edgeLabel(h, edge, anchors))),
					),
					nodes: [
						NodesLayer(h).children(
							Arr.map(graph.nodes, (node) =>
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
				controls(h),
				outline(h, graph),
			),
	)
}

// The ghost canvas shown while the provenance graph loads.
const GUTTER = 52
const SPINE_H = 128
const SPINE_H_LIVE = 148
const ACTION_H = 76
const ACTION_GAP = 8
const HEADING_OFFSET = 20
const COLUMN_X = Arr.map([0, 1, 2, 3, 4], (index) => Num.multiply(index, Num.sum(SPINE_WIDTH, GUTTER)))
const GRAPH_W = Num.sum(Num.multiply(4, Num.sum(SPINE_WIDTH, GUTTER)), ACTION_WIDTH)
const GRAPH_H = Num.ReducerMax.combine(SPINE_H_LIVE, Num.sum(Num.multiply(ACTION_H, 2), ACTION_GAP))

type Card = Readonly<{ x: number; y: number; w: number; h: number }>

const topOf = (height: number) => Num.divideUnsafe(Num.subtract(GRAPH_H, height), 2)
const spineCard = (column: number, height: number): Card => ({
	x: COLUMN_X[column] ?? 0,
	y: topOf(height),
	w: SPINE_WIDTH,
	h: height,
})
const SPINE_A = spineCard(0, SPINE_H)
const SPINE_B = spineCard(1, SPINE_H)
const SPINE_C = spineCard(2, SPINE_H_LIVE)
const GHOST_SPINE = [SPINE_A, SPINE_B, SPINE_C]
const GHOST_VERDICT = spineCard(3, SPINE_H)
const GHOST_ACTIONS: ReadonlyArray<Card> = Arr.map([0, 1], (index) => ({
	x: COLUMN_X[4] ?? 0,
	y: Num.sum(
		topOf(Num.sum(Num.multiply(ACTION_H, 2), ACTION_GAP)),
		Num.multiply(index, Num.sum(ACTION_H, ACTION_GAP)),
	),
	w: ACTION_WIDTH,
	h: ACTION_H,
}))
const rightOf = (card: Card) => ({
	x: Num.sum(card.x, card.w),
	y: Num.sum(card.y, Num.divideUnsafe(card.h, 2)),
})
const leftOf = (card: Card) => ({ x: card.x, y: Num.sum(card.y, Num.divideUnsafe(card.h, 2)) })

const stepPath = (a: { x: number; y: number }, b: { x: number; y: number }): string => {
	if (Math.abs(Num.subtract(a.y, b.y)) < 0.5) return `M${a.x},${a.y} H${b.x}`
	const mid = Num.divideUnsafe(Num.sum(a.x, b.x), 2)
	const down = b.y > a.y ? 1 : -1
	return Arr.join(
		[
			`M${a.x},${a.y}`,
			`H${Num.subtract(mid, 8)}`,
			`Q${mid},${a.y} ${mid},${Num.sum(a.y, Num.multiply(down, 8))}`,
			`V${Num.subtract(b.y, Num.multiply(down, 8))}`,
			`Q${mid},${b.y} ${Num.sum(mid, 8)},${b.y}`,
			`H${b.x}`,
		],
		" ",
	)
}

const STRANDS = [
	{ d: stepPath(rightOf(SPINE_A), leftOf(SPINE_B)), dash: "3 3" },
	{ d: stepPath(rightOf(SPINE_B), leftOf(SPINE_C)), dash: "3 3" },
	{ d: stepPath(rightOf(SPINE_C), leftOf(GHOST_VERDICT)), dash: "3 3" },
	...Arr.map(GHOST_ACTIONS, (action) => ({
		d: stepPath(rightOf(GHOST_VERDICT), leftOf(action)),
		dash: "4 4",
	})),
]
const PORTS = [
	rightOf(SPINE_A),
	leftOf(SPINE_B),
	rightOf(SPINE_B),
	leftOf(SPINE_C),
	rightOf(SPINE_C),
	leftOf(GHOST_VERDICT),
	rightOf(GHOST_VERDICT),
	...Arr.map(GHOST_ACTIONS, leftOf),
]

const BAR = "var(--muted-foreground)"

const bar = <M>(
	h: H<M>,
	options: Readonly<{ x: number; y: number; w: number; h?: number; opacity?: number; delay?: number }>,
) => {
	const height = options.h ?? 5
	return h.rect
		.class(!(options.delay === undefined) ? "provenance-load-bar" : undefined)
		.attrs({
			x: String(options.x),
			y: String(options.y),
			width: String(options.w),
			height: String(height),
			rx: String(Num.divideUnsafe(height, 2)),
			fill: BAR,
			opacity: String(options.opacity ?? 0.2),
		})
		.attr(
			"style",
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(options.delay), (delay) =>
					styleText({ animationDelay: `${delay}s` }),
				),
			),
		)
}

const cardRect = <M>(h: H<M>, card: Card) =>
	h.rect.attrs({
		x: String(card.x),
		y: String(card.y),
		width: String(card.w),
		height: String(card.h),
		rx: "8",
		fill: "var(--card)",
		stroke: "var(--border)",
		"stroke-width": "1",
	})

const spineGhost = <M>(h: H<M>, card: Card, delay: number) =>
	h.g
		.class("provenance-load-node")
		.attr("style", styleText({ animationDelay: `${delay}s` }))
		.children(
			cardRect(h, card),
			h.rect.attrs({
				x: String(Num.sum(card.x, 12)),
				y: String(Num.sum(card.y, 10)),
				width: "22",
				height: "22",
				rx: "4",
				fill: "var(--muted)",
			}),
			bar(h, { x: Num.sum(card.x, 40), y: Num.sum(card.y, 18), w: 62, opacity: 0.28 }),
			bar(h, {
				x: Num.sum(card.x, 12),
				y: Num.sum(card.y, 44),
				w: Num.subtract(card.w, 24),
				h: 6,
				delay,
			}),
			bar(h, {
				x: Num.sum(card.x, 12),
				y: Num.sum(card.y, 58),
				w: Num.multiply(Num.subtract(card.w, 24), 0.62),
				h: 6,
				opacity: 0.16,
			}),
			bar(h, {
				x: Num.sum(card.x, 12),
				y: Num.subtract(Num.sum(card.y, card.h), 18),
				w: 44,
				opacity: 0.14,
			}),
		)

const actionGhost = <M>(h: H<M>, card: Card, delay: number) =>
	h.g
		.class("provenance-load-node")
		.attr("style", styleText({ animationDelay: `${delay}s` }))
		.children(
			cardRect(h, card),
			bar(h, { x: Num.sum(card.x, 12), y: Num.sum(card.y, 14), w: 12, opacity: 0.24 }),
			h.rect.attrs({
				x: String(Num.sum(card.x, 11)),
				y: String(Num.sum(card.y, 26)),
				width: "14",
				height: "14",
				rx: "3",
				fill: BAR,
				opacity: "0.16",
			}),
			bar(h, {
				x: Num.sum(card.x, 34),
				y: Num.sum(card.y, 18),
				w: Num.subtract(card.w, 60),
				h: 6,
				delay,
			}),
			bar(h, {
				x: Num.sum(card.x, 34),
				y: Num.sum(card.y, 32),
				w: Num.multiply(Num.subtract(card.w, 60), 0.66),
				h: 6,
				opacity: 0.16,
			}),
			bar(h, {
				x: Num.sum(card.x, 34),
				y: Num.subtract(Num.sum(card.y, card.h), 20),
				w: 56,
				opacity: 0.14,
			}),
		)

/** The chain it is about to be replaced by, drawn as a ghost. */
export const ProvenanceLoading = <M>(h: H<M>) =>
	Panel(h, { tone: "faint", className: PANEL })
		.attr("aria-busy", "true")
		.children(
			HStack(h, { gap: "2.5" }).children(
				Eyebrow(h, {}, ["Provenance"]),
				Typography(h, {
					size: "xs",
					tone: "muted",
					truncate: true,
					className: "min-w-0 flex-1",
				}).children(PROVENANCE_HINT),
				Eyebrow(h, { variant: "mono", className: "shrink-0" }, ["Mapping the chain…"]),
			),
			h.svg
				.class("h-auto w-full")
				.attrs({
					viewBox: `0 ${Num.subtract(-HEADING_OFFSET, 12)} ${GRAPH_W} ${Num.sum(Num.sum(GRAPH_H, HEADING_OFFSET), 24)}`,
					role: "img",
					"aria-label": "Loading the provenance graph",
					fill: "none",
				})
				.children(
					bar(h, {
						x: COLUMN_X[4] ?? 0,
						y: Num.subtract(-HEADING_OFFSET, 5),
						w: 128,
						opacity: 0.16,
					}),
					Arr.map(STRANDS, (strand, index) =>
						h.path
							.class("provenance-load-strand")
							.attrs({
								d: strand.d,
								stroke: "var(--muted-foreground)",
								"stroke-opacity": "0.45",
								"stroke-width": "1",
								"stroke-dasharray": strand.dash,
							})
							.attr(
								"style",
								styleText({ animationDelay: `${Num.sum(0.12, Num.multiply(index, 0.05))}s` }),
							),
					),
					Arr.map(PORTS, (port, index) =>
						h.circle
							.class("provenance-load-strand")
							.attrs({
								cx: String(port.x),
								cy: String(port.y),
								r: "2.5",
								fill: BAR,
								opacity: "0.5",
							})
							.attr(
								"style",
								styleText({ animationDelay: `${Num.sum(0.12, Num.multiply(index, 0.03))}s` }),
							),
					),
					Arr.map(GHOST_SPINE, (card, index) => spineGhost(h, card, Num.multiply(index, 0.08))),
					spineGhost(h, GHOST_VERDICT, 0.3),
					Arr.map(GHOST_ACTIONS, (card, index) =>
						actionGhost(h, card, Num.sum(0.4, Num.multiply(index, 0.07))),
					),
				),
		)
