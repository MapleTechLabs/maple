import { asFiniteNumber } from "./series/breakdown-rows"
import { Number as Num, Array as Arr, Order, String as Str } from "effect"

// The graph and layout of `PathsChart`: rows are hops, column 0 is the anchor, `''` ended and
// `$other` the folded remainder.

const OTHER = "$other"
const ENDED = ""

export type NodeKind = "event" | "other" | "end"

export interface PathNode {
	readonly id: string
	readonly column: number
	readonly name: string
	readonly count: number
	readonly kind: NodeKind
}

export interface PathLink {
	readonly source: string
	readonly target: string
	readonly count: number
}

export type PlacedNode = PathNode & { readonly x: number; readonly y: number; readonly h: number }
export type PlacedLink = PathLink & {
	readonly sy: number
	readonly ty: number
	readonly h: number
	readonly x0: number
	readonly x1: number
}

export interface PathsLayout {
	readonly nodes: ReadonlyMap<string, PlacedNode>
	readonly links: ReadonlyArray<PlacedLink>
	readonly columns: ReadonlyArray<number>
}

export const NODE_W = 10
const NODE_GAP = 10
const HEADER_H = 30
const FOOTER_H = 4

const kindOf = (name: string): NodeKind => (name === ENDED ? "end" : name === OTHER ? "other" : "event")

export const labelOf = (node: PathNode): string =>
	node.kind === "end" ? "Ended" : node.kind === "other" ? "Other" : node.name

const KIND_RANK = { event: 0, other: 1, end: 2 } satisfies Record<NodeKind, number>

/** `toGraph`: rows into nodes and links. A node's count is what arrives; the anchor's what leaves. */
export const toGraph = (
	source: ReadonlyArray<Readonly<Record<string, unknown>>>,
): { nodes: ReadonlyArray<PathNode>; links: ReadonlyArray<PathLink> } => {
	const nodes = new Map<string, PathNode>()
	const links: Array<PathLink> = []
	const nodeId = (column: number, name: string) => `${column}:${name}`
	const touch = (column: number, name: string, count: number) => {
		const id = nodeId(column, name)
		const node = nodes.get(id)
		nodes.set(
			id,
			node === undefined
				? { id, column, name, count, kind: kindOf(name) }
				: { ...node, count: Num.sum(node.count, count) },
		)
	}
	Arr.forEach(source, (row) => {
		const hop = asFiniteNumber(row.hop)
		const count = asFiniteNumber(row.count)
		if (hop < 1 || count <= 0) return
		const from = typeof row.fromNode === "string" ? row.fromNode : ""
		const to = typeof row.toNode === "string" ? row.toNode : ""
		if (hop === 1) touch(0, from, count)
		touch(hop, to, count)
		links.push({ source: nodeId(Num.decrement(hop), from), target: nodeId(hop, to), count })
	})
	return { nodes: [...nodes.values()], links }
}

/** Kind first, then the larger count, then name descending. */
const byColumnPlace: Order.Order<PathNode> = Order.combineAll([
	Order.mapInput(Order.Number, (node: PathNode) => KIND_RANK[node.kind]),
	Order.flip(Order.mapInput(Order.Number, (node: PathNode) => node.count)),
	(a: PathNode, b: PathNode) => Str.localeCompare(b.name)(a.name),
])

const placeNodes = (
	nodes: ReadonlyArray<PathNode>,
	columns: ReadonlyArray<number>,
	columnX: (column: number) => number,
	scale: number,
	nodeGap: number,
): Map<string, PlacedNode> => {
	const placed = new Map<string, PlacedNode>()
	Arr.forEach(columns, (column) => {
		const ordered = Arr.sort(
			Arr.filter(nodes, (node) => node.column === column),
			byColumnPlace,
		)
		Arr.reduce(ordered, HEADER_H, (y, node) => {
			const h = Num.ReducerMax.combine(2, Num.multiply(node.count, scale))
			placed.set(node.id, { ...node, x: columnX(column), y, h })
			return Num.sum(Num.sum(y, h), nodeGap)
		})
	})
	return placed
}

/** `layout`: columns spread across the width, nodes stacked by kind then count, ribbons offset. */
export const layoutPaths = (
	nodes: ReadonlyArray<PathNode>,
	links: ReadonlyArray<PathLink>,
	width: number,
	height: number,
	reverse: boolean,
): PathsLayout => {
	const columns = Arr.sort(new Set(Arr.map(nodes, (node) => node.column)), Order.Number)
	const columnX = (column: number): number => {
		const index = columns.indexOf(column)
		const x =
			columns.length === 1
				? 0
				: Num.divideUnsafe(
						Num.multiply(index, Num.subtract(width, NODE_W)),
						Num.decrement(columns.length),
					)
		return reverse ? Num.subtract(Num.subtract(width, NODE_W), x) : x
	}
	const inColumn = (column: number) => Arr.filter(nodes, (node) => node.column === column)
	const maxTotal = Num.ReducerMax.combineAll([
		1,
		...Arr.map(columns, (column) =>
			Arr.reduce(inColumn(column), 0, (acc, node) => Num.sum(acc, node.count)),
		),
	])
	const maxNodes = Num.ReducerMax.combineAll([1, ...Arr.map(columns, (column) => inColumn(column).length)])
	const available = Num.ReducerMax.combine(0, Num.subtract(Num.subtract(height, HEADER_H), FOOTER_H))
	const gaps = Num.ReducerMax.combine(0, Num.decrement(maxNodes))
	// Reserve at least half of the plot area for flow ribbons when a short tile holds many nodes.
	const nodeGap =
		gaps === 0 ? 0 : Num.ReducerMin.combine(NODE_GAP, Num.divideUnsafe(available, Num.multiply(2, gaps)))
	const plotH = Num.ReducerMax.combine(0, Num.subtract(available, Num.multiply(nodeGap, gaps)))
	const scale = Num.divideUnsafe(plotH, maxTotal)
	const placed = placeNodes(nodes, columns, columnX, scale, nodeGap)
	const yOf = (id: string) => placed.get(id)?.y ?? 0
	const bySourceY = Order.mapInput(Order.Number, (link: PathLink) => yOf(link.source))
	const byTargetY = Order.mapInput(Order.Number, (link: PathLink) => yOf(link.target))
	const outOffset = new Map<string, number>()
	const inOffset = new Map<string, number>()
	const withSy = Arr.map(Arr.sort(links, Order.combine(bySourceY, byTargetY)), (link) => {
		const h = Num.multiply(link.count, scale)
		const sy = Num.sum(yOf(link.source), outOffset.get(link.source) ?? 0)
		outOffset.set(link.source, Num.sum(outOffset.get(link.source) ?? 0, h))
		return { ...link, sy, h }
	})
	const laid = Arr.map(Arr.sort(withSy, Order.combine(byTargetY, bySourceY)), (link): PlacedLink => {
		const ty = Num.sum(yOf(link.target), inOffset.get(link.target) ?? 0)
		inOffset.set(link.target, Num.sum(inOffset.get(link.target) ?? 0, link.h))
		const sx = placed.get(link.source)?.x ?? 0
		const tx = placed.get(link.target)?.x ?? 0
		return { ...link, ty, x0: reverse ? sx : Num.sum(sx, NODE_W), x1: reverse ? Num.sum(tx, NODE_W) : tx }
	})
	return { nodes: placed, links: laid, columns }
}

export const ribbon = (x0: number, sy: number, x1: number, ty: number, h: number): string => {
	const cx = Num.divideUnsafe(Num.sum(x0, x1), 2)
	return `M${x0},${sy} C${cx},${sy} ${cx},${ty} ${x1},${ty} L${x1},${Num.sum(ty, h)} C${cx},${Num.sum(ty, h)} ${cx},${Num.sum(sy, h)} ${x0},${Num.sum(sy, h)} Z`
}
