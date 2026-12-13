import type { FactoryLink } from "./factory-routing"
import { hash } from "./maple-scenery-sketch"
import type { District } from "./spatial-layout"
import { Number as Num, Array as Arr, Option } from "effect"
import { fractionalPart, nonZeroOr } from "@maple/ui/lib/number"

/** Zone rectangles on the ground plane: centre and half extents. */
export interface Zone {
	cx: number
	cz: number
	hw: number
	hd: number
}

export const zonesOf = (districts: ReadonlyArray<District>): Zone[] =>
	Arr.map(districts, (d) => ({
		cx: d.position[0],
		cz: d.position[2],
		hw: Num.divideUnsafe(d.width, 2),
		hd: Num.divideUnsafe(d.depth, 2),
	}))

/** Signed distance to the nearest zone rectangle: positive outside, negative inside. */
export function zoneGap(zones: ReadonlyArray<Zone>, x: number, z: number) {
	return Arr.reduce(zones, Infinity, (gap, zone) => {
		const dx = Num.subtract(Math.abs(Num.subtract(x, zone.cx)), zone.hw),
			dz = Num.subtract(Math.abs(Num.subtract(z, zone.cz)), zone.hd)
		const signed = Num.sum(
			Math.hypot(Num.ReducerMax.combine(dx, 0), Num.ReducerMax.combine(dz, 0)),
			Num.ReducerMin.combine(Num.ReducerMax.combine(dx, dz), 0),
		)
		return Num.ReducerMin.combine(gap, signed)
	})
}

/** Belt curves flattened to ground points about every 0.4 units, as [x, z] pairs. */
export function beltPoints(belts: ReadonlyArray<FactoryLink>) {
	return Arr.flatMap(belts, (belt) => {
		const count = Num.ReducerMax.combine(2, Math.ceil(Num.divideUnsafe(belt.curve.getLength(), 0.4)))
		// getPointAt only accepts t in [0, 1].
		return Array.from({ length: Num.increment(count) }, (_, i) => {
			const point = belt.curve.getPointAt(Num.ReducerMin.combine(1, Num.divideUnsafe(i, count)))
			return [point.x, point.z] as const
		})
	})
}

export type BeltPoints = ReturnType<typeof beltPoints>

export const beltGap = (points: BeltPoints, x: number, z: number) =>
	Arr.reduce(points, Infinity, (gap, [px, pz]) =>
		Num.ReducerMin.combine(gap, Math.hypot(Num.subtract(x, px), Num.subtract(z, pz))),
	)

/** Smooth value noise in [0, 1], seeded so a layout always grows the same land. */
export function noise(x: number, z: number) {
	const i = Math.floor(x),
		j = Math.floor(z)
	const fx = Num.subtract(x, i),
		fz = Num.subtract(z, j)
	const u = Num.multiply(Num.multiply(fx, fx), Num.subtract(3, Num.multiply(2, fx))),
		v = Num.multiply(Num.multiply(fz, fz), Num.subtract(3, Num.multiply(2, fz)))
	const corner = (a: number, b: number) =>
		hash(Num.sum(Num.multiply(a, 1.618), 0.31), Num.sum(Num.multiply(b, 2.414), 0.77))
	const a = corner(i, j),
		b = corner(Num.increment(i), j),
		c = corner(i, Num.increment(j)),
		d = corner(Num.increment(i), Num.increment(j))
	return Num.sum(
		Num.sum(Num.sum(a, Num.multiply(Num.subtract(b, a), u)), Num.multiply(Num.subtract(c, a), v)),
		Num.multiply(Num.multiply(Num.sum(Num.subtract(Num.subtract(a, b), c), d), u), v),
	)
}

/** Two octaves of noise: broad groves with some ragged detail. */
export const fbm = (x: number, z: number) =>
	Num.sum(
		Num.multiply(noise(x, z), 0.65),
		Num.multiply(
			noise(Num.sum(Num.multiply(x, 2.1), 5.3), Num.subtract(Num.multiply(z, 2.1), 1.7)),
			0.35,
		),
	)

export const smoothstep = (from: number, to: number, value: number) => {
	const t = Num.ReducerMin.combine(
		Num.ReducerMax.combine(Num.divideUnsafe(Num.subtract(value, from), Num.subtract(to, from)), 0),
		1,
	)
	return Num.multiply(Num.multiply(t, t), Num.subtract(3, Num.multiply(2, t)))
}

/** Moving average, so an outline has no spikes; `wrap` closes the loop, otherwise ends hold. */
export function soften(values: number[], passes: number, wrap = true) {
	const n = values.length
	const index = (i: number) =>
		wrap
			? Num.remainder(Num.sum(i, n), n)
			: Num.ReducerMin.combine(Num.ReducerMax.combine(i, 0), Num.decrement(n))
	return Arr.reduce(Array.from({ length: passes }), values, (current) =>
		Arr.map(current, (value, i) =>
			Num.divideUnsafe(
				Num.sum(
					Num.sum(current[index(Num.decrement(i))] ?? value, Num.multiply(value, 2)),
					current[index(Num.increment(i))] ?? value,
				),
				4,
			),
		),
	)
}

/** Bearings from the zones' centre (x = cos, z = sin) for the big landforms. Lake and hill
 * sit on the far side (-x, -z), so nothing tall stands between the camera and a machine. */
export function bearings(zones: ReadonlyArray<Zone>) {
	const jitter = Num.multiply(Num.subtract(hash(zones.length, 2.7), 0.5), 0.4)
	return {
		lake: Num.sum(Num.multiply(-0.38, Math.PI), jitter),
		hill: Num.sum(Num.multiply(-0.74, Math.PI), Num.multiply(jitter, 0.5)),
		bay: Num.subtract(Num.multiply(0.55, Math.PI), jitter),
	}
}

/** A smooth angular bump centred on `at`, wrapping round the circle. */
const bump = (theta: number, at: number, width: number) => {
	const diff = Math.atan2(Math.sin(Num.subtract(theta, at)), Math.cos(Num.subtract(theta, at)))
	return Math.exp(-(Num.divideUnsafe(diff, width) ** 2))
}

/** The meadow: a blobby outline round the zones, 3 to 7 units out depending on the noise.
 * Polar around the zones' centre, so every zone sits inside however the lobes fall. */
export function meadowOf(zones: ReadonlyArray<Zone>) {
	const xs = Arr.flatMap(zones, (z) => [Num.subtract(z.cx, z.hw), Num.sum(z.cx, z.hw)]),
		zs = Arr.flatMap(zones, (z) => [Num.subtract(z.cz, z.hd), Num.sum(z.cz, z.hd)])
	const cx = Num.divideUnsafe(Num.sum(Num.ReducerMin.combineAll(xs), Num.ReducerMax.combineAll(xs)), 2),
		cz = Num.divideUnsafe(Num.sum(Num.ReducerMin.combineAll(zs), Num.ReducerMax.combineAll(zs)), 2)
	const reach = Num.sum(
		Num.multiply(
			Num.ReducerMax.combineAll([
				...Arr.map(xs, (x) => Math.abs(Num.subtract(x, cx))),
				...Arr.map(zs, (z) => Math.abs(Num.subtract(z, cz))),
			]),
			1.5,
		),
		9,
	)
	const count = 120
	const raw = Array.from({ length: count }, (_, k) => {
		const theta = Num.multiply(Num.multiply(Num.divideUnsafe(k, count), Math.PI), 2)
		const { lake, hill, bay } = bearings(zones)
		// Big seeded lobes make the silhouette lopsided: a far reach for the lake, a
		// shoulder for the hill, and a bay pulled in close on one side.
		const margin = Num.ReducerMax.combine(
			2.2,
			Num.subtract(
				Num.sum(
					Num.sum(
						Num.sum(
							3,
							Num.multiply(
								3.5,
								fbm(
									Num.sum(Num.multiply(Math.cos(theta), 1.4), 7),
									Num.sum(Num.multiply(Math.sin(theta), 1.4), 3),
								),
							),
						),
						Num.multiply(5.5, bump(theta, lake, 0.5)),
					),
					Num.multiply(4.5, bump(theta, hill, 0.45)),
				),
				Num.multiply(3.2, bump(theta, bay, 0.55)),
			),
		)
		// The furthest point along the ray that is still within this margin of some zone.
		return Arr.reduce(
			Array.from({ length: Math.ceil(Num.divideUnsafe(reach, 0.25)) }, (_, i) => Num.multiply(i, 0.25)),
			0,
			(radius, step) =>
				zoneGap(
					zones,
					Num.sum(cx, Num.multiply(Math.cos(theta), step)),
					Num.sum(cz, Num.multiply(Math.sin(theta), step)),
				) <= margin
					? step
					: radius,
		)
	})
	const radii = soften(raw, 3)
	// A route can wrap around the end of a district and push a landmark
	// farther out. Reserve both rays bracketing each footprint before the
	// coast, creek and foam all sample this same contour.
	const enclose = (points: ReadonlyArray<readonly [number, number]>, margin: number) => {
		const limits = radii.slice()
		for (const [x, z] of points) {
			const angle = Math.atan2(Num.subtract(z, cz), Num.subtract(x, cx))
			const index = Math.floor(
				Num.multiply(Num.increment(Num.divideUnsafe(angle, Num.multiply(2, Math.PI))), count),
			)
			const distance = Num.sum(Math.hypot(Num.subtract(x, cx), Num.subtract(z, cz)), margin)
			for (let delta = -1; delta <= 2; delta = Num.increment(delta)) {
				const i = Num.remainder(Num.sum(index, delta), count)
				limits[i] = Num.ReducerMax.combine(limits[i] ?? 0, distance)
			}
		}
		const smooth = soften(limits, 3)
		for (const [i, r] of limits.entries()) radii[i] = Num.ReducerMax.combine(r, smooth[i] ?? r)
	}
	const radiusAt = (theta: number) => {
		const f = Num.multiply(
			fractionalPart(Num.increment(fractionalPart(Num.divideUnsafe(theta, Num.multiply(Math.PI, 2))))),
			count,
		)
		const i = Num.remainder(Math.floor(f), count)
		const a = radii[i] ?? 0,
			b = radii[Num.remainder(Num.increment(i), count)] ?? a
		return Num.sum(a, Num.multiply(Num.subtract(b, a), Num.subtract(f, Math.floor(f))))
	}
	/** Positive inside the meadow, negative beyond its edge, in rough units. */
	const rim = (x: number, z: number) =>
		Num.subtract(
			radiusAt(Math.atan2(Num.subtract(z, cz), Num.subtract(x, cx))),
			Math.hypot(Num.subtract(x, cx), Num.subtract(z, cz)),
		)
	const point = (theta: number, inset = 0) => {
		const r = Num.subtract(radiusAt(theta), inset)
		return [
			Num.sum(cx, Num.multiply(Math.cos(theta), r)),
			Num.sum(cz, Num.multiply(Math.sin(theta), r)),
		] as const
	}
	return { cx, cz, count, reach, radii, radiusAt, rim, point, enclose }
}

export type Meadow = ReturnType<typeof meadowOf>

/** Widest the creek gets, so clearances hold at every width. */
const CREEK_WIDEST = 0.4

/** The creek flows out of the lake, follows the meadow's back and right edge with a noisy
 * meander, and leaves into the paper. It is pushed outward wherever it would come within
 * 0.9 of a zone or 0.75 of a belt. */
export function creekPath(zones: ReadonlyArray<Zone>, belts: BeltPoints, meadow: Meadow, lake: Blob) {
	const from = Math.atan2(Num.subtract(lake.cz, meadow.cz), Num.subtract(lake.cx, meadow.cx)),
		to = Num.multiply(0.3, Math.PI),
		steps = 160
	const source = Math.hypot(Num.subtract(lake.cx, meadow.cx), Num.subtract(lake.cz, meadow.cz))
	const thetas = Array.from({ length: Num.increment(steps) }, (_, k) =>
		Num.sum(from, Num.divideUnsafe(Num.multiply(Num.subtract(to, from), k), steps)),
	)
	const insets = soften(
		Arr.map(thetas, (theta, k) => {
			const meander = Num.sum(
				Num.sum(1.5, Num.multiply(Math.sin(Num.sum(Num.multiply(theta, 9), 1.3)), 0.45)),
				Num.multiply(Num.subtract(fbm(Num.multiply(theta, 2.3), 4.1), 0.5), 1.2),
			)
			return Num.sum(
				Num.multiply(meander, smoothstep(0, 0.12, Num.divideUnsafe(Num.subtract(steps, k), steps))),
				0.1,
			)
		}),
		4,
		false,
	)
	const safe = (x: number, z: number) =>
		zoneGap(zones, x, z) >= Num.sum(0.9, CREEK_WIDEST) &&
		beltGap(belts, x, z) >= Num.sum(0.75, CREEK_WIDEST)
	const pushed = Arr.map(thetas, (theta, k) => {
		// Near its source the creek leaves the lake's centre and eases out to the edge track.
		const track = Num.subtract(meadow.radiusAt(theta), insets[k] ?? 0)
		const start = Num.sum(
			source,
			Num.multiply(Num.subtract(track, source), smoothstep(0, 0.16, Num.divideUnsafe(k, steps))),
		)
		const tries = Array.from({ length: 60 }, (_, i) => Num.sum(start, Num.multiply(i, 0.2)))
		return Option.getOrElse(
			Arr.findFirst(tries, (r) =>
				safe(
					Num.sum(meadow.cx, Num.multiply(Math.cos(theta), r)),
					Num.sum(meadow.cz, Num.multiply(Math.sin(theta), r)),
				),
			),
			() => Num.sum(start, 12),
		)
	})
	// Soften the pushes, then keep whichever radius is further out so the clearance still holds.
	const radii = Arr.map(soften(pushed, 3, false), (r, k) => Num.ReducerMax.combine(r, pushed[k] ?? r))
	const line = Arr.map(
		thetas,
		(theta, k) =>
			[
				Num.sum(meadow.cx, Num.multiply(Math.cos(theta), radii[k] ?? 0)),
				Num.sum(meadow.cz, Num.multiply(Math.sin(theta), radii[k] ?? 0)),
			] as const,
	)
	return resample(line, meadow)
}

/** Even samples every quarter unit along the creek: centre, outward normal, half width.
 */
function resample(line: ReadonlyArray<readonly [number, number]>, meadow: Meadow) {
	const lengths = Arr.reduce<readonly [number, number], number[]>(line, [], (acc, [x, z], i) => {
		const [px, pz] = line[Num.decrement(i)] ?? [x, z]
		return [...acc, Num.sum(acc.at(-1) ?? 0, Math.hypot(Num.subtract(x, px), Num.subtract(z, pz)))]
	})
	const length = lengths.at(-1) ?? 0
	const bridge = Num.multiply(length, 0.4)
	const along = (s: number) => {
		const i = Option.getOrElse(
			Arr.findFirstIndex(lengths, (l) => l >= s),
			() => 0,
		)
		const [ax, az] = line[Num.ReducerMax.combine(0, Num.decrement(i))] ?? [0, 0]
		const [bx, bz] = line[i] ?? [ax, az]
		const span = Num.subtract(lengths[i] ?? 0, lengths[Num.ReducerMax.combine(0, Num.decrement(i))] ?? 0)
		const f = span > 0 ? Num.divideUnsafe(Num.subtract(s, lengths[Num.decrement(i)] ?? 0), span) : 0
		return [
			Num.sum(ax, Num.multiply(Num.subtract(bx, ax), f)),
			Num.sum(az, Num.multiply(Num.subtract(bz, az), f)),
		] as const
	}
	const count = Num.ReducerMax.combine(2, Math.ceil(Num.divideUnsafe(length, 0.25)))
	const samples = Array.from({ length: Num.increment(count) }, (_, k) => {
		const s = Num.divideUnsafe(Num.multiply(length, k), count)
		const [x, z] = along(s)
		const [ax, az] = along(Num.ReducerMax.combine(0, Num.subtract(s, 0.2))),
			[bx, bz] = along(Num.ReducerMin.combine(length, Num.sum(s, 0.2)))
		const [tx, tz] = [Num.subtract(bx, ax), Num.subtract(bz, az)]
		const norm = nonZeroOr(Math.hypot(tx, tz), 1)
		// Of the two normals, the outward one points away from the meadow's centre.
		const outward =
			Num.subtract(
				Num.multiply(Num.subtract(x, meadow.cx), tz),
				Num.multiply(Num.subtract(z, meadow.cz), tx),
			) >= 0
				? 1
				: -1
		const w = Num.sum(0.28, Num.multiply(Math.sin(Num.multiply(s, 0.9)), 0.06))
		return {
			x,
			z,
			nx: Num.divideUnsafe(Num.multiply(outward, tz), norm),
			nz: Num.divideUnsafe(Num.multiply(-outward, tx), norm),
			w,
		}
	})
	const at = (s: number) => {
		const f = Num.multiply(
			Num.divideUnsafe(Num.ReducerMin.combine(Num.ReducerMax.combine(s, 0), length), length),
			count,
		)
		const i = Num.ReducerMin.combine(Math.floor(f), Num.decrement(count))
		const a = samples[i] ?? samples[0],
			b = samples[Num.increment(i)] ?? a
		const t = Num.subtract(f, i)
		const mix = (p: number, q: number) => Num.sum(p, Num.multiply(Num.subtract(q, p), t))
		return a !== undefined && b != null
			? {
					x: mix(a.x, b.x),
					z: mix(a.z, b.z),
					nx: mix(a.nx, b.nx),
					nz: mix(a.nz, b.nz),
					w: mix(a.w, b.w),
				}
			: { x: meadow.cx, z: meadow.cz, nx: 0, nz: -1, w: 0.3 }
	}
	return { length, samples, at, bridge }
}

export type Creek = ReturnType<typeof creekPath>

/** An organic closed outline round a centre: polar radii wobbled by noise, softened. */
export function blob(
	cx: number,
	cz: number,
	radius: number,
	wobble: number,
	seed: number,
	count = 40,
	/** Elongation along `axis`, so a shape need not read as a circle. */
	stretch = 0,
	axis = 0,
	/** A shape this one must stay inside, like the step below it. */
	within?: Blob,
): Blob {
	const soft = soften(
		Array.from({ length: count }, (_, k) => {
			const theta = Num.multiply(Num.multiply(Num.divideUnsafe(k, count), Math.PI), 2)
			return Num.multiply(
				Num.multiply(
					radius,
					Num.sum(
						1,
						Num.multiply(
							Num.multiply(
								wobble,
								Num.subtract(
									fbm(
										Num.sum(Num.multiply(Math.cos(theta), 1.6), seed),
										Num.subtract(Num.multiply(Math.sin(theta), 1.6), seed),
									),
									0.5,
								),
							),
							2,
						),
					),
				),
				Num.sum(1, Num.multiply(stretch, Math.cos(Num.multiply(2, Num.subtract(theta, axis))))),
			)
		}),
		2,
	)
	// Pull in any part that would overhang the shape below, so no step floats.
	const radii = Arr.map(soft, (r, k) => {
		const theta = Num.multiply(Num.multiply(Num.divideUnsafe(k, count), Math.PI), 2)
		const fits = (q: number) =>
			!within ||
			within.rim(
				Num.sum(cx, Num.multiply(Math.cos(theta), q)),
				Num.sum(cz, Num.multiply(Math.sin(theta), q)),
			) >= 0.03
		return Option.getOrElse(
			Arr.findFirst(
				Array.from({ length: 40 }, (_, i) =>
					Num.multiply(r, Num.subtract(1, Num.multiply(i, 0.025))),
				),
				(q) => fits(q),
			),
			() => Num.multiply(r, 0.02),
		)
	})
	const radiusAt = (theta: number) => {
		const f = Num.multiply(
			fractionalPart(Num.increment(fractionalPart(Num.divideUnsafe(theta, Num.multiply(Math.PI, 2))))),
			count,
		)
		const i = Num.remainder(Math.floor(f), count)
		const a = radii[i] ?? radius,
			b = radii[Num.remainder(Num.increment(i), count)] ?? a
		return Num.sum(a, Num.multiply(Num.subtract(b, a), Num.subtract(f, Math.floor(f))))
	}
	const outline = Arr.map(
		radii,
		(r, k) =>
			[
				Num.sum(
					cx,
					Num.multiply(
						Math.cos(Num.multiply(Num.multiply(Num.divideUnsafe(k, count), Math.PI), 2)),
						r,
					),
				),
				Num.sum(
					cz,
					Num.multiply(
						Math.sin(Num.multiply(Num.multiply(Num.divideUnsafe(k, count), Math.PI), 2)),
						r,
					),
				),
			] as const,
	)
	/** Positive inside the outline, negative outside. */
	const rim = (x: number, z: number) =>
		Num.subtract(
			radiusAt(Math.atan2(Num.subtract(z, cz), Num.subtract(x, cx))),
			Math.hypot(Num.subtract(x, cx), Num.subtract(z, cz)),
		)
	return { cx, cz, radius, outline, radiusAt, rim }
}

export interface Blob {
	cx: number
	cz: number
	radius: number
	outline: ReadonlyArray<readonly [number, number]>
	radiusAt: (theta: number) => number
	/** Positive inside the outline, negative outside. */
	rim: (x: number, z: number) => number
}

/** The nearest centre along a bearing, past the outermost zone, where a feature of
 * `radius` keeps 0.9 from every zone and 0.75 from every belt. */
export function seat(
	zones: ReadonlyArray<Zone>,
	belts: BeltPoints,
	meadow: Meadow,
	theta: number,
	radius: number,
) {
	const at = (r: number) =>
		[
			Num.sum(meadow.cx, Num.multiply(Math.cos(theta), r)),
			Num.sum(meadow.cz, Num.multiply(Math.sin(theta), r)),
		] as const
	const radii = Array.from(
		{ length: Math.ceil(Num.divideUnsafe(Num.sum(meadow.reach, 10), 0.2)) },
		(_, i) => Num.multiply(i, 0.2),
	)
	const past = Arr.reduce(radii, 0, (last, r) =>
		zoneGap(zones, ...at(r)) < Num.sum(radius, 0.9) ? r : last,
	)
	const found = Arr.findFirst(
		radii,
		(r) =>
			r > past &&
			zoneGap(zones, ...at(r)) >= Num.increment(radius) &&
			beltGap(belts, ...at(r)) >= Num.sum(radius, 0.9),
	)
	return at(Option.getOrElse(found, () => Num.increment(Num.sum(past, radius))))
}

/** The lake: an organic water body on the far side, fed out into the creek. */
export function lakeOf(zones: ReadonlyArray<Zone>, belts: BeltPoints, meadow: Meadow) {
	const radius = Num.sum(1.9, Num.multiply(hash(zones.length, 4.4), 0.6))
	const [x, z] = seat(zones, belts, meadow, bearings(zones).lake, Num.multiply(radius, 1.4))
	return blob(x, z, radius, 0.28, 3.7)
}

/** A rocky outcrop of 3 or 4 steps. Each step has its own outline and stretch, and the
 * upper steps crowd toward the map, so that flank is a steep stone face while the far
 * flank climbs in broad grassy ledges. The steep face looks at the camera. */
export function hillOf(zones: ReadonlyArray<Zone>, belts: BeltPoints, meadow: Meadow) {
	const radius = Num.sum(2.4, Num.multiply(hash(zones.length, 6.1), 0.6))
	const theta = bearings(zones).hill
	const [x, z] = seat(zones, belts, meadow, theta, Num.multiply(radius, 1.6))
	const steep = Num.sum(Num.sum(theta, Math.PI), Num.multiply(Num.subtract(hash(z, x), 0.5), 0.6))
	const steps = Num.sum(3, Math.floor(Num.multiply(hash(x, z), 2)))
	return Arr.reduce<unknown, Blob[]>(Array.from({ length: steps }), [], (layers, _, i) => {
		const r = Num.multiply(
			radius,
			Num.subtract(Num.subtract(1, Num.multiply(i, 0.24)), Num.multiply(hash(i, x), 0.06)),
		)
		const shift = Num.multiply(Num.subtract(radius, r), 0.8)
		const side = Num.multiply(Num.multiply(Num.subtract(hash(z, i), 0.5), 0.5), i)
		const cx = Num.subtract(
				Num.sum(x, Num.multiply(Math.cos(steep), shift)),
				Num.multiply(Math.sin(steep), side),
			),
			cz = Num.sum(
				Num.sum(z, Num.multiply(Math.sin(steep), shift)),
				Num.multiply(Math.cos(steep), side),
			)
		const below = layers.at(-1)
		const layer = blob(
			cx,
			cz,
			r,
			0.3,
			Num.sum(1.9, Num.multiply(i, 2.3)),
			32,
			Num.sum(0.15, Num.multiply(hash(i, z), 0.15)),
			Num.sum(theta, Num.multiply(hash(x, i), 2)),
			below,
		)
		return [...layers, layer]
	})
}

/** Anything ducks can paddle along: arc length and a pose at each point. */
export interface Waterway {
	length: number
	at: (s: number) => { x: number; z: number; nx: number; nz: number; w: number }
}

/** A loop round the inside of the lake, a little in from the shore; it never ends. */
export function lakeLoop(lake: Blob, inset = 0.55): Waterway {
	const circumference = Num.multiply(Num.multiply(Num.multiply(lake.radius, inset), Math.PI), 2)
	return {
		length: circumference,
		at: (s) => {
			const theta = Num.multiply(Num.multiply(Num.divideUnsafe(s, circumference), Math.PI), 2)
			const r = Num.multiply(lake.radiusAt(theta), inset)
			return {
				x: Num.sum(lake.cx, Num.multiply(Math.cos(theta), r)),
				z: Num.sum(lake.cz, Num.multiply(Math.sin(theta), r)),
				nx: Math.cos(theta),
				nz: Math.sin(theta),
				w: Num.multiply(lake.radius, 0.25),
			}
		},
	}
}
