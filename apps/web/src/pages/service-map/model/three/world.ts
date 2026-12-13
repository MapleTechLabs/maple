import { encodeJson } from "@maple/views/data/request-key"
import { Number as Num, Array as Arr, Order } from "effect"
import { type InkPalette, type MachineKind, sceneryPalette } from "./appearance"
import {
	beltRuns,
	type BeltStyle,
	decorateRoutes,
	type FactoryLink,
	factoryRoutes,
	type RoutingTopology,
} from "./factory-routing"
import { connectedIds, type SpatialLayout, type SpatialView } from "./spatial-layout"
import type { Topology3D } from "./types"
import type * as THREE from "three"
import type { WorldEntity } from "@maple/domain/http"
import type { OccupancyWorld } from "../factory/occupancy"
import { customLayoutOf, layoutTopologyOf, topologyKeyOf } from "../scene-layout"
import { scenery } from "./forest"
import { meadowMat, stoneTerrace, terraceSteps, wornPaths } from "./ground"
import { type EntitySpec, entityLayer } from "./entities"
import { type Child, type FrameCallback, group, type Scope, type Vec3 } from "./kit"
import { factoryMachine } from "./machines"
import { factoryTransport } from "./transport"

// The 3D viewport's derived layout, then the scene graph in draw order.

export interface Layout {
	readonly topologyKey: string
	readonly layout: SpatialLayout
	readonly links: ReadonlyArray<FactoryLink>
	/** Building per node from the team's world; a missing id keeps its kind's default. */
	readonly buildings: ReadonlyMap<string, MachineKind>
	readonly occupancy: OccupancyWorld | null
}

export const layoutOf = (
	topology: Topology3D,
	view: SpatialView,
	entities: ReadonlyArray<WorldEntity> = [],
): Layout => {
	const topologyKey = topologyKeyOf(topology)
	const layoutTopology: RoutingTopology = layoutTopologyOf(topologyKey)
	const { layout, buildings, occupancy } = customLayoutOf(topology, view, entities)
	const routes = factoryRoutes(layoutTopology, layout)
	return { topologyKey, layout, links: decorateRoutes(routes, topology.edges), buildings, occupancy }
}

export interface WorldInput {
	readonly topology: Topology3D
	readonly layout: Layout
	readonly view: SpatialView
	readonly selectedId: string | null
	readonly palette: InkPalette
	/** Traffic on and motion allowed, read every frame. */
	readonly flowing: () => boolean
	/** Customized building types by node id; a missing id keeps the kind's default. */
	readonly buildings?: ReadonlyMap<string, MachineKind>
}

/** The scenery rebuilds only when the view, the palette, the districts or the route geometry change. */
export const sceneryKey = ({ view, layout, palette }: Pick<WorldInput, "view" | "layout" | "palette">) =>
	encodeJson([
		view,
		palette.paper,
		palette.ink,
		Arr.map(layout.layout.districts, (d) => [d.id, d.position, d.width, d.depth]),
		Arr.map(layout.links, (link) => link.geometryKey),
	])

export const sceneryOf = (scope: Scope, input: WorldInput): Child =>
	scenery(scope, {
		layout: input.layout.layout,
		belts: input.layout.links,
		palette: sceneryPalette(input.palette),
		running: input.flowing,
	})

/** Zones and paths or steps, rebuilt together: their key is the districts and route geometry. */
export const groundKey = ({ view, layout }: Pick<WorldInput, "view" | "layout">, paletteKey: string) =>
	encodeJson([
		view,
		paletteKey,
		layout.layout.districts,
		Arr.map(layout.links, (link) => [link.id, link.kind, link.geometryKey]),
	])

/** The builders a world uses; tests swap in plain objects where a part needs a canvas. */
export interface WorldParts {
	readonly ground: (scope: Scope, input: WorldInput) => THREE.Object3D
	readonly transport: typeof factoryTransport
	readonly machine: typeof factoryMachine
}

const groundOf = (scope: Scope, input: WorldInput): THREE.Group => {
	const { view, palette } = input
	const { layout, links } = input.layout
	return group({}, [
		Arr.map(layout.districts, (district) =>
			// Atlas zones are meadow mats; Cascade terraces rise to their depth.
			view === "cascade"
				? stoneTerrace(scope, { district, palette })
				: meadowMat(scope, { district, palette }),
		),
		view === "atlas" && wornPaths(scope, { links, palette }),
		view === "cascade" && terraceSteps(scope, { districts: layout.districts, palette }),
	])
}

export const sceneParts: WorldParts = {
	ground: groundOf,
	transport: factoryTransport,
	machine: factoryMachine,
}

/** Selection and health follow the visible routes through a shared run.
 * Keep a single cargo stream on the common trunk, even at a busy fan-in. */
export const transportSpecs = (
	input: WorldInput,
	paletteKey: string,
	parts: WorldParts = sceneParts,
): ReadonlyArray<EntitySpec> => {
	const { selectedId, palette, flowing } = input
	const switches = new Set<string>()
	const selectedLink = (l: FactoryLink) => l.source === selectedId || l.target === selectedId
	// Give each turntable to a visible, flowing branch so a dimmed side
	// branch cannot park the mechanism or obscure the highlighted route.
	const runs = Arr.map(beltRuns(input.layout.links), ({ span, links }) => {
		const selected = Arr.filter(links, selectedLink)
		const active = selected.length > 0
		const live = Arr.filter(active ? selected : links, (l) => !l.edge.dimmed)
		const dimmed = live.length === 0 || (selectedId !== null && !active)
		const members = live.length > 0 ? live : links
		const priority = dimmed ? 2 : Arr.some(members, (l) => l.edge.callsPerSecond > 0) ? 0 : 1
		return { span, links, members, active, dimmed, priority }
	})
	const ordered = Arr.sort(
		runs,
		Order.mapInput(Order.Number, (run: { priority: number }) => run.priority),
	)
	return Arr.flatMap(ordered, ({ span, links, members, active, dimmed }) => {
		const main = members[0]
		if (!main) return []
		const rates = new Map<BeltStyle, number>()
		for (const { style, edge } of members) {
			if (edge.callsPerSecond > 0) rates.set(style, Num.sum(rates.get(style) ?? 0, edge.callsPerSecond))
		}
		const cargo = Array.from(rates)
		const callsPerSecond = Arr.reduce(cargo, 0, (sum, [, rate]) => Num.sum(sum, rate))
		const avgLatencyMs = Num.divideUnsafe(
			Arr.reduce(members, 0, (sum, l) =>
				Num.sum(sum, Num.multiply(l.edge.avgLatencyMs, l.edge.callsPerSecond)),
			),
			Num.ReducerMax.combine(0.001, callsPerSecond),
		)
		const errorRate = Num.ReducerMax.combineAll(Arr.map(members, (l) => l.edge.errorRate))
		const style = Arr.some(members, (l) => l.style === "freight") ? "freight" : main.style
		const link: FactoryLink = {
			...main,
			id: span.key,
			curve: span.curve,
			geometryKey: span.key,
			style,
			kind: style === "freight" ? "conveyor" : "pipe",
			radius: Num.ReducerMax.combineAll(Arr.map(links, (l) => l.radius)),
			edge: { ...main.edge, callsPerSecond, avgLatencyMs, errorRate },
		}
		const running = () => flowing() && !dimmed && callsPerSecond > 0
		const stations: number[] = []
		for (const end of [0, 1]) {
			if (end === 0 ? span.inlet : span.outlet) continue
			const location = span.curve.getPointAt(end)
			const key = encodeJson(location.toArray())
			if (switches.has(key)) continue
			switches.add(key)
			stations.push(end)
		}
		return [
			{
				id: span.key,
				key: encodeJson([
					span.key,
					style,
					cargo,
					link.edge,
					link.radius,
					active,
					dimmed,
					paletteKey,
					stations,
					span.inlet,
					span.outlet,
				]),
				build: (scope: Scope) =>
					parts.transport(scope, { link, active, dimmed, palette, running, span, stations, cargo }),
			},
		]
	})
}

export interface MachineSpec extends EntitySpec {
	readonly position: Vec3
}

/** One machine per placed node, keyed by its metrics, place, highlight and building. */
export const machineSpecs = (
	input: WorldInput,
	paletteKey: string,
	wind: () => number,
	parts: WorldParts = sceneParts,
): ReadonlyArray<MachineSpec> => {
	const { topology, view, selectedId, palette, flowing, buildings } = input
	const related = connectedIds(topology, selectedId)
	return Arr.flatMap(topology.nodes, (node) => {
		const position = input.layout.layout.positions.get(node.id)
		if (position === undefined) return []
		const dimmed = Boolean(node.dimmed) || (related !== null && !related.has(node.id))
		const selected = node.id === selectedId
		const building = buildings?.get(node.id)
		return [
			{
				id: node.id,
				position,
				key: encodeJson([node, position, view, dimmed, selected, paletteKey, building ?? null]),
				build: (scope: Scope) =>
					parts.machine(scope, {
						node,
						position,
						view,
						dimmed,
						selected,
						palette,
						running: flowing,
						wind,
						building,
					}),
			},
		]
	})
}

/** What stands on the scenery: zones, paths or steps, belts, then machines, each kept by key. */
export interface World {
	readonly root: THREE.Group
	/** The pickable machines; each child carries `userData.pickId`. */
	readonly machines: THREE.Group
	readonly sync: (input: WorldInput) => void
	readonly machine: (id: string) => THREE.Object3D | undefined
	/** Machines moved by `previewMachine`, where they stand now. */
	readonly previews: () => ReadonlyMap<string, Vec3>
	/** Moves a built machine without a rebuild; `null` puts it back on its layout position. */
	readonly previewMachine: (id: string, position: Vec3 | null) => void
	readonly frame: FrameCallback
	readonly dispose: () => void
}

export const makeWorld = (parts: WorldParts = sceneParts): World => {
	const ground = entityLayer()
	const transports = entityLayer()
	const machines = entityLayer()
	const root = group({}, [ground.root, transports.root, machines.root])
	const homes = new Map<string, Vec3>()
	const previews = new Map<string, Vec3>()
	// The wind machines sway on. The world keeps it, so it outlives a rebuilt machine.
	const wind = { seconds: 0, flowing: (): boolean => false }
	const place = (id: string) => {
		const object = machines.get(id)
		const at = previews.get(id) ?? homes.get(id)
		if (object !== undefined && at !== undefined) object.position.set(...at)
	}
	const sync = (input: WorldInput) => {
		const paletteKey = encodeJson(input.palette)
		ground.sync([
			{ id: "ground", key: groundKey(input, paletteKey), build: (scope) => parts.ground(scope, input) },
		])
		transports.sync(transportSpecs(input, paletteKey, parts))
		wind.flowing = input.flowing
		const specs = machineSpecs(input, paletteKey, () => wind.seconds, parts)
		machines.sync(specs)
		homes.clear()
		Arr.forEach(specs, (spec) => homes.set(spec.id, spec.position))
		Arr.forEach(Arr.fromIterable(previews.keys()), (id) => {
			if (!homes.has(id)) previews.delete(id)
			else place(id)
		})
	}
	return {
		root,
		machines: machines.root,
		sync,
		machine: machines.get,
		previews: () => previews,
		previewMachine: (id, position) => {
			if (position === null) previews.delete(id)
			else previews.set(id, position)
			place(id)
		},
		frame: (delta) => {
			// Clamped, so the first frame after a pause or a hidden tab does not jump the wind.
			if (wind.flowing()) wind.seconds = Num.sum(wind.seconds, Num.ReducerMin.combine(delta, 0.05))
			ground.frame(delta)
			transports.frame(delta)
			machines.frame(delta)
		},
		dispose: () => {
			ground.dispose()
			transports.dispose()
			machines.dispose()
			previews.clear()
		},
	}
}
