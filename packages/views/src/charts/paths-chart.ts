import { floor } from "@maple/math"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Option, Array as Arr, String as Str } from "effect"
import { labelOf, NODE_W, type PathLink, type PathsLayout, type PlacedNode } from "./paths-layout"

// `PathsChart`. The hovered node id is the chart Model's `activeKey`; the measured box is its
// container size.

export interface PathsChartInputs {
	readonly data: ReadonlyArray<Record<string, unknown>>
	readonly className?: string | undefined
	readonly direction?: "after" | "before" | undefined
}

const TWO_LINE_H = 26
export const PATHS_COLUMN_HEADER_CLASS = "fill-muted-foreground text-2xs font-medium"
export const PATHS_HALO = {
	"paint-order": "stroke",
	stroke: "var(--card)",
	"stroke-width": "3",
	"stroke-linejoin": "round",
}
const CHAR_W = 6.6

export const fillOpacity = (kind: PlacedNode["kind"], lit: boolean, dim: boolean): number =>
	dim
		? 0.04
		: kind === "event"
			? lit
				? 0.62
				: 0.22
			: kind === "end"
				? lit
					? 0.28
					: 0.07
				: lit
					? 0.38
					: 0.12

export type PathsLabels = Readonly<{ truncate: (label: string) => string; showCounts: boolean }>

/** A column's header: its label and where it sits on the top edge. */
export const columnHeaderOf = (graph: PathsLayout, column: number, index: number, reverse: boolean) => {
	const last = index === Num.decrement(graph.columns.length)
	const firstId = Option.getOrElse(
		Arr.findFirst(graph.nodes.keys(), (id) => Str.startsWith(`${column}:`)(id)),
		() => "",
	)
	const x = graph.nodes.get(firstId)?.x ?? 0
	const label = column === 0 ? "Anchor" : reverse ? `−${column}` : `Step ${column}`
	const atRightEdge = reverse ? column === 0 : last
	return { label, x: atRightEdge ? Num.sum(x, NODE_W) : x, anchor: atRightEdge ? "end" : "start" }
}

/** Where a node's label sits, what it reads, and the hit box that takes the pointer. */
export const nodeLabelLayout = (node: PlacedNode, reverse: boolean, labels: PathsLabels) => {
	const labelLeft = reverse ? node.column !== 0 : node.column === 0
	const textX = labelLeft ? Num.sum(Num.sum(node.x, NODE_W), 6) : Num.subtract(node.x, 6)
	const showText = node.h >= 9 || node.kind !== "event"
	const twoLine = node.h >= TWO_LINE_H
	const countInline = labels.showCounts && !twoLine
	const label = labels.truncate(labelOf(node))
	const hitLabelW = showText
		? Num.sum(Num.multiply(Num.sum(label.length, countInline ? 7 : 0), CHAR_W), 6)
		: 0
	return {
		labelLeft,
		textX,
		textY: Num.sum(Num.sum(node.y, Num.divideUnsafe(Num.ReducerMin.combine(node.h, 12), 2)), 3.5),
		showText,
		twoLine,
		countInline,
		label,
		hit: {
			x: labelLeft ? Num.subtract(node.x, 6) : Num.subtract(Num.subtract(node.x, 6), hitLabelW),
			y: Num.subtract(node.y, 2),
			width: Num.sum(Num.sum(NODE_W, 12), hitLabelW),
			height: Num.sum(Num.ReducerMax.combine(node.h, 12), 4),
		},
	}
}

/** How much label fits a column, and whether counts fit beside it. */
export const pathsLabels = (graph: PathsLayout | undefined, width: number): PathsLabels => {
	const columnSpan =
		graph !== undefined && graph.columns.length > 1
			? Num.divideUnsafe(Num.subtract(width, NODE_W), Num.decrement(graph.columns.length))
			: width
	const roomChars = floor(Num.divideUnsafe(Num.subtract(Num.multiply(columnSpan, 0.7), 20), CHAR_W))
	const showCounts = roomChars >= 14
	const maxChars = Num.ReducerMax.combine(6, showCounts ? Num.subtract(roomChars, 6) : roomChars)
	return {
		showCounts,
		truncate: (label) =>
			label.length > maxChars ? `${Str.slice(0, Num.decrement(maxChars))(label)}…` : label,
	}
}

/** The ribbon classes by the kind of node it flows into. */
export const ribbonClass = (kind: PlacedNode["kind"]): string =>
	cn(
		"pointer-events-none",
		kind === "event" && "fill-primary",
		kind === "end" && "fill-foreground",
		kind === "other" && "fill-foreground",
	)

/** A node's bar fill by kind. */
export const nodeFillClass = (kind: PlacedNode["kind"]): string =>
	cn(
		kind === "event" && "fill-primary",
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
