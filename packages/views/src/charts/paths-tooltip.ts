import { formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { badge, separator } from "../ui/display"
import { eyebrow } from "../ui/eyebrow"
import { icon } from "../ui/icon"
import type { Message } from "./chart"
import {
	labelOf,
	NODE_W,
	type PathLink,
	type PathNode,
	type PathsLayout,
	type PlacedNode,
} from "./paths-layout"
import { typography } from "../ui/typography"
import { swatch } from "../ui/swatch"
import { Array as Arr, Order } from "effect"
import { hstack } from "../ui/stack"

// The hover card of `PathsChart`: who reached the node, and the top three flows into it.

const TIP_W = 250

type H = HtmlBuilder<Message>

export type PathsTooltipInputs = Readonly<{
	node: PlacedNode
	anchor: PathNode
	graph: PathsLayout
	links: ReadonlyArray<PathLink>
	width: number
	height: number
	reverse: boolean
}>

/** The top three flows into the node: where from, how many, and their share of the node. */
export const cameFromRows = (inputs: PathsTooltipInputs) => {
	const { node, graph, links } = inputs
	return Arr.map(
		Arr.sort(
			Arr.filter(links, (link) => link.target === node.id),
			Order.flip(Order.mapInput(Order.Number, (link: { readonly count: number }) => link.count)),
		).slice(0, 3),
		(link) => {
			const from = graph.nodes.get(link.source)
			return {
				link,
				from: from === undefined ? "" : labelOf(from),
				share: node.count > 0 ? link.count / node.count : 0,
			}
		},
	)
}

/** The card's place beside the node, held inside the chart. */
export const pathsTooltipPlacement = (inputs: PathsTooltipInputs) => ({
	left: `${Math.min(Math.max(0, inputs.node.x + NODE_W + 10), Math.max(0, inputs.width - TIP_W))}px`,
	top: `${Math.min(inputs.node.y + 4, Math.max(0, inputs.height - 96))}px`,
	width: `${TIP_W}px`,
})

/** The node's swatch fill by kind. */
export const pathsSwatchClass = (kind: PlacedNode["kind"]): string =>
	cn(
		kind === "event" && "bg-chart-2",
		kind === "end" && "bg-foreground/20",
		kind === "other" && "bg-foreground/35",
	)

/** The node's step badge. */
export const pathsStepLabel = (node: PlacedNode, reverse: boolean): string =>
	node.column === 0 ? "anchor" : reverse ? `${node.column} before` : `step ${node.column}`

const cameFrom = (h: H, inputs: PathsTooltipInputs): ReadonlyArray<Html> => {
	return [
		separator(h, "horizontal", "-mx-2.5 my-1.5 data-[orientation=horizontal]:w-auto"),
		eyebrow(h, { as: "div", className: "mb-1" }, ["Came from"]),
		...Arr.map(cameFromRows(inputs), ({ link, from, share }) =>
			h.div(
				[h.Class("my-0.5")],
				[
					hstack(h, { gap: "2", align: "center", className: "tabular-nums" }, [
						icon(h, "ArrowLeftIcon", {
							size: 10,
							className: "shrink-0 text-muted-foreground",
						}),
						h.span([h.Class("min-w-0 flex-1 truncate text-foreground-soft")], [from]),
						typography(h, { tone: "muted" }, [link.count.toLocaleString("en-US")]),
					]),
					h.div(
						[h.Class("relative mt-0.5 ml-4 h-1 rounded-sm bg-foreground/5")],
						[
							h.div([
								h.Class("absolute inset-y-0 left-0 rounded-sm bg-chart-2/70"),
								h.Style({ width: `${share * 100}%` }),
							]),
						],
					),
				],
			),
		),
	]
}

export const pathsTooltip = (h: H, inputs: PathsTooltipInputs): Html => {
	const { node, anchor, reverse } = inputs
	return h.div(
		[
			h.Class(
				"pointer-events-none absolute z-10 rounded-lg border bg-popover px-2.5 py-2 text-2xs shadow-popup",
			),
			h.Style(pathsTooltipPlacement(inputs)),
			h.DataAttribute("slot", "paths-tooltip"),
		],
		[
			hstack(h, { gap: "1.5", align: "center", shrink: true, className: "mb-1.5" }, [
				swatch(h, { className: pathsSwatchClass(node.kind) }),
				typography(h, { tone: "foreground", weight: "medium", truncate: true }, [labelOf(node)]),
				badge(h, { variant: "muted", size: "xs" }, [pathsStepLabel(node, reverse)]),
			]),
			h.div(
				[h.Class("mb-1.5 h-1.5 overflow-hidden rounded-sm bg-foreground/5")],
				[
					h.div([
						h.Class("h-full rounded-sm bg-chart-2"),
						h.Style({ width: `${Math.min(100, (node.count / anchor.count) * 100)}%` }),
					]),
				],
			),
			hstack(h, { gap: "3", align: "center", justify: "between", className: "tabular-nums" }, [
				hstack(
					h,
					{
						gap: "1.5",
						align: "center",
						as: "span",
						className: "shrink-0 whitespace-nowrap text-muted-foreground",
					},
					[icon(h, "UserIcon", { size: 12 }), node.column === 0 ? "started here" : "reached"],
				),
				hstack(h, { gap: "1.5", align: "baseline", as: "span", className: "whitespace-nowrap" }, [
					typography(h, { tone: "foreground", weight: "semibold" }, [
						node.count.toLocaleString("en-US"),
					]),
					typography(h, { size: "3xs", tone: "muted", className: "whitespace-nowrap" }, [
						`${formatPercent(node.count / anchor.count)} of anchor`,
					]),
				]),
			]),
			...(node.column > 0 ? cameFrom(h, inputs) : []),
		],
	)
}
