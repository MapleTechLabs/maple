import { ceil, floor as mathFloor, sqrt } from "@maple/math"
import { errorRateLevel } from "@maple/ui/lib/error-rate"
import {
	EMPTY_VALUE,
	formatLatency as formatSharedLatency,
	formatRate as formatSharedRate,
} from "@maple/ui/lib/format"
import type { Edge3D, Node3D } from "./types"
import { computeTiers } from "./graph"
import type { Vec3 } from "./types"
import { Number as Num, Array as Arr, Option, Order, String as Str } from "effect"

export interface SpatialTopology {
	nodes: ReadonlyArray<Pick<Node3D, "id" | "namespace">>
	edges: ReadonlyArray<Pick<Edge3D, "source" | "target">>
}

export type SpatialView = "atlas" | "cascade"

type SpatialNode = SpatialTopology["nodes"][number]

const byLocale = Order.make<string>((a, b) => Str.localeCompare(b)(a))

export interface District {
	id: string
	label: string
	position: Vec3
	width: number
	depth: number
}

export interface SpatialLayout {
	positions: ReadonlyMap<string, Vec3>
	districts: ReadonlyArray<District>
}

export function spatialLayout(topology: SpatialTopology, view: SpatialView): SpatialLayout {
	const positions = new Map<string, Vec3>()
	const districts: District[] = []
	if (view === "atlas") {
		const tiers = computeTiers(topology.nodes, topology.edges)
		const namespaces = [...new Set(Arr.map(topology.nodes, (node) => node.namespace))]
		const groups = Arr.map(namespaces, (namespace) => {
			const nodes = Arr.sort(
				Arr.filter(topology.nodes, (node) => node.namespace === namespace),
				Order.combine(
					Order.mapInput(Order.Number, (node: SpatialNode) => tiers.get(node.id) ?? 0),
					Order.mapInput(byLocale, (node: SpatialNode) => node.id),
				),
			)
			const columns = Num.ReducerMax.combine(1, ceil(sqrt(nodes.length)))
			return {
				namespace,
				nodes,
				columns,
				width: Num.sum(Num.multiply(columns, 4.2), 0.7),
				depth: Num.sum(Num.multiply(ceil(Num.divideUnsafe(nodes.length, columns)), 4.2), 1.1),
				tier: Num.ReducerMin.combineAll(Arr.map(nodes, (node) => tiers.get(node.id) ?? 0)),
			}
		}).sort((a, b) => {
			const byArea = Num.subtract(Num.multiply(b.width, b.depth), Num.multiply(a.width, a.depth))
			if (byArea !== 0) return byArea
			if (a.tier !== b.tier) return Num.subtract(a.tier, b.tier)
			return Str.localeCompare(b.namespace)(a.namespace)
		})
		const gap = 2.8
		// Balance namespace stacks across columns so a large team doesn't leave
		// an entire empty row beside the smaller database / service groups.
		const columns = Array.from({ length: Num.ReducerMax.combine(1, ceil(sqrt(groups.length))) }, () => ({
			groups: [] as typeof groups,
			width: 0,
			depth: 0,
		}))
		for (const group of groups) {
			const shallowest = Arr.head(
				Arr.sort(
					columns,
					Order.mapInput(Order.Number, (candidate: { readonly depth: number }) => candidate.depth),
				),
			)
			if (Option.isNone(shallowest)) continue
			const column = shallowest.value
			column.groups.push(group)
			column.width = Num.ReducerMax.combine(column.width, group.width)
			column.depth = Num.sum(column.depth, Num.sum(group.depth, gap))
		}
		const totalDepth = Num.ReducerMax.combineAll([
			0,
			...Arr.map(columns, (column) => Num.subtract(column.depth, gap)),
		])
		let x = 0
		for (const column of columns) {
			let z = Num.divideUnsafe(Num.subtract(totalDepth, Num.subtract(column.depth, gap)), 2)
			for (const group of column.groups) {
				const cx = Num.sum(x, Num.divideUnsafe(column.width, 2)),
					cz = Num.sum(z, Num.divideUnsafe(group.depth, 2))
				Arr.forEach(group.nodes, (node, index) =>
					positions.set(node.id, [
						Num.sum(
							cx,
							Num.multiply(
								Num.subtract(
									Num.remainder(index, group.columns),
									Num.divideUnsafe(Num.decrement(group.columns), 2),
								),
								4.2,
							),
						),
						0,
						Num.sum(
							cz,
							Num.multiply(
								Num.subtract(
									mathFloor(Num.divideUnsafe(index, group.columns)),
									Num.divideUnsafe(
										Num.decrement(
											ceil(Num.divideUnsafe(group.nodes.length, group.columns)),
										),
										2,
									),
								),
								4.2,
							),
						),
					]),
				)
				districts.push({
					id: group.namespace,
					label: group.namespace,
					position: [cx, -0.16, cz],
					width: group.width,
					depth: group.depth,
				})
				z = Num.sum(z, Num.sum(group.depth, gap))
			}
			x = Num.sum(x, Num.sum(column.width, gap))
		}
	} else {
		const tiers = computeTiers(topology.nodes, topology.edges)
		const count = Num.increment(Num.ReducerMax.combineAll([0, ...tiers.values()]))
		for (let tier = 0; tier < count; tier = Num.increment(tier)) {
			const group = Arr.sort(
				Arr.filter(topology.nodes, (node) => tiers.get(node.id) === tier),
				Order.combine(
					Order.mapInput(byLocale, (node: SpatialNode) => node.namespace),
					Order.mapInput(byLocale, (node: SpatialNode) => node.id),
				),
			)
			if (group.length === 0) continue
			const x = Num.multiply(Num.subtract(tier, Num.divideUnsafe(Num.decrement(count), 2)), 5.2)
			const y = Num.multiply(Num.subtract(Num.decrement(count), tier), 0.75)
			Arr.forEach(group, (node, index) =>
				positions.set(node.id, [
					x,
					y,
					Num.multiply(Num.subtract(index, Num.divideUnsafe(Num.decrement(group.length), 2)), 4.3),
				]),
			)
			districts.push({
				id: `tier-${tier}`,
				label: tier === 0 ? "entry" : `depth ${tier}`,
				position: [x, Num.subtract(y, 0.16), 0],
				width: 4.3,
				depth: Num.sum(Num.multiply(group.length, 4.3), 0.7),
			})
		}
	}
	if (districts.length > 0) {
		const cx = Num.divideUnsafe(
			Num.sum(
				Num.ReducerMin.combineAll(
					Arr.map(districts, (d) => Num.subtract(d.position[0], Num.divideUnsafe(d.width, 2))),
				),
				Num.ReducerMax.combineAll(
					Arr.map(districts, (d) => Num.sum(d.position[0], Num.divideUnsafe(d.width, 2))),
				),
			),
			2,
		)
		const cz = Num.divideUnsafe(
			Num.sum(
				Num.ReducerMin.combineAll(
					Arr.map(districts, (d) => Num.subtract(d.position[2], Num.divideUnsafe(d.depth, 2))),
				),
				Num.ReducerMax.combineAll(
					Arr.map(districts, (d) => Num.sum(d.position[2], Num.divideUnsafe(d.depth, 2))),
				),
			),
			2,
		)
		for (const [id, position] of positions)
			positions.set(id, [Num.subtract(position[0], cx), position[1], Num.subtract(position[2], cz)])
		for (const district of districts)
			district.position = [
				Num.subtract(district.position[0], cx),
				district.position[1],
				Num.subtract(district.position[2], cz),
			]
	}
	return { positions, districts }
}

// Shared thresholds (`@maple/ui/lib/error-rate`); the 3D scene keeps its own hex palette.
const HEALTH_BY_LEVEL = { crit: "degraded", warn: "elevated", neutral: "healthy" } as const

export const health = (rate: number) => HEALTH_BY_LEVEL[errorRateLevel(rate)]

export const HEALTH_COLOR = { healthy: "#2f8f83", elevated: "#d9a21b", degraded: "#c8553d" } as const

/** The words the 2D map's legend uses for the same three levels, so both maps read alike. */
export const HEALTH_LABEL = { healthy: "Healthy", elevated: "Degraded", degraded: "Error" } as const

/** The shared rate format, plus the 3D labels' "/s" suffix, "~" estimate mark and "<0.1" floor. */
export const formatRate = (rate: number, estimated = false) =>
	`${estimated ? "~" : ""}${rate > 0 && rate < 0.1 ? "<0.1" : formatSharedRate(rate)}/s`

/** The shared latency format, tolerating the optional latencies of 3D edges. */
export const formatLatency = (ms: number | undefined) =>
	ms === undefined ? EMPTY_VALUE : formatSharedLatency(ms)

export function connectedIds(
	topology: SpatialTopology,
	selectedId: string | null,
): ReadonlySet<string> | null {
	if (!selectedId) return null
	const ids = new Set([selectedId])
	for (const edge of topology.edges) {
		if (edge.source === selectedId || edge.target === selectedId) {
			ids.add(edge.source)
			ids.add(edge.target)
		}
	}
	return ids
}
