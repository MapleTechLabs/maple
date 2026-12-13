import * as Num from "effect/Number"
import { PI, hypot } from "@maple/math"
import { fade } from "./appearance"
import { sketchDrawing, type Vec3 } from "./kit"
import * as THREE from "three"
import type { Sketch } from "./maple-scenery-sketch"
import { variant, type MapleFinish } from "./props-kit"
import type { Pane } from "./props"

// CPU-only templates copied into the drawing. No per-machine GPU resources.
const stock = {
	box: new THREE.BoxGeometry(),
	log: new THREE.CylinderGeometry(1, 1, 1, 10),
	tier: new THREE.ConeGeometry(1, 1, 8),
}
const quarterTurn = Num.divideUnsafe(PI, 2)

/** Batch all the different colours of a building's trim into one drawing.
 * Reserve ink for silhouettes so small fittings don't turn black at map scale. */
export function millwork(f: Pick<MapleFinish, "ink">, draw: (tools: Tools) => void) {
	return sketchDrawing((sketch) => {
		const box = (at: Vec3, size: Vec3, color: string, rotation: Vec3 = [0, 0, 0], outline = false) =>
			sketch.solid(stock.box, { position: at, scale: size, color, rotation, outline })
		const drum = (
			at: Vec3,
			r: number,
			height: number,
			color: string,
			axis: "x" | "y" | "z" = "y",
			outline = false,
		) =>
			sketch.solid(stock.log, {
				position: at,
				scale: [r, height, r],
				color,
				rotation: axis === "x" ? [0, 0, quarterTurn] : axis === "z" ? [quarterTurn, 0, 0] : [0, 0, 0],
				outline,
			})
		const cone = (at: Vec3, r: number, height: number, color: string) =>
			sketch.solid(stock.tier, { position: at, scale: [r, height, r], color })
		draw({ box, drum, cone, sketch })
	}, f.ink)
}

export interface Tools {
	box: (at: Vec3, size: Vec3, color: string, rotation?: Vec3, outline?: boolean) => void
	drum: (
		at: Vec3,
		r: number,
		height: number,
		color: string,
		axis?: "x" | "y" | "z",
		outline?: boolean,
	) => void
	cone: (at: Vec3, r: number, height: number, color: string) => void
	sketch: Sketch
}

/** Tile a slope between a long eave and a shorter ridge. Interpolating both
 * ends lets the last course taper all the way to a point on a hip roof. */
export function shakes(
	s: Sketch,
	finish: MapleFinish,
	paint: string,
	rows: number,
	left: Vec3,
	right: Vec3,
	topLeft: Vec3,
	topRight: Vec3,
) {
	const mix = (a: Vec3, b: Vec3, t: number): Vec3 => [
		Num.sum(a[0], Num.multiply(t, Num.subtract(b[0], a[0]))),
		Num.sum(a[1], Num.multiply(t, Num.subtract(b[1], a[1]))),
		Num.sum(a[2], Num.multiply(t, Num.subtract(b[2], a[2]))),
	]
	const at = (u: number, v: number, lift: number): Vec3 => {
		const p = mix(mix(left, topLeft, v), mix(right, topRight, v), u)
		return [p[0], Num.sum(p[1], lift), p[2]]
	}
	const shadow = fade(paint, finish.ink, 0.46)
	const shades = [
		paint,
		fade(paint, finish.ink, 0.19),
		fade(paint, finish.tape, 0.055),
		fade(paint, finish.timber, 0.14),
	]
	const trim = fade(paint, finish.tape, 0.15)
	for (let row = 0; row < rows; row = Num.increment(row)) {
		const v = Num.divideUnsafe(row, rows),
			end = Num.divideUnsafe(Num.increment(row), rows)
		const a = at(0, v, 0),
			b = at(1, v, 0)
		const n = Num.ReducerMax.combine(
			2,
			Num.round(Num.divideUnsafe(hypot(Num.subtract(a[0], b[0]), Num.subtract(a[2], b[2])), 0.22), 0),
		)
		const offset = Num.remainder(row, 2) === 0 ? 0 : 0.5
		for (let col = 0; col < Num.sum(n, offset); col = Num.increment(col)) {
			const l = Num.ReducerMax.combine(0, Num.divideUnsafe(Num.subtract(col, offset), n)),
				r = Num.ReducerMin.combine(1, Num.divideUnsafe(Num.subtract(Num.increment(col), offset), n))
			const paint =
				shades[variant(finish.seed, Num.sum(Num.multiply(row, 20), col), shades.length)] ?? shadow
			const bl = at(l, v, 0.032),
				br = at(r, v, 0.032)
			const tl = at(l, end, 0.009),
				tr = at(r, end, 0.009)
			// Projecting butt, lit lip, and a narrow dark joint on one side.
			const mid = at(Num.sum(l, Num.divideUnsafe(0.042, n)), v, 0.032),
				mt = at(Num.sum(l, Num.divideUnsafe(0.042, n)), end, 0.009)
			const lip = at(
					Num.sum(l, Num.divideUnsafe(0.042, n)),
					Num.sum(v, Num.divideUnsafe(0.08, rows)),
					0.031,
				),
				edge = at(r, Num.sum(v, Num.divideUnsafe(0.08, rows)), 0.031)
			s.flat([...lip, ...edge, ...tr, ...lip, ...tr, ...mt], paint)
			s.flat([...mid, ...br, ...edge, ...mid, ...edge, ...lip], trim)
			s.flat([...bl, ...mid, ...mt, ...bl, ...mt, ...tl], shadow)
			s.flat([...at(l, v, 0), ...at(r, v, 0), ...br, ...at(l, v, 0), ...br, ...bl], shadow)
		}
	}
}

/** Sashes stand proud of the siding, so the crossbars don't vanish into
 * the plate at grazing angles. Coloured upper panes reflect the sky. */
export function sashes({ box }: Tools, f: MapleFinish, windows: readonly Pane[]) {
	const sill = fade(f.tape, f.timber, 0.32)
	const sky = f.trouble === "degraded" ? f.glass : f.night ? f.glow : fade(f.water, f.tape, 0.55)
	for (const {
		center: [x, y, z],
		normal,
	} of windows) {
		const pane = (du: number, dv: number, d: number, w: number, h: number, color: string) => {
			const front = normal === "z"
			box(
				front
					? [Num.sum(x, du), Num.sum(y, dv), Num.sum(z, d)]
					: [Num.sum(x, d), Num.sum(y, dv), Num.sum(z, du)],
				front ? [w, h, 0.019] : [0.019, h, w],
				color,
			)
		}
		pane(0, 0, 0.013, 0.37, 0.295, f.timber)
		pane(0, 0, 0.027, 0.325, 0.247, f.glass)
		pane(0, 0.077, 0.04, 0.325, 0.085, sky)
		pane(0, 0, 0.054, 0.022, 0.26, f.timber)
		pane(0, 0.028, 0.054, 0.336, 0.021, f.timber)
		pane(0, 0.16, 0.054, 0.57, 0.047, sill)
		pane(0, 0.19, 0.04, 0.61, 0.025, f.timber)
		pane(0, -0.14, 0.074, 0.47, 0.032, sill)
		for (const side of [-1, 1])
			for (const level of [-0.088, 0.088])
				pane(Num.multiply(0.23, side), level, 0.029, 0.095, 0.023, f.iron)
	}
}

/** Flagstones inset in a timber edge. Keep most of the pad colour exposed:
 * it communicates machine health even when the names are hidden. */
export function paving({ box, drum }: Tools, f: MapleFinish, pad: string) {
	const seam = fade(pad, f.timber, 0.38)
	const light = fade(pad, f.tape, 0.23)
	for (let i = 0; i < 8; i = Num.increment(i)) {
		const u = Num.sum(-1.05, Num.multiply(i, 0.3))
		const tone = variant(f.seed, i, 3) === 0 ? light : pad
		for (const side of [-1, 1]) {
			box([u, 0.006, Num.multiply(1.095, side)], [0.286, 0.012, 0.2], tone)
			if (i > 0 && i < 7) box([Num.multiply(1.095, side), 0.006, u], [0.2, 0.012, 0.286], tone)
		}
	}
	for (const side of [-1, 1]) {
		box([0, 0.002, Num.multiply(side, 1.095)], [2.43, 0.004, 0.24], seam)
		box([Num.multiply(side, 1.095), 0.002, 0], [0.24, 0.004, 2.43], seam)
		for (const other of [-1, 1]) {
			box([Num.multiply(side, 1.13), 0.027, Num.multiply(other, 1.13)], [0.19, 0.04, 0.19], f.iron)
			drum([Num.multiply(side, 1.13), 0.058, Num.multiply(other, 1.13)], 0.045, 0.036, f.kraft)
		}
	}
}

/** Timber courses and rafter tails give the workshops a strong shadow line. */
export function framing({ box }: Tools, f: MapleFinish, height: number, sides: number) {
	const eave = fade(f.timber, f.ink, 0.35)
	for (let k = 0; k < Num.round(Num.divideUnsafe(height, 0.8), 0); k = Num.increment(k)) {
		const y = Num.subtract(Num.subtract(height, Num.multiply(k, 0.8)), 0.065)
		// Diagonal braces in the bays left clear of windows.
		if (sides !== 0 && y > 0.8) {
			const side = sides === 1 ? -1 : 1
			box([0.818, Num.subtract(y, 0.36), Num.multiply(0.39, side)], [0.044, 0.94, 0.068], f.timber, [
				Num.multiply(side, 0.81),
				0,
				0,
			])
		}
		box([0, y, 0.82], [1.68, 0.085, 0.068], f.timber)
		box([0.82, y, 0], [0.068, 0.085, 1.68], f.timber)
		box([0, Num.subtract(y, 0.045), 0.814], [1.66, 0.025, 0.035], eave)
		box([0.814, Num.subtract(y, 0.045), 0], [0.035, 0.025, 1.66], eave)
	}
	for (const x of [-0.78, 0, 0.78]) {
		box([x, Num.divideUnsafe(height, 2), 0.819], [0.066, height, 0.066], f.timber)
		box([0.819, Num.divideUnsafe(height, 2), x], [0.066, height, 0.066], f.timber)
	}
	for (let i = -3; i <= 3; i = Num.increment(i)) {
		box([Num.multiply(0.25, i), Num.subtract(height, 0.058), 0.86], [0.062, 0.116, 0.13], f.kraft)
		box([0.86, Num.subtract(height, 0.058), Num.multiply(0.25, i)], [0.13, 0.116, 0.062], f.kraft)
	}
	// A copper-clad dormer on a few of the workshops.
	if (variant(f.seed, 23, 3) === 0) {
		box([0, Num.sum(height, 0.293), 0.474], [0.47, 0.35, 0.395], f.timber)
		box([0, Num.sum(height, 0.334), 0.68], [0.387, 0.205, 0.032], f.glass)
		for (const x of [-0.088, 0.088])
			box([x, Num.sum(height, 0.334), 0.706], [0.025, 0.218, 0.024], f.timber)
		const copper = fade(f.shutter, f.timber, 0.58)
		box([0, Num.sum(height, 0.479), 0.462], [0.592, 0.056, 0.56], copper, [0.18, 0, 0], true)
		for (const x of [-0.26, -0.09, 0.09, 0.26])
			box([x, Num.sum(height, 0.513), 0.467], [0.019, 0.02, 0.56], f.kraft, [0.18, 0, 0])
		box([0, Num.sum(height, 0.212), 0.685], [0.516, 0.044, 0.094], f.kraft)
	}
	// Copper rain leader, held to the far corner with two iron straps.
	drains(box, f, height)
}

function drains(box: Tools["box"], f: MapleFinish, height: number) {
	box([0.858, Num.divideUnsafe(height, 2), -0.77], [0.072, height, 0.072], f.kraft)
	for (const y of [0.23, Num.subtract(height, 0.22)]) box([0.858, y, -0.77], [0.09, 0.055, 0.095], f.iron)
	box([0.927, 0.095, -0.77], [0.23, 0.072, 0.072], f.kraft, [0, 0, -0.5])
}
