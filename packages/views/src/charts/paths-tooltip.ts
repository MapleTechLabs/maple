import { cn } from "@maple/ui/lib/utils"
import {
	labelOf,
	NODE_W,
	type PathLink,
	type PathNode,
	type PathsLayout,
	type PlacedNode,
} from "./paths-layout"
import { Number as Num, Array as Arr, Order } from "effect"

// The hover card of `PathsChart`: who reached the node, and the top three flows into it.

const TIP_W = 250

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
				share: node.count > 0 ? Num.divideUnsafe(link.count, node.count) : 0,
			}
		},
	)
}

/** The card's place beside the node, held inside the chart. */
export const pathsTooltipPlacement = (inputs: PathsTooltipInputs) => ({
	left: `${Num.ReducerMin.combine(Num.ReducerMax.combine(0, Num.sum(Num.sum(inputs.node.x, NODE_W), 10)), Num.ReducerMax.combine(0, Num.subtract(inputs.width, TIP_W)))}px`,
	top: `${Num.ReducerMin.combine(Num.sum(inputs.node.y, 4), Num.ReducerMax.combine(0, Num.subtract(inputs.height, 96)))}px`,
	width: `${TIP_W}px`,
})

/** The node's swatch fill by kind. */
export const pathsSwatchClass = (kind: PlacedNode["kind"]): string =>
	cn(
		kind === "event" && "bg-primary",
		kind === "end" && "bg-foreground/20",
		kind === "other" && "bg-foreground/35",
	)

/** The node's step badge. */
export const pathsStepLabel = (node: PlacedNode, reverse: boolean): string =>
	node.column === 0 ? "anchor" : reverse ? `${node.column} before` : `step ${node.column}`
