import { errorRateLevel } from "@maple/ui/lib/error-rate"
import { edgeRate, getServiceMapNodeColor } from "../graph/service-map-utils"
import { Iterable, Number as Num, Option, Schema, Array as Arr } from "effect"
import { type HandleBounds, handlePoint, type MeasuredNode, type Rect } from "../xyflow/geometry"
import { arrowBase, edgeGeometry, routingColumns, verticalLanes, labelPoint, markBend } from "./edge"
import type { EffectiveGraph, FlowNode } from "./graph"
import { rateText } from "./node-card"
import { type MiniMapNode } from "./panels"
import { type Positions, positionOf } from "./service-map"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

// The node, edge, minimap and particle layers. Each depends on the graph, layout, measurements
// and selection only, never on the camera, so the view memoizes them across pan and zoom.

export type Measured = Readonly<Record<string, MeasuredNode>>
type ColorMode = "service" | "health" | "platform"

export const nodeData = (
	graph: EffectiveGraph,
	node: FlowNode,
	selectedId: Option.Option<string>,
	colorMode: ColorMode,
) => ({
	...node.data,
	selected: Option.contains(selectedId, node.id),
	colorMode,
	dimmed: graph.declutter.dimmedNodeIds.has(node.id),
})

/** The node's handle of `type`: a plain scan, since this runs per edge on every render. */
const handleOf = (
	measured: MeasuredNode | undefined,
	type: HandleBounds["type"],
): HandleBounds | undefined => {
	if (measured === undefined) return undefined
	for (const handle of measured.handles) if (handle.type === type) return handle
	return undefined
}

/** Each drawable edge with its endpoints, in render order. */
const measuredEdges = (graph: EffectiveGraph, positions: Positions, measured: Measured) =>
	Arr.flatMap(graph.edges, (edge) => {
		const sourceMeasured = measured[edge.source]
		const targetMeasured = measured[edge.target]
		const sourceHandle = handleOf(sourceMeasured, "source")
		const targetHandle = handleOf(targetMeasured, "target")
		if (
			sourceMeasured === undefined ||
			targetMeasured === undefined ||
			sourceHandle === undefined ||
			targetHandle === undefined
		)
			return []
		const at = (id: string, m: MeasuredNode) => ({
			id,
			position: positions[id] ?? { x: 0, y: 0 },
			measured: m,
		})
		const data =
			edge.data && graph.declutter.dimmedEdgeIds.has(edge.id)
				? { ...edge.data, dimmed: true }
				: edge.data
		return [
			{
				edge: { ...edge, data },
				source: handlePoint(at(edge.source, sourceMeasured), sourceHandle),
				target: handlePoint(at(edge.target, targetMeasured), targetHandle),
			},
		]
	})

type MeasuredEdge = ReturnType<typeof measuredEdges>[number]

/** Fan links out along each card in the same order as the cards at the other end. */
const spreadPorts = (edges: ReadonlyArray<MeasuredEdge>, side: "source" | "target", measured: Measured) => {
	const other = side === "source" ? "target" : "source"
	const groups = new Map<string, Array<MeasuredEdge>>()
	for (const item of edges) {
		const id = item.edge[side]
		const group = groups.get(id)
		if (group) group.push(item)
		else groups.set(id, [item])
	}
	for (const [id, group] of groups) {
		// Adjacent cards with different heights still share a level connection.
		const only = group[0]
		if (group.length === 1 && only) {
			if (side === "target" && Math.abs(Num.subtract(only.target.y, only.source.y)) <= 12)
				only.target = { x: only.target.x, y: only.source.y }
			continue
		}
		const stride = Num.ReducerMin.combine(
			36,
			Num.divideUnsafe(
				Num.ReducerMax.combine(0, Num.subtract(measured[id]?.height ?? 0, 28)),
				Num.decrement(group.length),
			),
		)
		group.sort((a, b) => Num.subtract(a[other].y, b[other].y))
		Arr.forEach(group, (item, index) => {
			const point = item[side]
			item[side] = {
				x: point.x,
				y: Num.sum(
					point.y,
					Num.multiply(
						stride,
						Num.subtract(index, Num.divideUnsafe(Num.decrement(group.length), 2)),
					),
				),
			}
		})
	}
}

/** Index nearby cards and labels in flow coordinates. Test actual bounds within each
 * bucket so panning, grid alignment and fractional ELK positions never hide a label. */
const labelSpace = (cards: ReadonlyArray<Rect>) => {
	type Reservation = { rect: Rect; cells: Array<Set<Rect>> }
	const occupied = new Map<string, Set<Rect>>()
	const reserve = (rect: Rect, obstacle: boolean, replace?: Reservation) => {
		const { x, y, width, height } = rect
		const cells: Array<Set<Rect>> = []
		for (
			let i = Math.floor(Num.divideUnsafe(x, 128));
			i <= Math.floor(Num.divideUnsafe(Num.sum(x, width), 128));
			i = Num.increment(i)
		) {
			for (
				let j = Math.floor(Num.divideUnsafe(y, 128));
				j <= Math.floor(Num.divideUnsafe(Num.sum(y, height), 128));
				j = Num.increment(j)
			) {
				const key = `${i}:${j}`
				const cell = occupied.get(key) ?? new Set<Rect>()
				if (
					!obstacle &&
					Iterable.some(
						cell,
						(r) =>
							r !== replace?.rect &&
							x < Num.sum(r.x, r.width) &&
							Num.sum(x, width) > r.x &&
							y < Num.sum(r.y, r.height) &&
							Num.sum(y, height) > r.y,
					)
				)
					return undefined
				if (cell.size === 0) occupied.set(key, cell)
				cells.push(cell)
			}
		}
		// Commit an upgrade only when it fits without displacing another edge.
		if (replace) for (const cell of replace.cells) cell.delete(replace.rect)
		for (const cell of cells) cell.add(rect)
		return { rect, cells }
	}
	for (const card of cards) reserve(card, true)
	return {
		mark: (rect: Rect) => reserve(rect, true),
		place: (
			bends: ReturnType<typeof edgeGeometry>["bends"],
			width: number,
			height: number,
			replace?: Reservation,
		) => {
			for (const bend of bends) {
				if (Num.subtract(bend.to.x, bend.from.x) < 90) continue
				for (const flip of [false, true]) {
					const point = labelPoint(bend, flip, height)
					const reservation = reserve(
						{
							x: Num.subtract(point.x, Num.divideUnsafe(width, 2)),
							y: Num.subtract(point.y, Num.divideUnsafe(height, 2)),
							width,
							height,
						},
						false,
						replace,
					)
					if (reservation) return { point, reservation }
				}
			}
			return undefined
		},
	}
}

const routeEdges = (
	graph: EffectiveGraph,
	positions: Positions,
	measured: Measured,
	colorMode: ColorMode,
) => {
	const endpoints = new Map(
		Arr.map(
			graph.nodes,
			({ id, data }) =>
				[id, { label: data.label, color: getServiceMapNodeColor(data, colorMode) }] as const,
		),
	)
	const edges = measuredEdges(graph, positions, measured)
	spreadPorts(edges, "source", measured)
	spreadPorts(edges, "target", measured)
	const cards = Arr.flatMap(graph.nodes, (node) => {
		const size = measured[node.id]
		return size ? [{ ...positionOf(positions, node), width: size.width, height: size.height }] : []
	})
	const space = labelSpace(cards)
	const columns = routingColumns(cards)
	const lane = verticalLanes()
	const links = Arr.map(edges, (item) => {
		const end = item.edge.data?.relation === undefined ? arrowBase(item.target) : item.target
		const geometry = edgeGeometry(item.source, end, columns, lane)
		for (const bend of geometry.bends) markBend(bend, space.mark)
		return { item, geometry, rate: edgeRate(item.edge.data) }
	})
	const peak = Arr.reduce(links, 0, (max, { item, rate }) =>
		item.edge.data?.dimmed === true ? max : Num.ReducerMax.combine(max, rate),
	)
	// Reserve measured rates across the whole graph before adding any wiring.
	const rates = Arr.map(links, ({ item, geometry, rate }) => {
		const data = item.edge.data
		// Reserve the meter, gap, unit and the actual number of monospaced digits.
		const width = Num.sum(40, Num.multiply(7, rateText(rate, data?.hasSampling ?? false).length))
		const height = errorRateLevel(data?.errorRate ?? 0) === "neutral" ? 20 : 34
		const idle = data?.wiring?.status === "declaredOnly"
		const visible = !data?.dimmed && data?.relation === undefined
		const base = visible && !idle ? space.place(geometry.bends, width, height) : undefined
		return { item, geometry, rate, width, height, idle, base, wiring: visible ? data?.wiring : undefined }
	})
	return Arr.map(rates, ({ item, geometry, rate, width, height, idle, base, wiring }) => {
		// The check belongs to the measured service pair, separate from the binding link.
		const rateWidth = wiring?.status === "confirmed" ? Num.sum(width, 17) : width
		const full = wiring
			? space.place(
					geometry.bends,
					Num.ReducerMax.combine(rateWidth, 96),
					idle ? 34 : Num.sum(height, 16),
					base?.reservation,
				)
			: undefined
		// Adjacent ports can leave room for a single line between their runs.
		const inline =
			!full && wiring && !idle && height === 20
				? space.place(
						geometry.bends,
						Num.sum(rateWidth, wiring.declaration ? 76 : 56),
						height,
						base?.reservation,
					)
				: undefined
		const label = (full ?? inline ?? base)?.point
		const source = endpoints.get(item.edge.source)
		return {
			...item,
			path: geometry.path,
			rate,
			label,
			showWiring: full !== undefined || inline !== undefined,
			inline: inline !== undefined,
			sourceColor: source?.color ?? "var(--muted-foreground)",
			sourceLabel: source?.label ?? item.edge.source,
			targetLabel: endpoints.get(item.edge.target)?.label ?? item.edge.target,
			relativeRate: peak > 0 ? Num.divideUnsafe(rate, peak) : 0,
		}
	})
}

export type DrawableEdge = ReturnType<typeof routeEdges>[number]

// The SVG and animation layers share one routing pass, including during drags.
const routes = new WeakMap<
	EffectiveGraph,
	{
		positions: Positions
		measured: Measured
		colorMode: ColorMode
		edges: ReadonlyArray<DrawableEdge>
	}
>()
export const drawableEdges = (
	graph: EffectiveGraph,
	positions: Positions,
	measured: Measured,
	colorMode: ColorMode = "service",
) => {
	const previous = routes.get(graph)
	if (
		previous?.positions === positions &&
		previous.measured === measured &&
		previous.colorMode === colorMode
	)
		return previous.edges
	const edges = routeEdges(graph, positions, measured, colorMode)
	routes.set(graph, { positions, measured, colorMode, edges })
	return edges
}

/** Structural and dimmed links stay still. */
export const particleTracks = (
	graph: EffectiveGraph,
	positions: Positions,
	measured: Measured,
	colorMode: ColorMode = "service",
): string =>
	encodeJson(
		Arr.flatMap(
			drawableEdges(graph, positions, measured, colorMode),
			({ edge, path, rate, sourceColor }) =>
				rate > 0 && !edge.data?.dimmed
					? [
							{
								id: edge.id,
								path,
								callsPerSecond: rate,
								sourceColor,
							},
						]
					: [],
		),
	)

export const miniMapNodes = (
	graph: EffectiveGraph,
	positions: Positions,
	measured: Measured,
	selectedId: Option.Option<string>,
	colorMode: ColorMode,
): ReadonlyArray<MiniMapNode> =>
	Arr.flatMap(graph.nodes, (node) => {
		const size = measured[node.id]
		if (size === undefined) return []
		const { x, y } = positionOf(positions, node)
		const fill = getServiceMapNodeColor(nodeData(graph, node, selectedId, colorMode), colorMode)
		return [{ x, y, width: size.width, height: size.height, fill }]
	})
