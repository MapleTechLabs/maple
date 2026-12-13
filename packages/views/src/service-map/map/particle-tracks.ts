import { abs, ceil, floor as mathFloor, pow } from "@maple/math"
import { Number as Num, Array as Arr } from "effect"
import { trafficAccent } from "./edge"
import type { XY } from "../xyflow/geometry"
import { codeUnitAt } from "@maple/strings"

export const MAX_TOTAL_PARTICLES = 400
export const PACKET_SPEED = 35
const PACKET_LENGTH = 4
export const TAIL_OFFSET = 4.5
const TAIL_LENGTH = Num.sum(PACKET_LENGTH, TAIL_OFFSET)

export interface EdgeParticleSpec {
	readonly id: string
	readonly path: string
	readonly sourceColor: string
	readonly callsPerSecond: number
}

// At full density the rounded ends of neighboring packets still have 7px of air.
// Use a common scale for all routes, with a floor so a quiet map stays quiet.
const packetSpacing = (rate: number, peak: number) =>
	Num.ReducerMin.combine(180, Num.multiply(18, pow(Num.divideUnsafe(peak, rate), 0.94)))

const peakRate = (specs: ReadonlyArray<{ callsPerSecond: number }>) =>
	Arr.reduce(specs, 40, (max, spec) => Num.ReducerMax.combine(max, spec.callsPerSecond))

/** Global particle budget by call rate, largest-remainder rounding. */
export const allocateParticleBudget = (
	specs: ReadonlyArray<{ id: string; callsPerSecond: number; length: number }>,
	maxTotal = MAX_TOTAL_PARTICLES,
	peak = peakRate(specs),
) => {
	const desired = Arr.map(
		specs,
		(spec) =>
			[
				spec.id,
				spec.callsPerSecond <= 0 || spec.length < 32
					? 0
					: ceil(Num.divideUnsafe(spec.length, packetSpacing(spec.callsPerSecond, peak))),
			] as const,
	)
	const totalDesired = Arr.reduce(desired, 0, (sum, [, d]) => Num.sum(sum, d))
	const result = new Map<string, number>()
	if (totalDesired <= maxTotal || totalDesired === 0) {
		for (const [id, d] of desired) result.set(id, d)
		return result
	}
	const scale = Num.divideUnsafe(maxTotal, totalDesired)
	const remainders: Array<[string, number]> = []
	let used = 0
	for (const [id, d] of desired) {
		if (d === 0) {
			result.set(id, 0)
			continue
		}
		const ideal = Num.multiply(d, scale)
		const floor = mathFloor(ideal)
		result.set(id, floor)
		used = Num.sum(used, floor)
		remainders.push([id, Num.subtract(ideal, floor)])
	}
	remainders.sort((a, b) => Num.subtract(b[1], a[1]))
	let remaining = Num.subtract(maxTotal, used)
	for (const [id] of remainders) {
		if (remaining <= 0) break
		result.set(id, Num.increment(result.get(id) ?? 0))
		remaining = Num.decrement(remaining)
	}
	return result
}

interface Route {
	readonly start: XY
	readonly end: XY
	readonly length: number
	readonly line: Path2D
	readonly minX: number
	readonly minY: number
	readonly maxX: number
	readonly maxY: number
}

export interface Track extends Route {
	readonly id: string
	readonly spacing: number
	readonly sourceColor: string
	readonly headColor: string
	readonly dash: number[]
	readonly tail: number[]
	phase: number
}

const hash01 = (value: string): number => {
	let h = 0
	for (let i = 0; i < value.length; i = Num.increment(i))
		h = Num.sum(Num.multiply(h, 31), codeUnitAt(value, i)) | 0
	return Num.divideUnsafe(Num.remainder(abs(h), 1000), 1000)
}

/** Sample bounds once for viewport culling. Detached SVG paths have no layout box. */
const measure = (path: string): Route => {
	const element = document.createElementNS("http://www.w3.org/2000/svg", "path")
	element.setAttribute("d", path)
	const length = element.getTotalLength()
	const segments = Num.ReducerMin.combine(80, Num.ReducerMax.combine(2, ceil(Num.divideUnsafe(length, 32))))
	let minX = Number.POSITIVE_INFINITY
	let minY = Number.POSITIVE_INFINITY
	let maxX = Number.NEGATIVE_INFINITY
	let maxY = Number.NEGATIVE_INFINITY
	for (let index = 0; index <= segments; index = Num.increment(index)) {
		const point = element.getPointAtLength(Num.multiply(Num.divideUnsafe(index, segments), length))
		minX = Num.ReducerMin.combine(minX, point.x)
		minY = Num.ReducerMin.combine(minY, point.y)
		maxX = Num.ReducerMax.combine(maxX, point.x)
		maxY = Num.ReducerMax.combine(maxY, point.y)
	}
	return {
		line: new Path2D(path),
		start: element.getPointAtLength(0),
		end: element.getPointAtLength(length),
		length,
		minX,
		minY,
		maxX,
		maxY,
	}
}

export type PathCache = Map<string, Route>

export const compileTracks = (
	specs: ReadonlyArray<EdgeParticleSpec>,
	cache: PathCache = new Map(),
	phases: ReadonlyMap<string, number> = new Map(),
	foreground = "currentColor",
): ReadonlyArray<Track> => {
	const livePaths = new Set<string>()
	const routes = Arr.flatMap(specs, ({ id, path, callsPerSecond, sourceColor }) => {
		if (callsPerSecond <= 0 || !path) return []
		livePaths.add(path)
		const route = cache.get(path) ?? measure(path)
		cache.set(path, route)
		return [{ id, callsPerSecond, sourceColor, length: route.length, route }]
	})
	for (const path of cache.keys()) if (!livePaths.has(path)) cache.delete(path)
	const peak = peakRate(routes)
	const budget = allocateParticleBudget(routes, MAX_TOTAL_PARTICLES, peak)
	return Arr.flatMap(routes, ({ id, route, callsPerSecond, sourceColor }) => {
		const count = budget.get(id) ?? 0
		if (count === 0) return []
		// Preserve density across different lengths unless the global budget is exhausted.
		const spacing = Num.ReducerMax.combine(
			packetSpacing(callsPerSecond, peak),
			Num.divideUnsafe(route.length, count),
		)
		return [
			{
				...route,
				id,
				spacing,
				sourceColor,
				headColor: trafficAccent(sourceColor, foreground),
				dash: [PACKET_LENGTH, Num.subtract(spacing, PACKET_LENGTH)],
				tail: [TAIL_LENGTH, Num.subtract(spacing, TAIL_LENGTH)],
				phase: phases.get(id) ?? hash01(id),
			},
		]
	})
}
