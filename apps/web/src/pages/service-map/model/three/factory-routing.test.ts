import { abs } from "@maple/math"
import { describe, expect, it } from "vitest"
import { SERVICE_MAP_3D_TOPOLOGY as topology } from "../../../../lab/service-map-3d/fixture"
import { factoryRoutes, decorateRoutes, beltGeometry, beltRuns } from "./factory-routing"
import { cargoSlots } from "./transport"
import { worldOf } from "./maple-scenery-plan"
import { spatialLayout, type SpatialView } from "./spatial-layout"
import { Number as Num, Array as Arr } from "effect"

const linksOf = (view: SpatialView) =>
	decorateRoutes(factoryRoutes(topology, spatialLayout(topology, view)), topology.edges)

describe("factory transports", () => {
	it("interleaves mixed cargo in proportion to traffic without double-booking slots", () => {
		const phases = Float32Array.from({ length: 12 }, (_, i) => i / 12)
		const streams = cargoSlots(
			[
				["sap", 80],
				["timber", 40],
			],
			phases,
		)
		expect(Arr.map(streams, (s) => s.slots.length)).toEqual([8, 4])
		expect(new Set(Arr.flatMap(streams, (s) => s.slots))).toEqual(new Set(phases))
		expect(streams[1]?.slots).toEqual([phases[1], phases[4], phases[7], phases[10]])
	})
	it("updates live rates without replacing transport geometry", () => {
		const routes = factoryRoutes(topology, spatialLayout(topology, "atlas"))
		const before = decorateRoutes(routes, topology.edges)
		const updatedEdges = Arr.map(topology.edges, (edge) => ({
			...edge,
			callsPerSecond: edge.callsPerSecond + 100,
		}))
		const after = decorateRoutes(routes, updatedEdges)
		for (const [index, link] of after.entries()) {
			expect(link.curve).toBe(before[index]?.curve)
			expect(link.geometryKey).toBe(before[index]?.geometryKey)
			expect(link.edge.callsPerSecond).toBe((before[index]?.edge.callsPerSecond ?? 0) + 100)
		}
	})
	it.each(["atlas", "cascade"] as const)(
		"routes every call with finite, continuous geometry in %s",
		(view) => {
			const links = linksOf(view)
			expect(links).toHaveLength(topology.edges.length)
			for (const link of links) {
				expect(link.curve.getLength()).toBeGreaterThan(0)
				let previous = link.curve.getPointAt(0)
				for (let i = 1; i <= 100; i++) {
					const point = link.curve.getPointAt(i / 100)
					expect(Arr.every(point.toArray(), Number.isFinite)).toBe(true)
					expect(Arr.every(link.curve.getTangentAt(i / 100).toArray(), Number.isFinite)).toBe(true)
					expect(point.distanceTo(previous)).toBeLessThan(link.curve.getLength() / 50)
					previous = point
				}
			}
		},
	)
	it("carries unrelated traffic over a crossing without creating a switch", () => {
		const routes = factoryRoutes(
			{
				nodes: [],
				edges: [
					{ source: "west", target: "east" },
					{ source: "north", target: "south" },
				],
			},
			{
				positions: new Map([
					["west", [-6, 0, 0]],
					["east", [6, 0, 0]],
					["north", [0, 0, -6]],
					["south", [0, 0, 6]],
				]),
				districts: [],
			},
		)
		expect(routes).toHaveLength(2)
		for (const route of routes) expect(route.spans).toHaveLength(1)
		const heights = Arr.map(routes, (r) => r.curve.getPointAt(0.5).y)
		expect(Num.ReducerMax.combineAll(heights) - Num.ReducerMin.combineAll(heights)).toBeGreaterThan(0.55)
		expect(Arr.flatMap(routes, (r) => Arr.flatMap(r.spans, (s) => s.crossings))).toHaveLength(1)
	})
	it.each(["atlas", "cascade"] as const)(
		"joins shared runs on land and clears building pads in %s",
		(view) => {
			const layout = spatialLayout(topology, view)
			const links = linksOf(view)
			const runs = beltRuns(links)
			expect(Arr.some(runs, (r) => r.links.length > 1)).toBe(true)
			expect(new Set(Arr.map(runs, (r) => r.span.key)).size).toBe(runs.length)
			let clearance = Infinity
			for (const link of links) {
				let previous = link.curve.getPointAt(0)
				for (const span of link.spans) {
					expect(previous.distanceTo(span.curve.getPointAt(0))).toBeLessThan(1e-5)
					previous = span.curve.getPointAt(1)
				}
				expect(previous.distanceTo(link.curve.getPointAt(1))).toBeLessThan(1e-5)
				for (const p of link.curve.getSpacedPoints(100)) {
					for (const [id, [x, , z]] of layout.positions) {
						if (id === link.source || id === link.target) continue
						clearance = Num.ReducerMin.combine(
							clearance,
							Num.ReducerMax.combine(abs(p.x - x), abs(p.z - z)),
						)
					}
				}
			}
			expect(clearance).toBeGreaterThan(1.5)
			const world = worldOf(layout.districts, links)
			expect(Arr.every(world.belts, ([x, z]) => world.meadow.rim(x, z) > 1)).toBe(true)
		},
	)
	it("uses conveyors only for calls involving a queue", () => {
		const nodes = new Map(Arr.map(topology.nodes, (node) => [node.id, node]))
		for (const link of linksOf("atlas")) {
			const queued =
				nodes.get(link.edge.source)?.kind === "queue" || nodes.get(link.edge.target)?.kind === "queue"
			expect(link.kind).toBe(queued ? "conveyor" : "pipe")
			expect(link.signPosition.y).toBeGreaterThan(link.curve.getPointAt(0.5).y)
		}
	})
	it("builds finite indexed belt decks on slopes and elbows", () => {
		for (const { span } of beltRuns(linksOf("cascade"))) {
			const geometry = beltGeometry(span.curve, 0.8, span)
			expect(Arr.every([...geometry.getAttribute("uv").array], Number.isFinite)).toBe(true)
			expect(Arr.every([...geometry.getAttribute("position").array], Number.isFinite)).toBe(true)
			expect(Arr.every([...geometry.getAttribute("normal").array], Number.isFinite)).toBe(true)
			const indices = [...(geometry.getIndex()?.array ?? [])]
			expect(indices.length).toBeGreaterThan(0)
			expect(indices.length % 3).toBe(0)
			expect(Num.ReducerMax.combineAll(indices)).toBeLessThan(geometry.getAttribute("position").count)
			geometry.dispose()
		}
	})
})
