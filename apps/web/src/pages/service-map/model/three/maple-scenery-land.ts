import { fade, type InkPalette } from "./appearance"
import { drawPlant, placer } from "./maple-scenery"
import type { Blob } from "./maple-scenery-field"
import { hash, type Prototypes, type Sketch } from "./maple-scenery-sketch"
import type { Vec3 } from "./types"
import { Number as Num, Array as Arr } from "effect"
import { nonZeroOr } from "@maple/ui/lib/number"

/** The meadow floor's height; terrain steps up from here. */
const BASE = -0.15

/** One terrace: a noisy outline extruded from y0 to y1, mossy top and shaded walls,
 * inked round both rims with a few vertical strokes on the walls the camera sees.
 * `side` picks each wall's colour from its outward direction. */
function terrace(
	sketch: Sketch,
	layer: Blob,
	y0: number,
	y1: number,
	top: string,
	side: (nx: number, nz: number) => string,
) {
	const ring = layer.outline
	Arr.forEach(ring, ([ax, az], k) => {
		const [bx, bz] = ring[Num.remainder(Num.increment(k), ring.length)] ?? [ax, az]
		// Fan wound so the top faces up; walls wound so they face outward.
		sketch.flat([layer.cx, y1, layer.cz, bx, y1, bz, ax, y1, az], top)
		const length = nonZeroOr(Math.hypot(Num.subtract(bx, ax), Num.subtract(bz, az)), 1)
		const wall = side(
			Num.divideUnsafe(Num.subtract(bz, az), length),
			Num.divideUnsafe(-Num.subtract(bx, ax), length),
		)
		sketch.facets([ax, y0, az, ax, y1, az, bx, y0, bz, bx, y0, bz, ax, y1, az, bx, y1, bz], wall)
		sketch.lines([ax, y1, az, bx, y1, bz, ax, y0, az, bx, y0, bz])
		const facing =
			Num.sum(Num.subtract(ax, layer.cx), Num.subtract(az, layer.cz)) > Num.multiply(layer.radius, 0.4)
		if (Num.remainder(k, 4) === 0 && facing) sketch.lines([ax, y0, az, ax, y1, az])
	})
}

const stepHeight = (i: number, x: number) => Num.sum(0.34, Num.multiply(hash(i, x), 0.14))

/** The drawing, beacon and its click target use the very same summit. */
export function towerBase(hill: readonly Blob[]): Vec3 | null {
	const foot = hill[0],
		crown = hill.at(-1)
	if (!foot || !crown) return null
	const y = Arr.reduce(hill, BASE, (height, _, i) => Num.sum(height, stepHeight(i, foot.cx)))
	const offset = Num.multiply(
		Num.multiply(crown.radiusAt(Num.divideUnsafe(Math.PI, 4)), 0.15),
		Math.SQRT1_2,
	)
	return [Num.sum(crown.cx, offset), y, Num.sum(crown.cz, offset)]
}

/** The outcrop: stone faces where the steps crowd together, soil and moss where they
 * climb gently, rock ledges and boulders on the steps, trees, stair stones and a bench. */
export function drawHill(sketch: Sketch, stock: Prototypes, palette: InkPalette, hill: ReadonlyArray<Blob>) {
	const foot = hill[0],
		crown = hill.at(-1)
	if (foot === undefined || !crown) return
	const heights = Arr.map(hill, (_, i) => stepHeight(i, foot.cx))
	const level = (i: number) =>
		Num.sum(
			BASE,
			Arr.reduce(heights.slice(0, i), 0, (sum, h) => Num.sum(sum, h)),
		)
	// The steep face is the side the upper steps crowd toward.
	const sx = Num.subtract(crown.cx, foot.cx),
		sz = Num.subtract(crown.cz, foot.cz)
	const reach = nonZeroOr(Math.hypot(sx, sz), 1)
	const steepness = (nx: number, nz: number) =>
		Num.divideUnsafe(Num.sum(Num.multiply(nx, sx), Num.multiply(nz, sz)), reach)
	const moss = fade(palette.plinth, palette.evergreen, 0.35)
	Arr.forEach(hill, (layer, i) =>
		terrace(sketch, layer, level(i), level(Num.increment(i)), moss, (nx, nz) =>
			steepness(nx, nz) > 0.1 || i > 1 ? palette.stone : palette.soil,
		),
	)
	Arr.forEach(hill, (layer, i) => {
		const next = hill[Num.increment(i)]
		const y = level(Num.increment(i))
		// Exposed ledges: rocks half sunk along each step's steep rim.
		Arr.forEach(layer.outline, ([x, z], k) => {
			const [nx, nz] = [Num.subtract(x, layer.cx), Num.subtract(z, layer.cz)]
			const n = nonZeroOr(Math.hypot(nx, nz), 1)
			if (
				Num.remainder(k, 3) !== 0 ||
				steepness(Num.divideUnsafe(nx, n), Num.divideUnsafe(nz, n)) < 0.3
			)
				return
			const seed = hash(x, Num.sum(z, i))
			sketch.solid(stock.rock, {
				position: [
					Num.subtract(x, Num.multiply(Num.divideUnsafe(nx, n), 0.12)),
					Num.subtract(y, 0.04),
					Num.subtract(z, Num.multiply(Num.divideUnsafe(nz, n), 0.12)),
				],
				rotation: [0, Num.multiply(seed, 6), 0],
				scale: [Num.sum(1, Num.multiply(seed, 0.6)), 0.7, 0.9],
				color: palette.stone,
			})
		})
		// Open ground on this step: inside it, clear of the step above.
		const open = (angle: number, depth: number) => {
			const r = Num.multiply(layer.radiusAt(angle), depth)
			const x = Num.sum(layer.cx, Num.multiply(Math.cos(angle), r)),
				z = Num.sum(layer.cz, Num.multiply(Math.sin(angle), r))
			return next === undefined || next.rim(x, z) < -0.3 ? ([x, z] as const) : null
		}
		return drawStep(sketch, stock, palette, i, hill.length, y, open)
	})
	drawStair(sketch, stock, palette, hill, level, steepness)
	const base = towerBase(hill)
	if (base) drawTower(sketch, stock, palette, base)
}

/** A low mound in the meadow: one or two grassy steps tall enough to show a soil bank,
 * with a bush and a few tufts on top. */
export function drawMound(
	sketch: Sketch,
	stock: Prototypes,
	palette: InkPalette,
	layers: ReadonlyArray<Blob>,
) {
	const top = fade(palette.plinth, palette.evergreen, 0.15)
	const rise = 0.2
	Arr.forEach(layers, (layer, i) =>
		terrace(
			sketch,
			layer,
			Num.sum(BASE, Num.multiply(i, rise)),
			Num.sum(BASE, Num.multiply(Num.increment(i), rise)),
			top,
			() => palette.soil,
		),
	)
	const crown = layers.at(-1)
	if (!crown) return
	const y = Num.sum(BASE, Num.multiply(layers.length, rise))
	const seed = hash(crown.cx, crown.cz)
	const bush = { kind: "bush", x: crown.cx, z: crown.cz, seed, size: 0.9, gap: 9 } as const
	drawPlant(sketch, stock, palette, bush, y)
	for (let k = 0; k < 3; k = Num.increment(k)) {
		const angle = Num.sum(Num.multiply(seed, 6), Num.multiply(k, 2.1))
		const r = Num.multiply(crown.radiusAt(angle), 0.6)
		const grass = {
			kind: "grass" as const,
			x: Num.sum(crown.cx, Num.multiply(Math.cos(angle), r)),
			z: Num.sum(crown.cz, Num.multiply(Math.sin(angle), r)),
		}
		drawPlant(sketch, stock, palette, { ...grass, seed: hash(k, seed), size: 1, gap: 9 }, y)
	}
}

/** The lake: open water with an inked shore, reeds in clumps along it and a few lily pads. */
export function drawLake(
	sketch: Sketch,
	stock: Prototypes,
	palette: InkPalette,
	lake: Blob,
	water: (face: number[]) => void,
) {
	const y = Num.sum(BASE, 0.018)
	Arr.forEach(lake.outline, ([ax, az], k) => {
		const [bx, bz] = lake.outline[Num.remainder(Num.increment(k), lake.outline.length)] ?? [ax, az]
		water([lake.cx, y, lake.cz, bx, y, bz, ax, y, az])
		sketch.lines([ax, y, az, bx, y, bz])
		if (hash(k, 7.7) < 0.8) return
		// A clump of reeds just inside the shore, cattail heads on two of them.
		const [rx, rz] = [
			Num.sum(ax, Num.multiply(Num.subtract(lake.cx, ax), 0.06)),
			Num.sum(az, Num.multiply(Num.subtract(lake.cz, az), 0.06)),
		]
		const { part, stroke } = placer(sketch, [rx, y, rz], Num.multiply(hash(ax, az), 6))
		stroke([
			[0, 0, 0],
			[-0.04, 0.34, 0],
			[0.05, 0, 0.03],
			[0.07, 0.42, 0.03],
			[-0.05, 0, -0.04],
			[-0.1, 0.26, -0.06],
		])
		part(stock.box, [-0.035, 0.32, 0], [0.03, 0.08, 0.03], palette.trunk)
		part(stock.box, [0.068, 0.4, 0.03], [0.03, 0.08, 0.03], palette.trunk)
	})
	for (let i = 0; i < 5; i = Num.increment(i)) {
		const angle = Num.multiply(Num.multiply(hash(i, 1.1), Math.PI), 2)
		const r = Num.multiply(lake.radiusAt(angle), Num.sum(0.35, Num.multiply(hash(1.3, i), 0.4)))
		const x = Num.sum(lake.cx, Num.multiply(Math.cos(angle), r)),
			z = Num.sum(lake.cz, Num.multiply(Math.sin(angle), r))
		sketch.solid(stock.log, {
			position: [x, Num.sum(y, 0.006), z],
			scale: [0.13, 0.012, 0.13],
			color: palette.evergreen,
		})
		if (Num.remainder(i, 2) === 0)
			sketch.solid(stock.box, {
				position: [Num.sum(x, 0.04), Num.sum(y, 0.03), z],
				scale: 0.045,
				color: palette.birch,
			})
	}
}

/** A small plank dock running from the shore out over the water along `yaw`. */
export function drawDock(sketch: Sketch, stock: Prototypes, palette: InkPalette, at: Vec3, yaw: number) {
	const { part } = placer(sketch, at, yaw)
	for (let i = 0; i < 6; i = Num.increment(i))
		part(stock.box, [0, 0.12, Num.sum(-0.1, Num.multiply(i, 0.22))], [0.56, 0.04, 0.19], palette.kraft)
	for (const x of [-0.25, 0.25])
		for (const z of [-0.1, 1.0]) part(stock.box, [x, 0.1, z], [0.06, 0.3, 0.06], palette.trunk)
}

/** A dirt footpath: a flat soil ribbon with a soft, broken ink edge. */
export function drawPath(
	sketch: Sketch,
	palette: InkPalette,
	points: ReadonlyArray<readonly [number, number]>,
) {
	const y = Num.sum(BASE, 0.006)
	const edge = (i: number) => {
		const [x, z] = points[i] ?? [0, 0]
		const [ax, az] = points[Num.ReducerMax.combine(0, Num.decrement(i))] ?? [x, z],
			[bx, bz] = points[Num.ReducerMin.combine(Num.decrement(points.length), Num.increment(i))] ?? [
				x,
				z,
			]
		const length = nonZeroOr(Math.hypot(Num.subtract(bx, ax), Num.subtract(bz, az)), 1)
		const [nx, nz] = [
			Num.divideUnsafe(Num.subtract(bz, az), length),
			Num.divideUnsafe(-Num.subtract(bx, ax), length),
		]
		// Narrow at both ends, so the path tapers into the grass.
		const w = Num.sum(
			Num.multiply(
				0.17,
				Num.ReducerMin.combineAll([
					1,
					Num.divideUnsafe(i, 3),
					Num.divideUnsafe(Num.subtract(Num.decrement(points.length), i), 3),
				]),
			),
			0.03,
		)
		return {
			left: [Num.sum(x, Num.multiply(nx, w)), y, Num.sum(z, Num.multiply(nz, w))],
			right: [Num.subtract(x, Num.multiply(nx, w)), y, Num.subtract(z, Num.multiply(nz, w))],
		} as const
	}
	for (let i = 0; Num.increment(i) < points.length; i = Num.increment(i)) {
		const a = edge(i),
			b = edge(Num.increment(i))
		sketch.flat([...a.left, ...a.right, ...b.left, ...b.left, ...a.right, ...b.right], palette.soil)
		if (Num.remainder(i, 2) === 0) sketch.lines([...a.left, ...b.left])
		if (Num.remainder(i, 2) === 1) sketch.lines([...a.right, ...b.right])
	}
}

/** Trees and rocks on one step: maples low down, pines higher up, a lighthouse on top. */
function drawStep(
	sketch: Sketch,
	stock: Prototypes,
	palette: InkPalette,
	i: number,
	count: number,
	y: number,
	open: (angle: number, depth: number) => readonly [number, number] | null,
) {
	const candidates = Arr.filter(
		Array.from({ length: 12 }, (_, k) =>
			open(Num.sum(Num.multiply(Num.multiply(Num.divideUnsafe(k, 12), Math.PI), 2), i), 0.62),
		),
		(spot): spot is readonly [number, number] => spot !== null,
	).sort(([ax, az], [bx, bz]) => Num.subtract(hash(ax, az), hash(bx, bz)))
	const spots = Arr.filter(candidates, ([x, z], k) =>
		Arr.every(
			candidates.slice(0, k),
			([ox, oz]) => Math.hypot(Num.subtract(x, ox), Num.subtract(z, oz)) > 0.8,
		),
	)
	const top = i === Num.decrement(count)
	const trees = top ? 0 : i === 0 || i === Num.subtract(count, 2) ? 2 : 1
	Arr.forEach(spots.slice(0, trees), ([x, z], k) => {
		const kind = i === 0 ? "maple" : Num.remainder(k, 2) === 0 ? "pine" : "spruce"
		drawPlant(
			sketch,
			stock,
			palette,
			{ kind, x, z, seed: hash(x, z), size: i === 0 ? 0.9 : 0.8, gap: 9 },
			y,
		)
	})
	const rock = spots[trees]
	if (rock !== undefined && !top)
		sketch.solid(stock.rock, {
			position: [rock[0], Num.sum(y, 0.06), rock[1]],
			rotation: [0, Num.multiply(hash(rock[0], 1), 6), 0],
			scale: [1.2, 0.75, 1],
			color: palette.stone,
		})
}

/** The gallery rail wraps around the lantern, below the rotating light. */
function drawTower(sketch: Sketch, stock: Prototypes, palette: InkPalette, base: Vec3) {
	const { part, stroke } = placer(sketch, base, Num.divideUnsafe(Math.PI, 4))
	const red = palette.foliage[0] ?? palette.soil
	for (let k = 0; k < 4; k = Num.increment(k)) {
		const radius = Num.subtract(0.58, Num.multiply(k, 0.055))
		part(
			stock.log,
			[0, Num.sum(0.34, Num.multiply(0.67, k)), 0],
			[radius, 0.68, radius],
			Num.remainder(k, 2) === 0 ? palette.birch : red,
		)
	}
	part(stock.box, [0, 0.34, 0.55], [0.33, 0.67, 0.08], palette.iron)
	part(stock.log, [0, 2.74, 0], [0.64, 0.16, 0.64], palette.iron)
	part(stock.log, [0, 3.15, 0], [0.4, 0.7, 0.4], fade(palette.water, palette.iron, 0.56))
	part(stock.log, [0, 3.49, 0], [0.55, 0.075, 0.55], palette.iron)
	const rail = (i: number): Vec3 => [
		Num.multiply(0.595, Math.sin(Num.divideUnsafe(Num.multiply(i, Math.PI), 6))),
		3.045,
		Num.multiply(0.595, Math.cos(Num.divideUnsafe(Num.multiply(i, Math.PI), 6))),
	]
	for (let i = 0; i < 12; i = Num.increment(i)) {
		const [x, , z] = rail(i)
		stroke([[x, 2.77, z], rail(i), rail(i), rail(Num.increment(i))])
	}
	for (const h of [1.01, 1.7, 2.37]) {
		part(
			stock.box,
			[0, h, Num.subtract(0.573, Num.multiply(h, 0.078))],
			[0.115, 0.22, 0.065],
			palette.iron,
		)
	}
	for (const dx of [-0.31, 0.31]) part(stock.box, [dx, 3.15, 0.21], [0.05, 0.7, 0.05], palette.iron)
	part(stock.tier, [0, 3.83, 0], [0.66, 0.7, 0.66], red)
	part(stock.bud, [0, 4.24, 0], 0.7, palette.glow)
}

/** Stone stairs up the gentle flank, two blocks at each step's edge. */
function drawStair(
	sketch: Sketch,
	stock: Prototypes,
	palette: InkPalette,
	hill: ReadonlyArray<Blob>,
	level: (i: number) => number,
	steepness: (nx: number, nz: number) => number,
) {
	const angles = Array.from({ length: 24 }, (_, k) =>
		Num.multiply(Num.multiply(Num.divideUnsafe(k, 24), Math.PI), 2),
	)
	const gentle = Arr.reduce(angles.slice(1), 0, (best, angle) =>
		steepness(Math.cos(angle), Math.sin(angle)) < steepness(Math.cos(best), Math.sin(best))
			? angle
			: best,
	)
	const [ox, oz] = [Math.cos(gentle), Math.sin(gentle)]
	Arr.forEach(hill, (layer, i) => {
		const r = layer.radiusAt(gentle)
		const x = Num.sum(layer.cx, Num.multiply(ox, r)),
			z = Num.sum(layer.cz, Num.multiply(oz, r))
		const y0 = level(i),
			h = Num.subtract(level(Num.increment(i)), y0)
		const { part } = placer(sketch, [x, y0, z], Math.atan2(ox, oz))
		part(stock.box, [0, Num.divideUnsafe(h, 6), 0.28], [0.34, Num.divideUnsafe(h, 3), 0.2], palette.stone)
		part(
			stock.box,
			[0, Num.divideUnsafe(h, 3), 0.1],
			[0.34, Num.divideUnsafe(Num.multiply(h, 2), 3), 0.18],
			palette.stone,
		)
	})
}
