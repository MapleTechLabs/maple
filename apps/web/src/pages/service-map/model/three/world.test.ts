import { mapPalette } from "./appearance"
import type { Edge3D, Node3D, Topology3D } from "./types"
import * as THREE from "three"
import { describe, expect, it } from "vitest"
import { Array as Arr, Order } from "effect"
import { SERVICE_MAP_3D_TOPOLOGY as sample } from "../../../../lab/service-map-3d/fixture"
import { makeScope } from "./kit"
import { beltRuns } from "./factory-routing"
import type { TransportProps } from "./belt-deck"
import { layoutOf, makeWorld, transportSpecs, sceneParts, type WorldInput, type WorldParts } from "./world"

const node = (id: string, throughput = 10): Node3D => ({
	id,
	label: id,
	kind: "service",
	namespace: "",
	platform: "unknown",
	throughput,
	errorRate: 0,
})

const edge = (source: string, target: string): Edge3D => ({
	source,
	target,
	callsPerSecond: 5,
	errorRate: 0,
	avgLatencyMs: 10,
})

const topology: Topology3D = {
	nodes: [node("a"), node("b"), node("c"), node("d")],
	edges: [edge("a", "b"), edge("c", "d")],
}

/** Plain-object parts: each machine a mesh with one frame callback, counted per node. */
const fakeParts = () => {
	const built: Array<string> = []
	const ticks = new Map<string, number>()
	const grounds = { builds: 0 }
	const parts: WorldParts = {
		ground: () => {
			grounds.builds += 1
			return new THREE.Group()
		},
		transport: () => new THREE.Group(),
		machine: (scope, { node: { id }, position }) => {
			built.push(id)
			scope.frames.push(() => ticks.set(id, (ticks.get(id) ?? 0) + 1))
			const machine = new THREE.Group()
			machine.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()))
			machine.position.set(...position)
			machine.userData.pickId = id
			return machine
		},
	}
	return { parts, built, ticks, grounds }
}

const layout = layoutOf(topology, "atlas")
const input = (overrides: Partial<WorldInput> = {}): WorldInput => ({
	topology,
	layout,
	view: "atlas",
	selectedId: null,
	palette: mapPalette(false),
	flowing: () => true,
	...overrides,
})

const machines = (world: ReturnType<typeof makeWorld>) =>
	new Map(Arr.map(world.machines.children, (child) => [String(child.userData.pickId), child]))

describe("world reconciliation", () => {
	it("builds a single switch at each merge and filters shared traffic on selection", () => {
		const sampleLayout = layoutOf(sample, "atlas")
		const runs = beltRuns(sampleLayout.links)
		const capture = (selectedId: string | null) => {
			const decks = new Map<string, TransportProps>()
			const switches = new Set<string>()
			const specs = transportSpecs(
				input({ topology: sample, layout: sampleLayout, selectedId }),
				"day",
				{
					...sceneParts,
					transport: (_, props) => {
						decks.set(props.span.key, props)
						for (const t of props.stations) {
							const location = Arr.join(
								Arr.map(props.span.curve.getPointAt(t).toArray(), String),
								",",
							)
							expect(switches.has(location)).toBe(false)
							switches.add(location)
						}
						return new THREE.Group()
					},
				},
			)
			for (const spec of specs) spec.build(makeScope())
			expect(switches.size).toBeGreaterThan(0)
			expect(decks.size).toBe(runs.length)
			return decks
		}
		const all = capture(null)
		const selected = capture("checkout-api")
		let filtered = false
		for (const { span, links } of runs) {
			const sum = Arr.reduce(links, 0, (n, l) => n + l.edge.callsPerSecond)
			expect(all.get(span.key)?.link.edge.callsPerSecond).toBe(sum)
			const incident = Arr.filter(
				links,
				(l) => l.source === "checkout-api" || l.target === "checkout-api",
			)
			const deck = selected.get(span.key)
			expect(deck?.running()).toBe(incident.length > 0)
			if (incident.length === 0 || incident.length === links.length) continue
			filtered = true
			expect(deck?.link.edge.callsPerSecond).toBe(
				Arr.reduce(incident, 0, (n, l) => n + l.edge.callsPerSecond),
			)
		}
		expect(filtered).toBe(true)
	})
	it("moving the selection rebuilds only machines whose highlight changed", () => {
		const { parts, built } = fakeParts()
		const world = makeWorld(parts)
		world.sync(input({ selectedId: "a" }))
		const before = machines(world)
		built.length = 0
		world.sync(input({ selectedId: "b" }))
		const after = machines(world)
		expect(Arr.sort(built, Order.String)).toEqual(["a", "b"])
		expect(after.get("c")).toBe(before.get("c"))
		expect(after.get("d")).toBe(before.get("d"))
		expect(after.get("a")).not.toBe(before.get("a"))
	})

	it("the ground (worn paths) rebuilds when a belt turns from pipe to conveyor, and only then", () => {
		const { parts, grounds } = fakeParts()
		const world = makeWorld(parts)
		world.sync(input())
		world.sync(input({ selectedId: "a" }))
		expect(grounds.builds).toBe(1)
		const conveyors = {
			...layout,
			links: Arr.map(layout.links, (link) => ({ ...link, kind: "conveyor" as const })),
		}
		world.sync(input({ layout: conveyors }))
		expect(grounds.builds).toBe(2)
	})

	it("a metric change rebuilds only that node's machine", () => {
		const { parts, built } = fakeParts()
		const world = makeWorld(parts)
		world.sync(input())
		const before = machines(world)
		built.length = 0
		const busier = {
			...topology,
			nodes: Arr.map(topology.nodes, (n) => (n.id === "c" ? node("c", 900) : n)),
		}
		world.sync(input({ topology: busier }))
		expect(built).toEqual(["c"])
		expect(machines(world).get("a")).toBe(before.get("a"))
	})

	it("disposes a removed node's geometry and stops its frame callbacks", () => {
		const { parts, ticks } = fakeParts()
		const world = makeWorld(parts)
		world.sync(input())
		const removed = world.machine("d")
		const disposed: Array<string> = []
		removed?.traverse((object) => {
			if (object instanceof THREE.Mesh)
				object.geometry.addEventListener("dispose", () => disposed.push("d"))
		})
		const fewer = { nodes: Arr.filter(topology.nodes, (n) => n.id !== "d"), edges: [edge("a", "b")] }
		world.sync(input({ topology: fewer }))
		world.frame(0.016)
		expect(disposed).toEqual(["d"])
		expect(world.machine("d")).toBeUndefined()
		expect(removed?.parent).toBeNull()
		expect(ticks.get("d")).toBeUndefined()
		expect(ticks.get("a")).toBe(1)
	})

	it("builds the override building instead of the node's default kind", () => {
		const kinds: Array<string> = []
		const parts: WorldParts = {
			...fakeParts().parts,
			machine: (_scope, { building }) => {
				kinds.push(building ?? "default")
				return new THREE.Group()
			},
		}
		const world = makeWorld(parts)
		world.sync(input({ buildings: new Map([["b", "tank"]]) }))
		expect(kinds).toEqual(["default", "tank", "default", "default"])
	})

	it("runs one wind for every machine: held by a pause, kept across a rebuild", () => {
		const state = { flowing: true }
		const winds = new Map<string, () => number>()
		const parts: WorldParts = {
			...fakeParts().parts,
			machine: (_scope, { node: { id }, wind }) => {
				winds.set(id, wind)
				return new THREE.Group()
			},
		}
		const world = makeWorld(parts)
		const flowing = () => state.flowing
		world.sync(input({ flowing }))
		const read = (id: string) => winds.get(id)?.() ?? Number.NaN
		Arr.forEach(
			Arr.makeBy(10, () => 0.03),
			world.frame,
		)
		expect(read("a")).toBeCloseTo(0.3)
		state.flowing = false
		Arr.forEach(
			Arr.makeBy(10, () => 0.03),
			world.frame,
		)
		expect(read("a")).toBeCloseTo(0.3)
		state.flowing = true
		// Selecting `a` rebuilds it; the new building reads the same wind as the ones kept.
		world.sync(input({ flowing, selectedId: "a" }))
		world.frame(0.03)
		expect(read("a")).toBeCloseTo(0.33)
		expect(read("a")).toBe(read("b"))
	})

	it("previews a machine's position without a rebuild and restores it on null", () => {
		const { parts, built } = fakeParts()
		const world = makeWorld(parts)
		world.sync(input())
		const home = world.machine("a")?.position.toArray()
		built.length = 0
		world.previewMachine("a", [40, 0, 40])
		expect(world.machine("a")?.position.toArray()).toEqual([40, 0, 40])
		world.sync(input({ selectedId: "a" }))
		expect(world.machine("a")?.position.toArray()).toEqual([40, 0, 40])
		world.previewMachine("a", null)
		expect(world.machine("a")?.position.toArray()).toEqual(home)
		// Selecting `a` rebuilds it and dims `c` and `d`; neighbour `b` is kept.
		expect(built).toEqual(["a", "c", "d"])
	})
})
