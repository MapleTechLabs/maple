import { ceil, sqrt } from "@maple/math"
import * as THREE from "three"
import { Number as Num, Order, Schema, Array as Arr, String as Str } from "effect"
import { errorRateLevel } from "@maple/ui/lib/error-rate"
import type { Edge3D, Topology3D } from "./types"
import type { SpatialLayout } from "./spatial-layout"
import { aisleGrid, type Stop } from "./belt-grid"

const encodePair = Schema.encodeSync(Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])))

const encodePoints = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.Array(Schema.Number))))

export type BeltStyle = "timber" | "freight" | "sap" | "post"
export interface BeltSpan {
	key: string
	curve: THREE.CurvePath<THREE.Vector3>
	crossings: readonly THREE.Vector3[]
	inlet: boolean
	outlet: boolean
}

export interface FactoryRoute {
	style: BeltStyle
	spans: readonly BeltSpan[]
	id: string
	source: string
	target: string
	geometryKey: string
	kind: "pipe" | "conveyor"
	curve: THREE.CurvePath<THREE.Vector3>
	signPosition: THREE.Vector3
}

export interface FactoryLink extends FactoryRoute {
	edge: Edge3D
	radius: number
	prominent: boolean
}

export interface RoutingTopology {
	nodes: ReadonlyArray<Pick<Topology3D["nodes"][number], "id" | "kind">>
	edges: ReadonlyArray<Pick<Edge3D, "source" | "target">>
}

type RoutingEdge = RoutingTopology["edges"][number]

const byLocale = Order.make<string>((a, b) => Str.localeCompare(b)(a))

/** Round a Manhattan route into actual elbows, without the overshoot of a
 * free spline. All distances are physical scene units. */
export function roundedRoute(points: THREE.Vector3[], radius = 0.65) {
	const path = new THREE.CurvePath<THREE.Vector3>()
	const first = points[0],
		last = points.at(-1)
	if (first === undefined || !last) return path
	let previous = first
	for (const [i, corner] of points.entries()) {
		const next = points[Num.increment(i)]
		if (i === 0 || next === undefined) continue
		const cut = Num.ReducerMin.combineAll([
			radius,
			Num.multiply(corner.distanceTo(previous), 0.45),
			Num.multiply(corner.distanceTo(next), 0.45),
		])
		const enter = corner
			.clone()
			.lerp(previous, Num.divideUnsafe(cut, Num.ReducerMax.combine(corner.distanceTo(previous), 0.001)))
		const leave = corner
			.clone()
			.lerp(next, Num.divideUnsafe(cut, Num.ReducerMax.combine(corner.distanceTo(next), 0.001)))
		if (previous.distanceTo(enter) > 0.001) path.add(new THREE.LineCurve3(previous, enter))
		path.add(new THREE.QuadraticBezierCurve3(enter, corner, leave))
		previous = leave
	}
	path.add(new THREE.LineCurve3(previous, last))
	return path
}

const point = (stop: Stop) => new THREE.Vector3(stop.x, stop.y, stop.z)
const junction = (s: Stop) => s.neighbours.size >= 3 && s.turn && s.owner === undefined

/** Prefer an east-west overpass unless its approach would hit a building
 * or run down a Cascade terrace. Both paths see the same four neighbours. */
function overpass(s: Stop, horizontal: boolean) {
	if (s.neighbours.size !== 4 || s.turn) return false
	const clear = Arr.every(
		Array.from(s.neighbours),
		(n) => n.z !== s.z || (n.y === s.y && n.owner === undefined),
	)
	return horizontal === clear
}

function waypoints(path: Stop[]) {
	const points: THREE.Vector3[] = []
	const raised = new Set<THREE.Vector3>()
	const switches = new Set<THREE.Vector3>()
	const crossings = new Set<THREE.Vector3>()
	for (const [i, s] of path.entries()) {
		const prev = path[Num.decrement(i)],
			next = path[Num.increment(i)]
		const p = point(s)
		if (junction(s)) switches.add(p)
		else if (prev && next) {
			const horizontal = prev.z === next.z
			if (overpass(s, horizontal)) raised.add(p)
			else if ((horizontal || prev.x === next.x) && prev.y === s.y && next.y === s.y) continue
		}
		points.push(p)
	}
	const a = points[0],
		b = points[1],
		c = points.at(-2),
		d = points.at(-1)
	if (!a || !b || !c || !d) return { points: [], switches, crossings }
	const start = b.clone().sub(a).setY(0),
		end = c.clone().sub(d).setY(0)
	const factor = points.length === 2 ? 0.35 : 0.68
	a.addScaledVector(
		start.clone().normalize(),
		Num.ReducerMin.combine(1.23, Num.multiply(start.length(), factor)),
	)
	d.addScaledVector(
		end.clone().normalize(),
		Num.ReducerMin.combine(1.23, Num.multiply(end.length(), factor)),
	)
	// Adjacent crossings share a level viaduct. Build the approaches from
	// the space actually available between the turn, switch or pad and span.
	const result: THREE.Vector3[] = [a]
	for (let i = 1; i < points.length; i = Num.increment(i)) {
		const left = points[Num.decrement(i)],
			right = points[i]
		if (!left || !right) continue
		const highA = raised.has(left),
			highB = raised.has(right)
		const length = right.clone().sub(left).setY(0).length()
		if (highA !== highB && length > 1.3) {
			const low = highA ? right : left,
				high = highA ? left : right
			const shoulder = high.clone().lerp(low, Num.divideUnsafe(0.42, length))
			shoulder.y = Num.sum(shoulder.y, 0.68)
			const toe = high.clone().lerp(low, Num.ReducerMin.combine(0.9, Num.divideUnsafe(1.94, length)))
			result.push(...(highA ? [shoulder, toe] : [toe, shoulder]))
		}
		const p = highB ? right.clone().add(new THREE.Vector3(0, 0.68, 0)) : right
		if (highB) crossings.add(p)
		result.push(p)
	}
	return { points: result, switches, crossings }
}

export function factoryRoutes(topology: RoutingTopology, layout: SpatialLayout): FactoryRoute[] {
	const nodes = new Map(Arr.map(topology.nodes, (node) => [node.id, node]))
	const edges = Arr.sort(
		topology.edges,
		Order.combine(
			Order.mapInput(byLocale, (edge: RoutingEdge) => edge.source),
			Order.mapInput(byLocale, (edge: RoutingEdge) => edge.target),
		),
	)
	const route = aisleGrid(layout)
	// Reserve every aisle before deciding which turns became shared junctions.
	const paths = Arr.map(edges, (edge) => ({ edge, path: route(edge) }))
	const cache = new Map<string, BeltSpan>()
	return Arr.flatMap(paths, ({ edge, path }): FactoryRoute[] => {
		const kinds = [nodes.get(edge.source)?.kind, nodes.get(edge.target)?.kind]
		const style = kinds.includes("queue")
			? "freight"
			: kinds.includes("database")
				? "sap"
				: kinds.includes("external")
					? "post"
					: "timber"
		const { points, switches, crossings } = waypoints(path)
		if (points.length < 2) return []
		const spans: BeltSpan[] = []
		let from = 0
		for (let i = 1; i < points.length; i = Num.increment(i)) {
			const p = points[i]
			const outlet = i === Num.decrement(points.length)
			if (!p || (!outlet && !switches.has(p))) continue
			const run = points.slice(from, Num.increment(i))
			const key = encodePoints(Arr.map(run, (q) => q.toArray()))
			let span = cache.get(key)
			if (!span) {
				span = {
					key,
					curve: roundedRoute(run, 0.57),
					inlet: from === 0,
					outlet,
					crossings: Arr.filter(run, (p) => crossings.has(p)),
				}
				cache.set(key, span)
			}
			spans.push(span)
			from = i
		}
		const curve = new THREE.CurvePath<THREE.Vector3>()
		for (const span of spans) for (const leg of span.curve.curves) curve.add(leg)
		return [
			{
				id: `link:${encodePair([edge.source, edge.target])}`,
				source: edge.source,
				target: edge.target,
				geometryKey: encodePoints(Arr.map(points, (p) => p.toArray())),
				kind: style === "freight" ? "conveyor" : "pipe",
				style,
				spans,
				curve,
				signPosition: curve.getPointAt(0.5).add(new THREE.Vector3(0, 0.9, 0)),
			},
		]
	})
}

/** Metrics update independently of route geometry and its GPU resources. */
export function decorateRoutes(routes: FactoryRoute[], edges: ReadonlyArray<Edge3D>): FactoryLink[] {
	const byId = new Map(Arr.map(edges, (edge) => [encodePair([edge.source, edge.target]), edge]))
	const peak = Num.ReducerMax.combineAll([1, ...Arr.map(edges, (edge) => edge.callsPerSecond)])
	return Arr.flatMap(routes, (route) => {
		const edge = byId.get(encodePair([route.source, route.target]))
		if (!edge) return []
		return [
			{
				...route,
				edge,
				radius: Num.sum(
					0.105,
					Num.multiply(sqrt(Num.divideUnsafe(edge.callsPerSecond, peak)), 0.085),
				),
				prominent:
					!edge.relation &&
					(route.kind === "conveyor" ||
						edge.callsPerSecond >= Num.multiply(peak, 0.15) ||
						errorRateLevel(edge.errorRate) !== "neutral"),
			},
		]
	})
}

/** Sweep a recessed tread, raised edges and a deep fascia as one mesh.
 * UVs are distance along the belt in metres and signed distance across it.
 * The lips duck under transfer tables to leave every branch open. */
export function beltGeometry(curve: THREE.Curve<THREE.Vector3>, width: number, span?: BeltSpan) {
	const vertices: number[] = [],
		indices: number[] = [],
		uvs: number[] = [],
		bands: number[] = []
	const length = curve.getLength()
	const samples = Num.ReducerMax.combine(8, ceil(Num.divideUnsafe(length, 0.105)))
	const half = Num.divideUnsafe(width, 2)
	const tread = Num.subtract(half, 0.06)
	const profile = [
		[-half, -0.112, 0],
		[-half, 0.055, 0],
		[-half, 0.055, 1],
		[-tread, 0.055, 1],
		[-tread, 0.055, 0],
		[-tread, 0, 0],
		[-tread, 0, 2],
		[tread, 0, 2],
		[tread, 0, 0],
		[tread, 0.055, 0],
		[tread, 0.055, 1],
		[half, 0.055, 1],
		[half, 0.055, 0],
		[half, -0.112, 0],
	] as const
	for (let i = 0; i <= samples; i = Num.increment(i)) {
		const t = Num.divideUnsafe(i, samples),
			d = Num.multiply(t, length)
		const point = curve.getPointAt(t),
			tangent = curve.getTangentAt(t)
		const side = new THREE.Vector3(tangent.z, 0, -tangent.x).normalize()
		const near = Num.ReducerMin.combine(
			span?.inlet === false ? d : Infinity,
			span?.outlet === false ? Num.subtract(length, d) : Infinity,
		)
		const sink = Num.multiply(0.16, Num.subtract(1, THREE.MathUtils.smoothstep(near, 0.29, 0.45)))
		for (const [k, [offset, h, band]] of profile.entries()) {
			const v = point.clone().addScaledVector(side, offset)
			vertices.push(v.x, Num.subtract(Num.sum(v.y, h), sink), v.z)
			uvs.push(offset, d)
			bands.push(band, h)
			if (i < samples && Num.remainder(k, 2) === 0) {
				const a = Num.sum(Num.multiply(i, profile.length), k),
					b = Num.sum(a, profile.length)
				indices.push(a, b, Num.increment(a), Num.increment(a), b, Num.increment(b))
			}
		}
	}
	const geometry = new THREE.BufferGeometry()
	geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3))
	geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2))
	geometry.setAttribute("band", new THREE.Float32BufferAttribute(bands, 2))
	geometry.setIndex(indices)
	geometry.computeVertexNormals()
	return geometry
}

export interface BeltRun {
	span: BeltSpan
	links: FactoryLink[]
}

/** One physical deck per directed stretch between switches. The links keep
 * their full paths for labels, service selection and the dependency graph. */
export function beltRuns(links: readonly FactoryLink[]) {
	const runs = new Map<string, BeltRun>()
	for (const link of links) {
		for (const span of link.spans) {
			const run = runs.get(span.key)
			if (run) run.links.push(link)
			else runs.set(span.key, { span, links: [link] })
		}
	}
	return Array.from(runs.values())
}
