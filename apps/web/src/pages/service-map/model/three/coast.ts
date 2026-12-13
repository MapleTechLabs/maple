import * as Num from "effect/Number"
import { prototypes, type Sketch, type Prototypes } from "./maple-scenery-sketch"
import { placer } from "./maple-scenery"
import { fade, type InkPalette } from "./appearance"
import type { Creek, Meadow } from "./maple-scenery-field"
import { sketchDrawing, type Running, type Scope, type Vec3 } from "./kit"

export const SEA = -0.98

/** The width of the beach varies around the island. Water and sand use
 * this same contour so foam never swims away from the waterline. */
export function shoreline(meadow: Meadow, i: number, offset = 0.72) {
	const theta = Num.multiply(Num.multiply(Num.divideUnsafe(i, meadow.count), Math.PI), 2)
	return meadow.point(
		theta,
		Num.multiply(
			-offset,
			Num.sum(
				Num.sum(1, Num.multiply(0.19, Math.sin(Num.multiply(11, theta)))),
				Num.multiply(0.13, Math.cos(Num.multiply(17, theta))),
			),
		),
	)
}

/** Extrude the meadow into shelves of turf, rock, sand and shallow water. Adjacent
 * strips share their vertices, including where the coast curves back on itself. */
export function drawCoast(sketch: Sketch, stock: Prototypes, meadow: Meadow, palette: InkPalette) {
	const { night, soil, stone, evergreen } = palette
	const sand = night ? "#98735e" : "#ffd999"
	const tiers = [
		[0, -0.15, evergreen],
		[0.04, -0.32, evergreen],
		[0.13, -0.37, soil],
		[0.21, -0.73, fade(soil, stone, 0.28)],
		[0.42, -0.76, sand],
		[0.58, -0.84, sand],
		[0.72, SEA, fade(sand, soil, 0.28)],
		[0.9, Num.subtract(SEA, 0.18), soil],
	] as const
	const rim = (i: number, tier: (typeof tiers)[number]): Vec3 => {
		const [x, z] = shoreline(meadow, i, tier[0])
		return [x, tier[1], z]
	}
	for (let i = 0; i < meadow.count; i = Num.increment(i)) {
		// Basalt outcrops and small chips break up long strips of sand.
		if (Num.remainder(i, 7) === 1) {
			for (let j = 0; j < 4; j = Num.increment(j)) {
				const size = Num.sum(0.48, Num.multiply(0.35, Math.cos(Num.sum(i, Num.multiply(j, 3)))))
				const [x, z] = shoreline(
					meadow,
					Num.sum(i, Num.multiply(0.16, j)),
					Num.sum(0.4, Num.multiply(0.44, size)),
				)
				sketch.solid(stock.rock, {
					position: [x, Num.sum(SEA, 0.085), z],
					scale: [Num.multiply(size, 1.6), size, Num.multiply(size, 1.3)],
					rotation: [0, Num.sum(i, j), 0],
					color: Num.remainder(j, 2) === 0 ? stone : fade(stone, soil, 0.42),
					outline: false,
				})
			}
		}
		let a = rim(i, tiers[0]),
			b = rim(Num.increment(i), tiers[0])
		for (const tier of tiers.slice(1)) {
			const c = rim(i, tier),
				d = rim(Num.increment(i), tier)
			sketch.facets([...a, ...b, ...c, ...b, ...d, ...c], tier[2])
			a = c
			b = d
		}
	}
}

export const anchorage = (meadow: Meadow) => meadow.point(Num.multiply(Math.PI, 0.428), -4.7)

/** One small sloop moored outside the near shore, sails and pennant cut
 * from the same sketch as its clinker hull. */
export function sloop(scope: Scope, meadow: Meadow, palette: InkPalette, running: Running) {
	const hull = sketchDrawing((s) => {
		const kit = prototypes()
		const { part, stroke } = placer(s, [0, 0, 0], 0)
		part(kit.log, [0, 0, 0], [1.2, 0.29, 0.42], palette.trunk)
		part(kit.log, [0, 0.17, 0], [1.23, 0.1, 0.43], palette.tape)
		part(kit.box, [0, 1.32, 0], [0.06, 2.4, 0.06], palette.trunk)
		// Rub rail, cockpit, cleats and a row of bronze-rimmed ports.
		part(kit.log, [0, 0.104, 0], [1.235, 0.046, 0.446], palette.gifts[0] ?? palette.soil)
		part(kit.box, [-0.42, 0.259, 0], [0.57, 0.087, 0.44], palette.trunk)
		part(kit.box, [-0.42, 0.302, 0], [0.44, 0.032, 0.315], palette.kraft)
		for (const x of [-0.61, -0.32, 0.25, 0.54]) {
			const z = Num.subtract(0.421, Num.multiply(Math.abs(x), 0.082))
			for (const ring of [true, false]) {
				s.solid(kit.log, {
					position: [x, 0.035, Num.sum(z, ring ? 0 : 0.016)],
					scale: ring ? [0.065, 0.058, 0.065] : [0.042, 0.046, 0.042],
					rotation: [Num.divideUnsafe(Math.PI, 2), 0, 0],
					color: ring ? palette.kraft : palette.ink,
					outline: false,
				})
			}
		}
		for (const x of [-0.8, 0.82]) {
			part(kit.box, [x, 0.286, 0.043], [0.054, 0.155, 0.05], palette.trunk)
			part(kit.box, [x, 0.354, 0.043], [0.12, 0.042, 0.044], palette.iron)
			stroke([
				[x, 0.353, 0.043],
				[0, 2.214, 0],
			])
		}
		part(kit.box, [0.555, 0.438, 0.073], [1.123, 0.042, 0.049], palette.trunk, [0, -0.12, 0])
		const sail = (a: Vec3, b: Vec3, c: Vec3, color: string) => {
			s.flat([...a, ...b, ...c, ...a, ...c, ...b], color)
			s.lines([...a, ...b, ...b, ...c, ...c, ...a])
		}
		sail([0.08, 0.45, 0], [0.08, 2.18, 0], [1.04, 0.45, 0.12], palette.birch)
		sail([-0.08, 0.45, 0], [-0.08, 1.9, 0], [-0.9, 0.45, 0.14], palette.gifts[0] ?? palette.soil)
		// Reef bands follow the rake of the mainsail.
		for (const y of [0.57, 0.72]) {
			const width = Num.divideUnsafe(Num.multiply(Num.subtract(2.18, y), 0.96), 1.73)
			const patch = [
				[0.08, y, 0.009],
				[Num.sum(0.08, width), y, Num.sum(0.009, Num.multiply(width, 0.125))],
				[
					Num.subtract(Num.sum(0.08, width), 0.038),
					Num.sum(y, 0.07),
					Num.sum(0.005, Num.multiply(width, 0.125)),
				],
				[0.08, Num.sum(y, 0.07), 0.009],
			] as const
			s.flat(
				[...patch[0], ...patch[1], ...patch[2], ...patch[0], ...patch[2], ...patch[3]],
				palette.gifts[0] ?? palette.soil,
			)
		}
		sail([0, 2.48, 0], [0, 2.21, 0], [-0.56, 2.37, 0], palette.glow)
		kit.dispose()
	}, palette.ink)
	const [x, z] = anchorage(meadow)
	hull.position.set(x, Num.sum(SEA, 0.07), z)
	hull.rotation.y = 0.46
	let clock = 0
	scope.frames.push((delta) => {
		if (running()) clock = Num.sum(clock, Num.ReducerMin.combine(delta, 0.05))
		hull.rotation.z = Num.multiply(0.07, Math.sin(Num.multiply(clock, 1.6)))
		hull.position.y = Num.sum(Num.sum(SEA, 0.07), Num.multiply(Math.sin(Num.multiply(clock, 2.7)), 0.065))
	})
	return hull
}

/** Turn the last reach of the creek out over the lip and drop it into
 * the tide. Use the same strip coordinates so ripples follow the turn. */
export function spillway(
	sketch: Sketch,
	stock: Prototypes,
	meadow: Meadow,
	creek: Creek,
	floor: number,
	palette: InkPalette,
	stream: (triangles: number[], a: number, b: number) => void,
) {
	const end = creek.samples.at(-1)
	if (end === undefined) return
	const { x, z, nx, nz, w } = end
	let left: Vec3 = [
			Num.sum(x, Num.multiply(nx, w)),
			Num.sum(floor, 0.005),
			Num.sum(z, Num.multiply(nz, w)),
		],
		right: Vec3 = [
			Num.subtract(x, Num.multiply(nx, w)),
			Num.sum(floor, 0.005),
			Num.subtract(z, Num.multiply(nz, w)),
		]
	const theta = Math.atan2(Num.subtract(z, meadow.cz), Num.subtract(x, meadow.cx))
	const dx = Math.cos(theta),
		dz = Math.sin(theta)
	const [rimX, rimZ] = meadow.point(theta)
	let s = creek.length
	for (const [reach, y, width] of [
		[0.28, Num.sum(floor, 0.005), 0.32],
		[0.56, -0.197, 0.29],
		[0.76, -0.38, 0.26],
		[0.94, -0.77, 0.25],
		[1.16, Num.subtract(SEA, 0.035), 0.4],
	] as const) {
		const at = (side: number): Vec3 => [
			Num.subtract(Num.sum(rimX, Num.multiply(reach, dx)), Num.multiply(Num.multiply(dz, width), side)),
			y,
			Num.sum(Num.sum(rimZ, Num.multiply(reach, dz)), Num.multiply(Num.multiply(dx, width), side)),
		]
		const a = at(-1),
			b = at(1)
		const next = Num.sum(
			s,
			Math.hypot(Num.subtract(a[0], left[0]), Num.subtract(a[1], left[1]), Num.subtract(a[2], left[2])),
		)
		stream([...left, ...right, ...a, ...a, ...right, ...b], s, next)
		left = a
		right = b
		s = next
		for (const side of [-1, 1]) {
			const [px, py, pz] = at(Num.multiply(side, 1.3))
			sketch.solid(stock.rock, {
				position: [px, Num.subtract(py, 0.105), pz],
				scale: [1.28, 1.31, 0.91],
				rotation: [0.3, Num.sum(side, reach), 0],
				color: palette.stone,
				outline: false,
			})
		}
	}
}
