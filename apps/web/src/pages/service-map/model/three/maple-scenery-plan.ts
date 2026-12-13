import type { FactoryLink } from "./factory-routing"
import {
	beltGap,
	beltPoints,
	type BeltPoints,
	blob,
	type Blob,
	type Creek,
	creekPath,
	hillOf,
	lakeOf,
	fbm,
	type Meadow,
	meadowOf,
	smoothstep,
	type Zone,
	zoneGap,
	zonesOf,
} from "./maple-scenery-field"
import { hash } from "./maple-scenery-sketch"
import type { District } from "./spatial-layout"
import { Number as Num, Array as Arr, Option } from "effect"
import { nonZeroOr } from "@maple/ui/lib/number"

/** Everything the planting avoids or follows: zones, belts, the meadow edge and the creek. */
export interface World {
	zones: Zone[]
	belts: BeltPoints
	meadow: Meadow
	creek: Creek
	lake: Blob
	/** Hill terraces, widest first. */
	hill: Blob[]
}

export function worldOf(districts: ReadonlyArray<District>, links: ReadonlyArray<FactoryLink>): World {
	const zones = zonesOf(districts)
	const belts = beltPoints(links)
	const meadow = meadowOf(zones)
	const lake = lakeOf(zones, belts, meadow)
	const hill = hillOf(zones, belts, meadow)
	meadow.enclose(belts, 2.1)
	meadow.enclose([...(hill[0]?.outline ?? []), ...lake.outline], 0.84)
	return { zones, belts, meadow, lake, hill, creek: creekPath(zones, belts, meadow, lake) }
}

/** Positive within `margin` of the lake or the hill's footprint. */
export const onLand = (world: World, x: number, z: number, margin: number) =>
	world.lake.rim(x, z) > -margin || (world.hill[0]?.rim(x, z) ?? -Infinity) > -margin

/** Distance from the creek's nearer bank; negative in the water. */
export const creekGap = (creek: Creek, x: number, z: number) =>
	Arr.reduce(creek.samples, Infinity, (gap, p) =>
		Num.ReducerMin.combine(
			gap,
			Num.subtract(Math.hypot(Num.subtract(x, p.x), Num.subtract(z, p.z)), p.w),
		),
	)

/** Room for a landmark: clear of zones by `gap`, of belts by 0.75 plus a little, and of the creek. */
function roomy(world: World, x: number, z: number, gap: number) {
	return (
		zoneGap(world.zones, x, z) >= gap &&
		beltGap(world.belts, x, z) >= Num.ReducerMax.combine(0.75, Num.subtract(gap, 0.4)) &&
		creekGap(world.creek, x, z) >= 0.6 &&
		!onLand(world, x, z, 0.5)
	)
}

/** The first point along a ray, past the outermost zone, with room for a landmark. */
function along(world: World, theta: number, gap: number) {
	const { meadow } = world
	const at = (r: number) =>
		[
			Num.sum(meadow.cx, Num.multiply(Math.cos(theta), r)),
			Num.sum(meadow.cz, Num.multiply(Math.sin(theta), r)),
		] as const
	const radii = Array.from({ length: Math.ceil(Num.divideUnsafe(meadow.reach, 0.2)) }, (_, i) =>
		Num.multiply(i, 0.2),
	)
	// Skip the gaps between zones: only look beyond the last point still near one.
	const past = Arr.reduce(radii, 0, (last, r) => (zoneGap(world.zones, ...at(r)) < gap ? r : last))
	const radius = Arr.findFirst(radii, (r) => r > past && roomy(world, ...at(r), gap))
	return at(Option.getOrElse(radius, () => meadow.radiusAt(theta)))
}

/** Landmarks the forest grows around. The campfire and fence sit on the screen-left side,
 * away from the creek, so the smoke rises clear of the machines. */
export function landmarks(world: World) {
	const { creek, lake, meadow } = world
	const ford = creek.at(creek.bridge),
		snag = creek.at(Num.multiply(creek.length, 0.55))
	const bearing = Math.atan2(Num.subtract(lake.cz, meadow.cz), Num.subtract(lake.cx, meadow.cx))
	// The dock faces the clearing, turned away from where the creek leaves the lake.
	const dockAngle = Num.sum(Num.sum(bearing, Math.PI), 0.7)
	const shore = (angle: number, out: number) =>
		[
			Num.sum(lake.cx, Num.multiply(Math.cos(angle), Num.sum(lake.radiusAt(angle), out))),
			-0.14,
			Num.sum(lake.cz, Num.multiply(Math.sin(angle), Num.sum(lake.radiusAt(angle), out))),
		] as const
	const [fx, fz] = along(world, Num.multiply(0.8, Math.PI), 2.2)
	const fenceTheta = Num.multiply(0.97, Math.PI)
	const [mx, mz] = along(world, fenceTheta, 1.8)
	const [tx, tz] = [-Math.sin(fenceTheta), Math.cos(fenceTheta)]
	// The longest fence, up to 3.4 units, whose every post keeps clear.
	const half = Option.getOrElse(
		Arr.findFirst([1.7, 1.2, 0.8, 0.4], (h) =>
			Arr.every(
				Array.from({ length: 7 }, (_, i) =>
					Num.sum(-h, Num.divideUnsafe(Num.multiply(Num.multiply(2, h), i), 6)),
				),
				(d) => roomy(world, Num.sum(mx, Num.multiply(tx, d)), Num.sum(mz, Num.multiply(tz, d)), 0.9),
			),
		),
		() => 0.3,
	)
	const floor = -0.14
	return {
		bridge: { at: [ford.x, floor, ford.z] as const, yaw: Math.atan2(ford.nx, ford.nz) },
		campfire: [fx, floor, fz] as const,
		fence: {
			from: [
				Num.subtract(mx, Num.multiply(tx, half)),
				Num.subtract(mz, Num.multiply(tz, half)),
			] as const,
			to: [Num.sum(mx, Num.multiply(tx, half)), Num.sum(mz, Num.multiply(tz, half))] as const,
		},
		fox: [
			Num.sum(mx, Num.multiply(tx, Num.sum(half, 0.7))),
			floor,
			Num.sum(mz, Num.multiply(tz, Num.sum(half, 0.7))),
		] as const,
		dock: { at: shore(dockAngle, 0.15), yaw: Math.atan2(-Math.cos(dockAngle), -Math.sin(dockAngle)) },
		deer: shore(Num.subtract(bearing, 0.6), 0.6),
		perch: [
			Num.sum(snag.x, Num.multiply(snag.nx, Num.sum(snag.w, 0.75))),
			floor,
			Num.sum(snag.z, Num.multiply(snag.nz, Num.sum(snag.w, 0.75))),
		] as const,
	}
}

export type Landmarks = ReturnType<typeof landmarks>

function blocked(marks: Landmarks, x: number, z: number) {
	const near = ([sx, , sz]: readonly [number, number, number], r: number) =>
		Math.hypot(Num.subtract(x, sx), Num.subtract(z, sz)) < r
	if (near(marks.campfire, 1.25) || near(marks.bridge.at, 0.95) || near(marks.dock.at, 0.8)) return true
	if (Arr.some([marks.deer, marks.fox, marks.perch], (mark) => near(mark, 0.85))) return true
	const [ax, az] = marks.fence.from,
		[bx, bz] = marks.fence.to
	const [dx, dz] = [Num.subtract(bx, ax), Num.subtract(bz, az)]
	const t = Num.ReducerMin.combine(
		1,
		Num.ReducerMax.combine(
			0,
			Num.divideUnsafe(
				Num.sum(Num.multiply(Num.subtract(x, ax), dx), Num.multiply(Num.subtract(z, az), dz)),
				nonZeroOr(Num.sum(Num.multiply(dx, dx), Num.multiply(dz, dz)), 1),
			),
		),
	)
	return (
		Math.hypot(
			Num.subtract(x, Num.sum(ax, Num.multiply(dx, t))),
			Num.subtract(z, Num.sum(az, Num.multiply(dz, t))),
		) < 0.6
	)
}

export type Growth =
	| "maple"
	| "birch"
	| "pine"
	| "spruce"
	| "sapling"
	| "stump"
	| "rock"
	| "bush"
	| "log"
	| "mushrooms"
	| "grass"

export interface Plant {
	kind: Growth
	x: number
	z: number
	seed: number
	/** Canopy scale, with smaller trees near the machines. */
	size: number
	/** Distance outside the nearest zone. */
	gap: number
}

/** Woods shaped by a distance field to the zones plus low-frequency noise: groves hug some
 * zones, meadow bays open by others, lobes reach outward and the beach stays clear.
 * The gaps between zones get small planting wherever no belt runs. */
export function forestPlan(world: World, marks: Landmarks, ground: Ground) {
	const { meadow } = world
	const extent = Num.ReducerMax.combineAll(meadow.radii)
	const step = 1.15
	const cells = Math.ceil(Num.divideUnsafe(Num.multiply(extent, 2), step))
	return Arr.filter(
		Array.from({ length: Num.multiply(cells, cells) }, (_, n): Plant | null => {
			const gx = Num.sum(Num.subtract(meadow.cx, extent), Num.multiply(Num.remainder(n, cells), step)),
				gz = Num.sum(
					Num.subtract(meadow.cz, extent),
					Num.multiply(Math.floor(Num.divideUnsafe(n, cells)), step),
				)
			const x = Num.sum(gx, Num.multiply(Num.subtract(hash(gx, gz), 0.5), 0.8)),
				z = Num.sum(gz, Num.multiply(Num.subtract(hash(gz, gx), 0.5), 0.8))
			const out = -meadow.rim(x, z)
			if (out > -0.3) return null
			const gap = zoneGap(world.zones, x, z)
			if (gap < 0.35) return null
			const belt = beltGap(world.belts, x, z)
			if (belt < 0.75 || creekGap(world.creek, x, z) < 0.45 || blocked(marks, x, z)) return null
			if (onLand(world, x, z, 0.4) || underfoot(ground, x, z, 0.3)) return null
			const grove = fbm(Num.sum(Num.multiply(x, 0.2), 11), Num.subtract(Num.multiply(z, 0.2), 4))
			const chance = Num.sum(Num.multiply(smoothstep(0.28, 0.65, grove), 0.92), gap < 0.9 ? 0.15 : 0)
			if (hash(Num.multiply(x, 3.1), Num.multiply(z, 0.7)) > chance) return null
			const seed = hash(Num.multiply(x, 1.7), z),
				roll = hash(z, Num.multiply(x, 2.3))
			// Trees need room for their crowns; tight spots by zones and belts get low growth only.
			const tight = gap < 0.9 || belt < 1.1
			const kind = tight ? low(roll) : seed < 0.3 ? undergrowth(roll) : canopy(roll)
			const size = tight ? 0.85 : Num.sum(1, Num.multiply(0.52, smoothstep(1, 3.5, gap)))
			return { kind, x, z, seed, size, gap }
		}),
		(plant): plant is Plant => plant !== null,
	)
}

const canopy = (roll: number): Growth =>
	roll < 0.2
		? "pine"
		: roll < 0.32
			? "spruce"
			: roll < 0.44
				? "birch"
				: roll < 0.5
					? "sapling"
					: roll < 0.54
						? "stump"
						: "maple"

const undergrowth = (roll: number): Growth =>
	roll < 0.28 ? "rock" : roll < 0.55 ? "bush" : roll < 0.66 ? "log" : roll < 0.76 ? "mushrooms" : "grass"

const low = (roll: number): Growth =>
	roll < 0.35 ? "grass" : roll < 0.65 ? "bush" : roll < 0.85 ? "rock" : "sapling"

/** Open meadow ground for tufts and flowers: off the zones, belts, water and landmarks. */
export const openGround = (world: World, marks: Landmarks, ground: Ground, x: number, z: number) =>
	zoneGap(world.zones, x, z) >= 0.35 &&
	beltGap(world.belts, x, z) >= 0.75 &&
	creekGap(world.creek, x, z) >= 0.3 &&
	!blocked(marks, x, z) &&
	!onLand(world, x, z, 0.2) &&
	!underfoot(ground, x, z, 0.1)

/** On a mound or a footpath, give or take `margin`. */
const underfoot = (ground: Ground, x: number, z: number, margin: number) =>
	ground.pathGap(x, z) < Num.sum(0.25, margin) ||
	Arr.some(ground.mounds, (layers) => (layers[0]?.rim(x, z) ?? -1) > -margin)

type Point = readonly [number, number]

/** Low mounds in the outer meadow and footpaths out to the campfire and the dock. */
export function groundOf(world: World, marks: Landmarks) {
	const { meadow } = world
	const landmarks: Point[] = Arr.map(
		[marks.campfire, marks.dock.at, marks.bridge.at, marks.deer, marks.fox, marks.perch],
		([x, , z]) => [x, z] as const,
	)
	const footpath = (end: Point) => {
		const bearing = Math.atan2(Num.subtract(end[1], meadow.cz), Num.subtract(end[0], meadow.cx))
		return Option.getOrNull(
			Arr.findFirst(
				Arr.map([-0.4, 0.4], (turn) => trail(along(world, Num.sum(bearing, turn), 1.1), end)),
				(points) =>
					Arr.every(
						points,
						([x, z], i) => i > Num.subtract(points.length, 4) || walkable(world, x, z),
					),
			),
		)
	}
	const paths = Arr.filter(
		[footpath([marks.campfire[0], marks.campfire[2]]), footpath([marks.dock.at[0], marks.dock.at[2]])],
		(path): path is Point[] => path !== null,
	)
	const pathGap = (x: number, z: number) =>
		Arr.reduce(paths.flat(), Infinity, (gap, [px, pz]) =>
			Num.ReducerMin.combine(gap, Math.hypot(Num.subtract(x, px), Num.subtract(z, pz))),
		)
	const clearMounds = Arr.filter(
		Array.from({ length: 24 }, (_, i) => {
			const radius = Num.sum(0.9, Num.multiply(hash(i, 3.3), 0.5))
			const [x, z] = meadow.point(
				Num.multiply(Num.multiply(hash(i, 9.9), Math.PI), 2),
				Num.sum(Num.sum(0.8, Num.multiply(hash(5.5, i), 1.8)), radius),
			)
			const room = Num.multiply(radius, 1.3)
			const clear =
				zoneGap(world.zones, x, z) >= Num.sum(room, 0.9) &&
				beltGap(world.belts, x, z) >= Num.sum(room, 0.75) &&
				creekGap(world.creek, x, z) >= Num.sum(room, 0.3) &&
				!onLand(world, x, z, Num.sum(room, 0.3)) &&
				pathGap(x, z) >= Num.sum(room, 0.3) &&
				Arr.every(
					landmarks,
					([lx, lz]) => Math.hypot(Num.subtract(x, lx), Num.subtract(z, lz)) >= Num.sum(room, 0.8),
				)
			return clear ? { x, z, radius, steps: Num.sum(1, Math.floor(Num.multiply(hash(z, x), 2))) } : null
		}),
		(mound): mound is { x: number; z: number; radius: number; steps: number } => mound !== null,
	)
	const mounds = Arr.map(
		Arr.filter(clearMounds, (mound, i) =>
			Arr.every(
				clearMounds.slice(0, i),
				(other) => Math.hypot(Num.subtract(mound.x, other.x), Num.subtract(mound.z, other.z)) > 3.5,
			),
		).slice(0, 3),
		(mound, i) =>
			Array.from({ length: mound.steps }, (_, step) =>
				blob(
					mound.x,
					mound.z,
					Num.multiply(mound.radius, Num.subtract(1, Num.multiply(step, 0.45))),
					0.25,
					Num.sum(8.3, Num.multiply(i, 1.7)),
					24,
				),
			),
	)
	return { paths, mounds, pathGap }
}

export type Ground = ReturnType<typeof groundOf>

/** Paths keep off zones and belts with room to spare, and off the water and the hill. */
function walkable(world: World, x: number, z: number) {
	return (
		zoneGap(world.zones, x, z) >= 0.9 &&
		beltGap(world.belts, x, z) >= 0.9 &&
		creekGap(world.creek, x, z) >= 0.3 &&
		world.lake.rim(x, z) < -0.1 &&
		(world.hill[0]?.rim(x, z) ?? -1) < -0.3
	)
}

/** A winding trail: a bowed curve between two points with a little noise along it. */
function trail([ax, az]: Point, [bx, bz]: Point): Point[] {
	const length = nonZeroOr(Math.hypot(Num.subtract(bx, ax), Num.subtract(bz, az)), 1)
	const [px, pz] = [
		Num.divideUnsafe(-Num.subtract(bz, az), length),
		Num.divideUnsafe(Num.subtract(bx, ax), length),
	]
	const bow = Num.multiply(
		Num.multiply(Num.subtract(hash(ax, bz), 0.5), 2),
		Num.ReducerMin.combine(1.2, Num.multiply(length, 0.3)),
	)
	const count = Num.ReducerMax.combine(6, Math.ceil(Num.divideUnsafe(length, 0.3)))
	return Array.from({ length: Num.increment(count) }, (_, i) => {
		const t = Num.divideUnsafe(i, count)
		const sway = Num.sum(
			Num.multiply(Num.multiply(Num.multiply(bow, 4), t), Num.subtract(1, t)),
			Num.multiply(
				Num.multiply(
					Num.subtract(
						fbm(Num.sum(ax, Num.multiply(t, 3)), Num.subtract(az, Num.multiply(t, 3))),
						0.5,
					),
					0.35,
				),
				Math.sin(Num.multiply(Math.PI, t)),
			),
		)
		return [
			Num.sum(Num.sum(ax, Num.multiply(Num.subtract(bx, ax), t)), Num.multiply(px, sway)),
			Num.sum(Num.sum(az, Num.multiply(Num.subtract(bz, az), t)), Num.multiply(pz, sway)),
		] as const
	})
}
