import { formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Option, Array as Arr, Record as Rec, String as Str } from "effect"
import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { Message, type Model } from "./chart"
import { MeasureChartContainer } from "./foldkit/chart-mounts"
import { pathsTooltip } from "./paths-tooltip"
import {
	labelOf,
	layoutPaths,
	NODE_W,
	type PathLink,
	type PathsLayout,
	type PlacedNode,
	ribbon,
	toGraph,
} from "./paths-layout"
import { typographyClass } from "../ui/typography"
import { chartFrameClass, chartNoData } from "../ui/chart-frame"

// `PathsChart`. The hovered node id is the chart Model's `activeKey`; the measured box is its
// container size.

export interface PathsChartInputs {
	readonly data: ReadonlyArray<Record<string, unknown>>
	readonly className?: string | undefined
	readonly direction?: "after" | "before" | undefined
}

type H = HtmlBuilder<Message>

const TWO_LINE_H = 26
export const PATHS_COLUMN_HEADER_CLASS = "fill-muted-foreground text-2xs font-medium"
export const PATHS_HALO = {
	"paint-order": "stroke",
	stroke: "var(--card)",
	"stroke-width": "3",
	"stroke-linejoin": "round",
}
const CHAR_W = 6.6

const attrs = (h: H, entries: Readonly<Record<string, string | number>>) =>
	Arr.map(Rec.toEntries(entries), ([name, value]) => h.Attribute(name, String(value)))

export const fillOpacity = (kind: PlacedNode["kind"], lit: boolean, dim: boolean): number =>
	dim
		? 0.05
		: kind === "event"
			? lit
				? 0.65
				: 0.2
			: kind === "end"
				? lit
					? 0.3
					: 0.07
				: lit
					? 0.4
					: 0.12

export type PathsLabels = Readonly<{ truncate: (label: string) => string; showCounts: boolean }>

/** A column's header: its label and where it sits on the top edge. */
export const columnHeaderOf = (graph: PathsLayout, column: number, index: number, reverse: boolean) => {
	const last = index === graph.columns.length - 1
	const firstId = Option.getOrElse(
		Arr.findFirst(graph.nodes.keys(), (id) => Str.startsWith(`${column}:`)(id)),
		() => "",
	)
	const x = graph.nodes.get(firstId)?.x ?? 0
	const label = column === 0 ? "Anchor" : reverse ? `−${column}` : `Step ${column}`
	const atRightEdge = reverse ? column === 0 : last
	return { label, x: atRightEdge ? x + NODE_W : x, anchor: atRightEdge ? "end" : "start" }
}

const columnHeaders = (h: H, graph: PathsLayout, reverse: boolean): ReadonlyArray<Html> =>
	Arr.map(graph.columns, (column, index) => {
		const header = columnHeaderOf(graph, column, index, reverse)
		return h.text(
			[
				...attrs(h, { x: header.x, y: 10, "text-anchor": header.anchor }),
				h.Class(PATHS_COLUMN_HEADER_CLASS),
			],
			[header.label],
		)
	})

const ribbons = (h: H, graph: PathsLayout, isLit: (link: PathLink) => boolean, hover: string | null) =>
	Arr.map(graph.links, (link) => {
		const kind = graph.nodes.get(link.target)?.kind ?? "event"
		const lit = isLit(link)
		return h.path([
			h.Attribute("d", ribbon(link.x0, link.sy, link.x1, link.ty, link.h)),
			h.Class(ribbonClass(kind)),
			h.Style({
				"fill-opacity": String(fillOpacity(kind, lit, hover !== null && !lit)),
				transition: "fill-opacity 140ms ease",
			}),
		])
	})

/** Where a node's label sits, what it reads, and the hit box that takes the pointer. */
export const nodeLabelLayout = (node: PlacedNode, reverse: boolean, labels: PathsLabels) => {
	const labelLeft = reverse ? node.column !== 0 : node.column === 0
	const textX = labelLeft ? node.x + NODE_W + 6 : node.x - 6
	const showText = node.h >= 9 || node.kind !== "event"
	const twoLine = node.h >= TWO_LINE_H
	const countInline = labels.showCounts && !twoLine
	const label = labels.truncate(labelOf(node))
	const hitLabelW = showText ? (label.length + (countInline ? 7 : 0)) * CHAR_W + 6 : 0
	return {
		labelLeft,
		textX,
		textY: node.y + Math.min(node.h, 12) / 2 + 3.5,
		showText,
		twoLine,
		countInline,
		label,
		hit: {
			x: labelLeft ? node.x - 6 : node.x - 6 - hitLabelW,
			y: node.y - 2,
			width: NODE_W + 12 + hitLabelW,
			height: Math.max(node.h, 12) + 4,
		},
	}
}

const nodeGroup = (h: H, node: PlacedNode, reverse: boolean, dim: boolean, labels: PathsLabels): Html => {
	const { labelLeft, textX, textY, showText, twoLine, countInline, label, hit } = nodeLabelLayout(
		node,
		reverse,
		labels,
	)
	return h.g(
		[
			h.OnMouseEnter(Message.EnteredLegendItem({ key: node.id })),
			h.Style({ opacity: dim ? "0.45" : "1", transition: "opacity 140ms ease" }),
			h.DataAttribute("slot", "paths-node"),
		],
		[
			h.rect([
				...attrs(h, { x: node.x, y: node.y, width: NODE_W, height: node.h, rx: 2 }),
				h.Class(nodeFillClass(node.kind)),
			]),
			h.rect([...attrs(h, { ...hit, fill: "transparent" }), h.DataAttribute("slot", "paths-node-hit")]),
			...(showText
				? [
						h.text(
							[
								...attrs(h, {
									x: textX,
									y: textY,
									"text-anchor": labelLeft ? "start" : "end",
								}),
								h.Class(
									cn(
										typographyClass({ size: "2xs", weight: "medium" }),
										node.kind === "event" ? "fill-foreground" : "fill-muted-foreground",
									),
								),
								h.Style(PATHS_HALO),
							],
							[
								label,
								...(countInline || twoLine
									? [
											" ",
											h.tspan(
												[
													...attrs(h, twoLine ? { x: textX, dy: 13 } : {}),
													h.Class(
														"fill-muted-foreground text-3xs font-normal tabular-nums",
													),
												],
												[formatNumber(node.count)],
											),
										]
									: []),
							],
						),
					]
				: []),
		],
	)
}

/** How much label fits a column, and whether counts fit beside it. */
export const pathsLabels = (graph: PathsLayout | undefined, width: number): PathsLabels => {
	const columnSpan =
		graph !== undefined && graph.columns.length > 1
			? (width - NODE_W) / (graph.columns.length - 1)
			: width
	const roomChars = Math.floor((columnSpan * 0.7 - 20) / CHAR_W)
	const showCounts = roomChars >= 14
	const maxChars = Math.max(6, showCounts ? roomChars - 6 : roomChars)
	return {
		showCounts,
		truncate: (label) => (label.length > maxChars ? `${Str.slice(0, maxChars - 1)(label)}…` : label),
	}
}

/** The ribbon classes by the kind of node it flows into. */
export const ribbonClass = (kind: PlacedNode["kind"]): string =>
	cn(
		"pointer-events-none",
		kind === "event" && "fill-chart-2",
		kind === "end" && "fill-foreground",
		kind === "other" && "fill-foreground",
	)

/** A node's bar fill by kind. */
export const nodeFillClass = (kind: PlacedNode["kind"]): string =>
	cn(
		kind === "event" && "fill-chart-2",
		kind === "end" && "fill-foreground/20",
		kind === "other" && "fill-foreground/35",
	)

/** Whether a node is dimmed: something else is hovered and no lit ribbon touches it. */
export const isNodeDim = (
	node: PlacedNode,
	hover: string | null,
	links: ReadonlyArray<PathLink>,
	isLit: (link: PathLink) => boolean,
): boolean =>
	hover !== null &&
	hover !== node.id &&
	!Arr.some(links, (link) => isLit(link) && (link.source === node.id || link.target === node.id))

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, PathsChartInputs>(
	(model, inputs, h) => {
		const { nodes, links } = toGraph(inputs.data)
		const { containerWidth: width, containerHeight: height } = model
		const reverse = inputs.direction === "before"
		const graph = width > 0 && height > 0 ? layoutPaths(nodes, links, width, height, reverse) : undefined
		const foundAnchor = Arr.findFirst(nodes, (node) => node.column === 0)
		if (Option.isNone(foundAnchor) || foundAnchor.value.count <= 0) {
			return chartNoData(h, { className: inputs.className })
		}
		const anchor = foundAnchor.value
		const labels = pathsLabels(graph, width)
		const hover = Option.getOrNull(model.activeKey)
		const hoveredNode = hover === null ? undefined : graph?.nodes.get(hover)
		const isLit = (link: PathLink) => hover !== null && (link.source === hover || link.target === hover)
		return h.div(
			[
				h.Class(chartFrameClass("plot", inputs.className)),
				h.OnMount(MeasureChartContainer()),
				h.OnMouseLeave(Message.LeftChart()),
				h.DataAttribute("slot", "paths-chart"),
			],
			[
				...(graph === undefined
					? []
					: [
							h.svg(
								[
									h.Attribute("viewBox", `0 0 ${width} ${height}`),
									h.Class("block h-full w-full overflow-visible"),
								],
								[
									...columnHeaders(h, graph, reverse),
									...ribbons(h, graph, isLit, hover),
									...Arr.map([...graph.nodes.values()], (node) =>
										nodeGroup(
											h,
											node,
											reverse,
											isNodeDim(node, hover, links, isLit),
											labels,
										),
									),
								],
							),
						]),
				...(hoveredNode !== undefined && graph !== undefined
					? [pathsTooltip(h, { node: hoveredNode, anchor, graph, links, width, height, reverse })]
					: []),
			],
		)
	},
)
