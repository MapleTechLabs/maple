import { Array as Arr, Order } from "effect"
import type { SpatialLayout } from "./spatial-layout"
import type { RoutingTopology } from "./factory-routing"

/** Only search the centre lines and the aisles between buildings. A hand
 * edit many cells away doesn't make a correspondingly enormous grid. */
function lanes(centres: number[]) {
	const lines = Arr.sort([...new Set(centres)], Order.Number)
	const result: number[] = []
	for (const [i, p] of lines.entries()) {
		const next = lines[i + 1]
		if (i === 0) result.push(p - 2.1)
		result.push(p)
		if (next === undefined) result.push(p + 2.1)
		else if (next - p > 5.85) result.push(p + 2.1, next - 2.1)
		else if (next - p >= 3.55) result.push((next + p) / 2)
	}
	return result
}

type Edge = RoutingTopology["edges"][number]
export interface Stop {
	id: number
	x: number
	z: number
	y: number
	neighbours: Set<Stop>
	traffic: Map<Stop, Edge>
	owner?: string
	turn: boolean
	fringe: number
}

interface Visit {
	stop: Stop
	previous: Visit | null
	cost: number
	score: number
}

/** A sorted frontier, lowest estimated cost at the end. */
function enqueue(frontier: Visit[], visit: Visit) {
	let lo = 0,
		hi = frontier.length
	while (lo < hi) {
		const mid = (lo + hi) >>> 1
		if ((frontier[mid]?.score ?? 0) > visit.score) lo = mid + 1
		else hi = mid
	}
	frontier.splice(lo, 0, visit)
}

export function aisleGrid({ positions, districts }: SpatialLayout) {
	const nodes = Array.from(positions)
	const xs = lanes(Arr.map(nodes, ([, [x]]) => x))
	const zs = lanes(Arr.map(nodes, ([, [, , z]]) => z))
	// Cascade's columns are stepped platforms. Keep a shared deck at the
	// same elevation no matter which pair of services travels along it.
	const heights = new Map(Arr.map(nodes, ([, [x, y]]) => [x, y] as const))
	const floor = (x: number) => {
		let y = 0
		heights.forEach((height, cx) => {
			if (Math.abs(x - cx) <= 2.65) y = Math.max(y, height)
		})
		return y + 0.15
	}
	const stops = new Map<number, Stop>()
	const columns = xs.length
	const levels = Arr.map(xs, floor)
	const at = (id: number) => {
		let stop = stops.get(id)
		if (!stop) {
			const i = id % columns
			stop = {
				id,
				fringe: Arr.reduce(districts, 4, (min, d) =>
					Math.min(
						min,
						Math.max(
							0,
							Math.abs((xs[i] ?? 0) - d.position[0]) - d.width / 2 - 1.6,
							Math.abs((zs[Math.floor(id / columns)] ?? 0) - d.position[2]) - d.depth / 2 - 1.6,
						),
					),
				),
				x: xs[i] ?? 0,
				z: zs[Math.floor(id / columns)] ?? 0,
				y: levels[i] ?? 0,
				turn: false,
				neighbours: new Set(),
				traffic: new Map(),
			}
			stops.set(id, stop)
		}
		return stop
	}
	const centres = new Map<string, number>()
	for (const [name, [x, , z]] of nodes) {
		const col = xs.indexOf(x),
			row = zs.indexOf(z)
		centres.set(name, row * columns + col)
		// Reserve the whole pad, including room for the rails and elbows.
		for (const [i, cx] of xs.entries()) {
			if (Math.abs(cx - x) >= 1.76) continue
			for (const [j, cz] of zs.entries()) {
				if (Math.abs(cz - z) < 1.76) at(j * columns + i).owner = name
			}
		}
	}

	const path = (edge: Edge) => {
		const start = centres.get(edge.source),
			end = centres.get(edge.target)
		if (start === undefined || end === undefined) return []
		const a = at(start),
			b = at(end)
		if (start === end) return [a, at(start + 1), at(start + 1 + columns), at(start + columns), a]
		const frontier: Visit[] = [{ stop: a, previous: null, cost: 0, score: 0 }]
		const costs = new Map<number, number>()

		while (frontier.length > 0) {
			const current = frontier.pop()
			if (!current) break
			const { stop, previous, cost } = current
			const id = stop.id
			if (stop === b) {
				const route: Stop[] = []
				for (let v: Visit | null = current; v !== null; v = v.previous) route.push(v.stop)
				return route.reverse()
			}
			const horizontal = previous?.stop.z === stop.z
			if (cost > (costs.get(2 * id + Number(horizontal)) ?? Infinity)) continue
			for (const offset of [1, -1, columns, -columns]) {
				const next = id + offset
				const alongX = Math.abs(offset) === 1
				if (
					next < 0 ||
					next >= columns * zs.length ||
					(alongX && Math.floor(next / columns) !== Math.floor(id / columns))
				)
					continue
				const to = at(next)
				if (to === previous?.stop || to === a) continue
				if (to.owner !== undefined && to.owner !== edge.source && to.owner !== edge.target) continue
				const bend = previous !== null && horizontal !== alongX
				if (bend && stop.owner !== undefined) continue
				const length = Math.abs(stop.x - to.x) + Math.abs(stop.z - to.z)
				const shared = stop.traffic.get(to)
				const related =
					shared !== undefined && (shared.source === edge.source || shared.target === edge.target)
				// Bundle common inlets/outlets. Price a crossing below sharing an
				// unrelated lane, and a head-on encounter above either.
				const rate = related ? 0.55 : to.traffic.has(stop) ? 60 : shared ? 5 : 1
				const crossing = to !== b && to.neighbours.size > 0 && !to.neighbours.has(stop)
				const distance =
					cost + length * (rate + to.fringe * 0.85) + (bend ? 1.18 : 0) + (crossing ? 2.45 : 0)
				const key = next * 2 + Number(alongX)
				if (distance >= (costs.get(key) ?? Infinity)) continue
				costs.set(key, distance)

				const remaining = Math.abs(b.x - to.x) + Math.abs(b.z - to.z)
				enqueue(frontier, {
					stop: to,
					previous: current,
					cost: distance,
					score: distance + remaining,
				})
			}
		}
		// Tightly packed custom layouts can completely enclose a service.
		// Keep it connected even if the only available path passes under a pad.
		return a.x === b.x || a.z === b.z
			? [a, b]
			: [a, at(Math.floor(start / columns) * columns + (end % columns)), b]
	}
	return (edge: Edge) => {
		const route = path(edge)
		for (const [i, stop] of route.entries()) {
			const prev = route[i - 1],
				next = route[i + 1]
			if (prev && next && prev.x !== next.x && prev.z !== next.z) stop.turn = true
			if (!next) continue
			stop.neighbours.add(next)
			next.neighbours.add(stop)
			stop.traffic.set(next, edge)
		}
		return route
	}
}
