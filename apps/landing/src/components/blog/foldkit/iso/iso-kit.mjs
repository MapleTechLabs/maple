// Vendored from the Anatomy skill kit (MIT, Copyright (c) 2026 Ryan).
import * as Num from "effect/Number"
export const AZIMUTH = 45
export const ELEVATION = 30
export const SHADES = 4
const RADIANS = Num.divideUnsafe(Math.PI, 180)
const UNIT = Math.sqrt(1.6)
export function cameraOf({ scale, azimuth = AZIMUTH, elevation = ELEVATION }) {
	const a = Num.multiply(azimuth, RADIANS)
	const e = Num.multiply(elevation, RADIANS)
	return {
		sinA: Math.sin(a),
		cosA: Math.cos(a),
		sinE: Math.sin(e),
		cosE: Math.cos(e),
		k: Num.multiply(scale, UNIT),
	}
}
export function iso([x, y, z], projection) {
	const { origin } = projection
	const { sinA, cosA, sinE, cosE, k } = cameraOf(projection)
	return [
		Num.sum(origin[0], Num.multiply(Num.subtract(Num.multiply(x, sinA), Num.multiply(y, cosA)), k)),
		Num.sum(
			origin[1],
			Num.multiply(
				Num.subtract(
					Num.multiply(Num.sum(Num.multiply(x, cosA), Num.multiply(y, sinA)), sinE),
					Num.multiply(z, cosE),
				),
				k,
			),
		),
	]
}
export function towardViewer(projection) {
	const { sinA, cosA } = cameraOf(projection)
	return [cosA, sinA]
}
export function depthOf([x, y, z], projection) {
	const { sinA, cosA, sinE, cosE } = cameraOf(projection)
	return Num.sum(
		Num.multiply(Num.sum(Num.multiply(x, cosA), Num.multiply(y, sinA)), cosE),
		Num.multiply(z, sinE),
	)
}
const tenth = (value) => {
	const text = Num.divideUnsafe(Num.round(Num.multiply(value, 10), 0), 10)
		.toFixed(1)
		.replace(/\.0$/, "")
	return text === "-0" ? "0" : text
}
export function pathOf(points, closed = false) {
	if (!points.length) return ""
	return `${points.map(([x, y], at) => `${at ? "L" : "M"}${tenth(x)} ${tenth(y)}`).join("")}${closed ? "Z" : ""}`
}
export const joinPaths = (paths) => paths.filter(Boolean).join("")
export function roundedPlan({ x, y, w, d, r }, steps = 8) {
	const radius = Num.ReducerMax.combine(
		0,
		Num.ReducerMin.combineAll([r, Num.divideUnsafe(w, 2), Num.divideUnsafe(d, 2)]),
	)
	const corners = [
		[Num.subtract(Num.sum(x, w), radius), Num.sum(y, radius), -90],
		[Num.subtract(Num.sum(x, w), radius), Num.subtract(Num.sum(y, d), radius), 0],
		[Num.sum(x, radius), Num.subtract(Num.sum(y, d), radius), 90],
		[Num.sum(x, radius), Num.sum(y, radius), 180],
	]
	const out = []
	for (const [cx, cy, start] of corners) {
		const count = radius > 0 ? steps : 0
		for (let step = 0; step <= count; step = Num.increment(step)) {
			const angle = Num.multiply(
				Num.sum(start, count > 0 ? Num.divideUnsafe(Num.multiply(90, step), count) : 45),
				RADIANS,
			)
			out.push([
				Num.sum(cx, Num.multiply(radius, Math.cos(angle))),
				Num.sum(cy, Num.multiply(radius, Math.sin(angle))),
			])
		}
	}
	return out
}
function signedArea(points) {
	let area = 0
	for (let index = 0; index < points.length; index = Num.increment(index)) {
		const [ax, ay] = points[index]
		const [bx, by] = points[Num.remainder(Num.increment(index), points.length)]
		area = Num.sum(area, Num.subtract(Num.multiply(ax, by), Num.multiply(bx, ay)))
	}
	return Num.divideUnsafe(area, 2)
}
const oriented = (points) => (signedArea(points) < 0 ? [...points].reverse() : points)
function convexHull(points) {
	const sorted = [...points].sort((a, b) =>
		a[0] !== b[0] ? Num.subtract(a[0], b[0]) : Num.subtract(a[1], b[1]),
	)
	if (sorted.length < 3) return sorted
	const cross = (o, a, b) =>
		Num.subtract(
			Num.multiply(Num.subtract(a[0], o[0]), Num.subtract(b[1], o[1])),
			Num.multiply(Num.subtract(a[1], o[1]), Num.subtract(b[0], o[0])),
		)
	const lower = []
	for (const point of sorted) {
		while (
			lower.length >= 2 &&
			cross(lower[Num.subtract(lower.length, 2)], lower[Num.decrement(lower.length)], point) <= 0
		)
			lower.pop()
		lower.push(point)
	}
	const upper = []
	for (let index = Num.decrement(sorted.length); index >= 0; index = Num.decrement(index)) {
		const point = sorted[index]
		while (
			upper.length >= 2 &&
			cross(upper[Num.subtract(upper.length, 2)], upper[Num.decrement(upper.length)], point) <= 0
		)
			upper.pop()
		upper.push(point)
	}
	return [...lower.slice(0, -1), ...upper.slice(0, -1)]
}
function runsOf(flags, want) {
	const count = flags.length
	const runs = []
	const start = flags.findIndex(
		(flag, index) => flag !== flags[Num.remainder(Num.decrement(Num.sum(index, count)), count)],
	)
	if (start < 0)
		return flags[0] === want
			? [Array.from({ length: Num.increment(count) }, (_, index) => Num.remainder(index, count))]
			: []
	let run = null
	for (let step = 0; step < count; step = Num.increment(step)) {
		const index = Num.remainder(Num.sum(start, step), count)
		if (flags[index] === want) {
			if (!run) run = [index]
			run.push(Num.remainder(Num.increment(index), count))
		} else if (run) {
			runs.push(run)
			run = null
		}
	}
	if (run) runs.push(run)
	return runs
}
export function extrude(ring, z, height, projection, options = {}) {
	const convex = options.convex ?? true
	const count = ring.length
	const counter = signedArea(ring) > 0
	const [vx, vy] = towardViewer(projection)
	const { sinA, cosA } = cameraOf(projection)
	const normals = ring.map(([ax, ay], index) => {
		const [bx, by] = ring[Num.remainder(Num.increment(index), count)]
		const dx = Num.subtract(bx, ax)
		const dy = Num.subtract(by, ay)
		const hyp = Math.hypot(dx, dy)
		const length = hyp === 0 ? 1 : hyp
		return counter
			? [Num.divideUnsafe(dy, length), Num.divideUnsafe(-dx, length)]
			: [Num.divideUnsafe(-dy, length), Num.divideUnsafe(dx, length)]
	})
	const facing = normals.map(([nx, ny]) => Num.sum(Num.multiply(nx, vx), Num.multiply(ny, vy)) > 1e-9)
	const top = ring.map(([x, y]) => iso([x, y, Num.sum(z, height)], projection))
	const bottom = ring.map(([x, y]) => iso([x, y, z], projection))
	const outline = []
	const crease = []
	for (const run of runsOf(facing, false)) outline.push(pathOf(run.map((index) => top[index])))
	for (const run of runsOf(facing, true)) {
		crease.push(pathOf(run.map((index) => top[index])))
		if (height > 0) outline.push(pathOf(run.map((index) => bottom[index])))
	}
	if (height > 0) {
		for (let index = 0; index < count; index = Num.increment(index)) {
			if (facing[Num.remainder(Num.decrement(Num.sum(index, count)), count)] !== facing[index])
				outline.push(pathOf([top[index], bottom[index]]))
		}
	}
	let fill
	if (convex) {
		fill = pathOf(convexHull([...top, ...bottom]), true)
	} else {
		const parts = [pathOf(oriented(top), true), pathOf(oriented(bottom), true)]
		for (let index = 0; index < count; index = Num.increment(index)) {
			if (!facing[index]) continue
			const next = Num.remainder(Num.increment(index), count)
			parts.push(pathOf(oriented([top[index], top[next], bottom[next], bottom[index]]), true))
		}
		fill = parts.join("")
	}
	const buckets = Array.from({ length: SHADES }, () => [])
	if (height > 0) {
		const [lx, ly] = [-sinA, cosA]
		for (let index = 0; index < count; index = Num.increment(index)) {
			if (!facing[index]) continue
			const [nx, ny] = normals[index]
			const lit = Num.divideUnsafe(
				Num.increment(Num.sum(Num.multiply(nx, lx), Num.multiply(ny, ly))),
				2,
			)
			const shade = Num.ReducerMin.combine(
				Num.decrement(SHADES),
				Num.ReducerMax.combine(0, Math.floor(Num.multiply(lit, SHADES))),
			)
			const next = Num.remainder(Num.increment(index), count)
			buckets[shade].push(pathOf(oriented([top[index], top[next], bottom[next], bottom[index]]), true))
		}
	}
	let bevel
	if (options.bevel && options.bevel > 0) {
		const by = options.bevel
		const inset = ring.map(([x, y], index) => {
			const [ax, ay] = normals[Num.remainder(Num.decrement(Num.sum(index, count)), count)]
			const [bx, by2] = normals[index]
			const mx = Num.sum(ax, bx)
			const my = Num.sum(ay, by2)
			const hyp = Math.hypot(mx, my)
			const length = hyp === 0 ? 1 : hyp
			return [
				Num.subtract(x, Num.multiply(Num.divideUnsafe(mx, length), by)),
				Num.subtract(y, Num.multiply(Num.divideUnsafe(my, length), by)),
			]
		})
		const insetTop = inset.map(([x, y]) => iso([x, y, Num.sum(z, height)], projection))
		bevel = runsOf(facing, true)
			.map((run) =>
				pathOf([
					top[run[0]],
					...run.slice(1, -1).map((index) => insetTop[index]),
					top[run[Num.decrement(run.length)]],
				]),
			)
			.join("")
	}
	return {
		fill,
		outline: outline.join(""),
		crease: crease.join(""),
		top: pathOf(oriented(top), true),
		shades: buckets.map((paths) => paths.join("")),
		bevel,
	}
}
export const ringOf = (plan, steps = 8) => roundedPlan(plan, steps)
export function slabOf(plan, z, height, projection, steps = 8, bevel = 0) {
	return extrude(ringOf(plan, steps), z, height, projection, { convex: true, bevel })
}
export function circleRing(cx, cy, radius, steps = 40) {
	return Array.from({ length: steps }, (_, step) => {
		const angle = Num.multiply(Num.multiply(Num.divideUnsafe(step, steps), Math.PI), 2)
		return [
			Num.sum(cx, Num.multiply(radius, Math.cos(angle))),
			Num.sum(cy, Num.multiply(radius, Math.sin(angle))),
		]
	})
}
export function cylinder(cx, cy, radius, z, height, projection, steps = 32, bevel = 0) {
	return extrude(circleRing(cx, cy, radius, steps), z, height, projection, { convex: true, bevel })
}
export const insetPlan = ({ x, y, w, d, r }, by) => ({
	x: Num.sum(x, by),
	y: Num.sum(y, by),
	w: Num.subtract(w, Num.multiply(by, 2)),
	d: Num.subtract(d, Num.multiply(by, 2)),
	r: Num.ReducerMax.combine(0, Num.subtract(r, by)),
})
export function onTop(points, z, projection, closed = false) {
	return pathOf(
		points.map(([x, y]) => iso([x, y, z], projection)),
		closed,
	)
}
export const planOutline = (plan, z, projection, steps = 8) => onTop(ringOf(plan, steps), z, projection, true)
export const lineOnTop = (from, to, z, projection) => onTop([from, to], z, projection)
export const segment = (from, to, projection) => pathOf([iso(from, projection), iso(to, projection)])
export const rise = (at, from, to, projection) =>
	segment([at[0], at[1], from], [at[0], at[1], to], projection)
export const ring = (cx, cy, radius, z, projection, steps = 40) =>
	onTop(circleRing(cx, cy, radius, steps), z, projection, true)
export const pointsAt = (points, projection) => points.map((point) => iso(point, projection))
export function dotGrid(x, y, columns, rows, gap, z, projection) {
	const dots = []
	for (let row = 0; row < rows; row = Num.increment(row)) {
		for (let column = 0; column < columns; column = Num.increment(column))
			dots.push(
				iso(
					[Num.sum(x, Num.multiply(column, gap)), Num.sum(y, Num.multiply(row, gap)), z],
					projection,
				),
			)
	}
	return dots
}
export function corners({ x, y, w, d }, inset = 0) {
	return [
		[Num.sum(x, inset), Num.sum(y, inset)],
		[Num.subtract(Num.sum(x, w), inset), Num.sum(y, inset)],
		[Num.sum(x, inset), Num.subtract(Num.sum(y, d), inset)],
		[Num.subtract(Num.sum(x, w), inset), Num.subtract(Num.sum(y, d), inset)],
	]
}
export function boxCorners({ x, y, w, d }, z0, z1) {
	const out = []
	for (const px of [x, Num.sum(x, w)])
		for (const py of [y, Num.sum(y, d)]) for (const z of [z0, z1]) out.push([px, py, z])
	return out
}
export function knurl(cx, cy, radius, z0, z1, count, projection, inset = 0.4) {
	const [vx, vy] = towardViewer(projection)
	const lines = []
	for (let index = 0; index < count; index = Num.increment(index)) {
		const angle = Num.multiply(Num.multiply(Num.divideUnsafe(index, count), Math.PI), 2)
		const nx = Math.cos(angle)
		const ny = Math.sin(angle)
		if (Num.sum(Num.multiply(nx, vx), Num.multiply(ny, vy)) < 0.15) continue
		lines.push(
			segment(
				[
					Num.sum(cx, Num.multiply(radius, nx)),
					Num.sum(cy, Num.multiply(radius, ny)),
					Num.sum(z0, inset),
				],
				[
					Num.sum(cx, Num.multiply(radius, nx)),
					Num.sum(cy, Num.multiply(radius, ny)),
					Num.subtract(z1, inset),
				],
				projection,
			),
		)
	}
	return lines.join("")
}
export function sideArc(cx, cy, radius, z, projection, steps = 24) {
	const [vx, vy] = towardViewer(projection)
	const facing = Math.atan2(vy, vx)
	const points = []
	for (let step = 0; step <= steps; step = Num.increment(step)) {
		const angle = Num.sum(
			Num.subtract(facing, Num.divideUnsafe(Math.PI, 2)),
			Num.multiply(Num.divideUnsafe(step, steps), Math.PI),
		)
		points.push(
			iso(
				[
					Num.sum(cx, Num.multiply(radius, Math.cos(angle))),
					Num.sum(cy, Num.multiply(radius, Math.sin(angle))),
					z,
				],
				projection,
			),
		)
	}
	return pathOf(points)
}
export function ringSeam(ring, z, projection) {
	const count = ring.length
	const counter = signedArea(ring) > 0
	const [vx, vy] = towardViewer(projection)
	const facing = ring.map(([ax, ay], index) => {
		const [bx, by] = ring[Num.remainder(Num.increment(index), count)]
		const dx = Num.subtract(bx, ax)
		const dy = Num.subtract(by, ay)
		const [nx, ny] = counter ? [dy, -dx] : [-dy, dx]
		return Num.sum(Num.multiply(nx, vx), Num.multiply(ny, vy)) > 1e-9
	})
	return runsOf(facing, true)
		.map((run) => pathOf(run.map((index) => iso([ring[index][0], ring[index][1], z], projection))))
		.join("")
}
export const sideSeam = (plan, z, projection, steps = 8) => ringSeam(ringOf(plan, steps), z, projection)
export function sideRing(center, radius, axis, projection, steps = 20) {
	const [px, py, pz] = center
	const points = []
	for (let step = 0; step < steps; step = Num.increment(step)) {
		const angle = Num.multiply(Num.multiply(Num.divideUnsafe(step, steps), Math.PI), 2)
		const u = Num.multiply(radius, Math.cos(angle))
		const v = Num.multiply(radius, Math.sin(angle))
		points.push(
			iso(
				axis === "x" ? [px, Num.sum(py, u), Num.sum(pz, v)] : [Num.sum(px, u), py, Num.sum(pz, v)],
				projection,
			),
		)
	}
	return pathOf(points, true)
}
export function coil(from, to, center, radius, turns, axis, projection, perTurn = 16) {
	const count = Num.ReducerMax.combine(1, Num.round(Num.multiply(turns, perTurn), 0))
	const back = []
	const front = []
	let run = []
	let near = null
	for (let index = 0; index <= count; index = Num.increment(index)) {
		const share = Num.divideUnsafe(index, count)
		const angle = Num.multiply(Num.multiply(Num.multiply(share, turns), Math.PI), 2)
		const u = Num.multiply(radius, Math.cos(angle))
		const v = Num.multiply(radius, Math.sin(angle))
		const along = Num.sum(from, Num.multiply(Num.subtract(to, from), share))
		const point =
			axis === "x"
				? [along, Num.sum(center[0], u), Num.sum(center[1], v)]
				: [Num.sum(center[0], u), along, Num.sum(center[1], v)]
		const normal =
			axis === "x" ? [0, Math.cos(angle), Math.sin(angle)] : [Math.cos(angle), 0, Math.sin(angle)]
		const facing = depthOf(normal, projection) > 0
		const flat = iso(point, projection)
		if (near === null) near = facing
		if (facing !== near) {
			run.push(flat)
			;(near ? front : back).push(pathOf(run))
			run = [flat]
			near = facing
			continue
		}
		run.push(flat)
	}
	if (run.length > 1) (near ? front : back).push(pathOf(run))
	return { back: back.join(""), front: front.join("") }
}
export function topTicks(from, to, step, every, edge, z, lengths, projection, axis = "x") {
	const minor = []
	const major = []
	const first = Num.multiply(Math.ceil(Num.divideUnsafe(from, step)), step)
	for (
		let at = first, index = Num.round(Num.divideUnsafe(first, step), 0);
		at <= Num.sum(to, 1e-9);
		at = Num.sum(at, step), index = Num.increment(index)
	) {
		const big = Num.remainder(index, every) === 0
		const length = big ? lengths[1] : lengths[0]
		const a = axis === "x" ? [at, edge] : [edge, at]
		const b = axis === "x" ? [at, Num.sum(edge, length)] : [Num.sum(edge, length), at]
		;(big ? major : minor).push(lineOnTop(a, b, z, projection))
	}
	return { minor: minor.join(""), major: major.join("") }
}
export function sideTicks(from, to, step, every, face, top, lengths, projection, axis = "x") {
	const minor = []
	const major = []
	const first = Num.multiply(Math.ceil(Num.divideUnsafe(from, step)), step)
	for (
		let at = first, index = Num.round(Num.divideUnsafe(first, step), 0);
		at <= Num.sum(to, 1e-9);
		at = Num.sum(at, step), index = Num.increment(index)
	) {
		const big = Num.remainder(index, every) === 0
		const length = big ? lengths[1] : lengths[0]
		const a = axis === "x" ? [at, face, top] : [face, at, top]
		const b = axis === "x" ? [at, face, Num.subtract(top, length)] : [face, at, Num.subtract(top, length)]
		;(big ? major : minor).push(segment(a, b, projection))
	}
	return { minor: minor.join(""), major: major.join("") }
}
export function radialTicks(
	cx,
	cy,
	radius,
	count,
	every,
	z,
	lengths,
	projection,
	from = 0,
	span = Num.multiply(Math.PI, 2),
) {
	const minor = []
	const major = []
	const closed = Math.abs(Num.subtract(span, Num.multiply(Math.PI, 2))) < 1e-9
	const steps = closed ? count : Num.increment(count)
	for (let index = 0; index < steps; index = Num.increment(index)) {
		const angle = Num.sum(from, Num.multiply(Num.divideUnsafe(index, count), span))
		const big = Num.remainder(index, every) === 0
		const inner = Num.subtract(radius, big ? lengths[1] : lengths[0])
		const sx = Math.sin(angle)
		const sy = -Math.cos(angle)
		;(big ? major : minor).push(
			lineOnTop(
				[Num.sum(cx, Num.multiply(sx, inner)), Num.sum(cy, Num.multiply(sy, inner))],
				[Num.sum(cx, Num.multiply(sx, radius)), Num.sum(cy, Num.multiply(sy, radius))],
				z,
				projection,
			),
		)
	}
	return { minor: minor.join(""), major: major.join("") }
}
export const haloOf = (plan, z, height, projection) => slabOf(plan, z, height, projection).fill
export function axisVector(projection, [dx, dy, dz]) {
	const origin = iso([0, 0, 0], projection)
	const moved = iso([dx, dy, dz], projection)
	return [Num.subtract(moved[0], origin[0]), Num.subtract(moved[1], origin[1])]
}
const fine = (value) => Num.divideUnsafe(Num.round(Num.multiply(value, 100), 0), 100)
export function translateAlong(projection, by) {
	const [x, y] = axisVector(projection, by)
	return `translate(${fine(x)} ${fine(y)})`
}
const thousandth = (value) => Num.divideUnsafe(Num.round(Num.multiply(value, 1000), 0), 1000)
function axesAt(at, z, projection) {
	const origin = iso([at[0], at[1], z], projection)
	const along = (point) => {
		const [px, py] = iso(point, projection)
		return [Num.subtract(px, origin[0]), Num.subtract(py, origin[1])]
	}
	return {
		origin,
		x: along([Num.increment(at[0]), at[1], z]),
		y: along([at[0], Num.increment(at[1]), z]),
		z: along([at[0], at[1], Num.increment(z)]),
	}
}
const matrixOf = (u, v, origin) =>
	`matrix(${thousandth(u[0])} ${thousandth(u[1])} ${thousandth(v[0])} ${thousandth(v[1])} ${thousandth(origin[0])} ${thousandth(origin[1])})`
export function holdStill(element, [dx, dy]) {
	const text = dx || dy ? `translate(${-dx} ${-dy})` : ""
	element
		.querySelectorAll("[data-hold]")
		.forEach((node) => (text ? node.setAttribute("transform", text) : node.removeAttribute("transform")))
}
export function topMatrix(at, z, projection, along = "x") {
	const { origin, x, y } = axesAt(at, z, projection)
	return along === "x" ? matrixOf(x, y, origin) : matrixOf([-y[0], -y[1]], x, origin)
}
export function sideMatrix(at, z, projection, face) {
	const { origin, x, y, z: up } = axesAt(at, z, projection)
	const down = [-up[0], -up[1]]
	return face === "left" ? matrixOf(x, down, origin) : matrixOf([-y[0], -y[1]], down, origin)
}
export function screenRise(height, projection) {
	const { cosE, k } = cameraOf(projection)
	return Num.multiply(Num.multiply(height, cosE), k)
}
export function fitProjection(
	points,
	width,
	height,
	{ pad = 24, headroom = 0, azimuth = AZIMUTH, elevation = ELEVATION } = {},
) {
	const unit = { origin: [0, 0], scale: 1, azimuth, elevation }
	const flat = points.map((point) => iso(point, unit))
	const xs = flat.map(([x]) => x)
	const ys = flat.map(([, y]) => y)
	const left = Num.ReducerMin.combineAll(xs)
	const right = Num.ReducerMax.combineAll(xs)
	const up = Num.ReducerMin.combineAll(ys)
	const down = Num.ReducerMax.combineAll(ys)
	const scale = Num.ReducerMin.combine(
		Num.divideUnsafe(Num.subtract(width, Num.multiply(pad, 2)), Num.subtract(right, left)),
		Num.divideUnsafe(
			Num.subtract(Num.subtract(height, Num.multiply(pad, 2)), headroom),
			Num.subtract(down, up),
		),
	)
	return {
		origin: [
			Num.subtract(
				Num.divideUnsafe(width, 2),
				Num.multiply(Num.divideUnsafe(Num.sum(left, right), 2), scale),
			),
			Num.subtract(
				Num.sum(headroom, Num.divideUnsafe(Num.subtract(height, headroom), 2)),
				Num.multiply(Num.divideUnsafe(Num.sum(up, down), 2), scale),
			),
		],
		scale,
		azimuth,
		elevation,
	}
}
const escape = (text) =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
const attrs = (pairs) =>
	Object.entries(pairs)
		.filter(([, value]) => value !== undefined && value !== false)
		.map(([key, value]) => ` ${key}="${escape(String(value))}"`)
		.join("")
export function solidSvg(
	paths,
	{ tone = "hi", crease = "faint", halo = false, lit = false, flat = false, className, inner = "" } = {},
) {
	const parts = []
	if (halo) parts.push(`<path class="iso-halo" d="${paths.fill}"/>`)
	parts.push(`<path class="iso-fill" d="${paths.fill}"/>`)
	if (!flat) {
		paths.shades.forEach((d, shade) => {
			if (d) parts.push(`<path class="iso-shade" data-shade="${shade}" d="${d}"/>`)
		})
		parts.push(`<path class="iso-top" d="${paths.top}"/>`)
	}
	if (crease !== "none" && paths.crease)
		parts.push(`<path class="iso-line iso-crease" data-tone="${crease}" d="${paths.crease}"/>`)
	if (crease !== "none" && paths.bevel)
		parts.push(`<path class="iso-line iso-bevel" data-tone="${crease}" d="${paths.bevel}"/>`)
	if (inner) parts.push(inner)
	parts.push(`<path class="iso-line iso-edge" data-tone="${tone}" d="${paths.outline}"/>`)
	return `<g${attrs({ class: className ? `iso-solid ${className}` : "iso-solid", "data-lit": lit ? "" : undefined, "data-seamless": paths.seamless ? "" : undefined })}>${parts.join("")}</g>`
}
export function lineSvg(
	d,
	{ tone = "lo", dotted = false, dashed = false, flow = false, className, free } = {},
) {
	if (!d) return ""
	return `<path${attrs({
		class: className ? `iso-line ${className}` : "iso-line",
		"data-tone": tone,
		"data-free": free === true ? "" : free || undefined,
		"data-dotted": dotted ? "" : undefined,
		"data-dashed": dashed ? "" : undefined,
		"data-flow": flow ? "" : undefined,
		d,
	})}/>`
}
export function dotsSvg(points, { size = 0.5, tone = "mid", pulse = false } = {}) {
	const dots = points
		.map(
			([x, y, alpha], index) =>
				`<circle cx="${tenth(x)}" cy="${tenth(y)}" r="${size}"${alpha !== undefined && alpha < 1 ? ` fill-opacity="${Num.ReducerMax.combine(0, alpha).toFixed(2)}"` : ""}${pulse ? ` data-pulse="" style="--pulse-at:${Num.remainder(Num.multiply(index, 137), 1600)}ms"` : ""}/>`,
		)
		.join("")
	return `<g class="iso-dots" data-tone="${tone}">${dots}</g>`
}
export function fadedSvg(list, style = {}) {
	const groups = new Map()
	for (const entry of list) {
		const [d, alpha] = Array.isArray(entry) ? entry : [entry.d, entry.alpha]
		if (!d || !(alpha > 0.02)) continue
		const level = Num.ReducerMin.combine(1, Num.divideUnsafe(Num.round(Num.multiply(alpha, 20), 0), 20))
		groups.set(level, Num.sum(groups.get(level) ?? "", d))
	}
	return [...groups]
		.map(([alpha, d]) =>
			alpha >= 1 ? lineSvg(d, style) : `<g opacity="${alpha.toFixed(2)}">${lineSvg(d, style)}</g>`,
		)
		.join("")
}
export function fadeLineSvg(points, { fade = [0, 0], tone = "lo", className, stops = 6 } = {}) {
	if (points.length < 2) return ""
	const ease = (t) => Num.multiply(Num.multiply(t, t), Num.subtract(3, Num.multiply(2, t)))
	const hashOf = (text) => {
		let hash = 2166136261
		for (let index = 0; index < text.length; index = Num.increment(index))
			hash = Math.imul(hash ^ text.charCodeAt(index), 16777619)
		return (hash >>> 0).toString(36)
	}
	const lengths = [0]
	for (let index = 1; index < points.length; index = Num.increment(index))
		lengths.push(
			Num.sum(
				lengths[Num.decrement(index)],
				Math.hypot(
					Num.subtract(points[index][0], points[Num.decrement(index)][0]),
					Num.subtract(points[index][1], points[Num.decrement(index)][1]),
				),
			),
		)
	const at = (length) => {
		let index = 1
		while (index < Num.decrement(points.length) && lengths[index] < length) index = Num.increment(index)
		const span =
			lengths[index] !== lengths[Num.decrement(index)]
				? Num.subtract(lengths[index], lengths[Num.decrement(index)])
				: 1
		const t = Num.ReducerMax.combine(
			0,
			Num.ReducerMin.combine(
				1,
				Num.divideUnsafe(Num.subtract(length, lengths[Num.decrement(index)]), span),
			),
		)
		return [
			Num.sum(
				points[Num.decrement(index)][0],
				Num.multiply(Num.subtract(points[index][0], points[Num.decrement(index)][0]), t),
			),
			Num.sum(
				points[Num.decrement(index)][1],
				Num.multiply(Num.subtract(points[index][1], points[Num.decrement(index)][1]), t),
			),
		]
	}
	const pieceOf = (from, to) => [
		at(from),
		...points.filter(
			(_, index) => lengths[index] > Num.sum(from, 1e-6) && lengths[index] < Num.subtract(to, 1e-6),
		),
		at(to),
	]
	const total = lengths[Num.decrement(lengths.length)]
	if (total < 1e-6) return ""
	let [start, end] = Array.isArray(fade) ? fade : [fade, fade]
	if (Num.sum(start, end) > total) {
		const share = Num.divideUnsafe(total, Num.sum(start, end))
		start = Num.multiply(start, share)
		end = Num.multiply(end, share)
	}
	const paint = `var(--anatomy-${tone})`
	const ramp = (piece, rising) => {
		const d = pathOf(piece)
		const [x1, y1] = piece[0]
		const [x2, y2] = piece[Num.decrement(piece.length)]
		const id = `iso-fade-${hashOf(`${d}|${tone}|${rising}`)}`
		const marks = Array.from({ length: Num.increment(stops) }, (_, index) => {
			const t = Num.divideUnsafe(index, stops)
			const alpha = ease(rising ? t : Num.subtract(1, t))
			return `<stop offset="${t.toFixed(3)}" stop-opacity="${alpha.toFixed(3)}" style="stop-color:${paint}"/>`
		}).join("")
		const gradient = `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${tenth(x1)}" y1="${tenth(y1)}" x2="${tenth(x2)}" y2="${tenth(y2)}">${marks}</linearGradient>`
		return `<defs>${gradient}</defs><path${attrs({ class: className ? `iso-line ${className}` : "iso-line", "data-tone": tone, "data-free": rising ? "start" : "end", d, style: `stroke:url(#${id})` })}/>`
	}
	const parts = []
	if (start > 0.05) parts.push(ramp(pieceOf(0, start), true))
	if (Num.subtract(Num.subtract(total, end), start) > 0.05)
		parts.push(lineSvg(pathOf(pieceOf(start, Num.subtract(total, end))), { tone, className }))
	if (end > 0.05) parts.push(ramp(pieceOf(Num.subtract(total, end), total), false))
	return `<g class="iso-fade">${parts.join("")}</g>`
}
export function wireSvg(
	from,
	to,
	{ via = [], tone = "lo", dotted = false, dashed = false, flow = false, ends = "both", size = 1.2 } = {},
) {
	const d = pathOf([from, ...via, to])
	const end = ([x, y]) => `<circle class="iso-wire-end" cx="${tenth(x)}" cy="${tenth(y)}" r="${size}"/>`
	return `<g class="iso-wire" data-tone="${tone}">${lineSvg(d, { tone, dotted, dashed, flow })}${ends === "both" || ends === "from" ? end(from) : ""}${ends === "both" || ends === "to" ? end(to) : ""}</g>`
}
export function faceTextSvg(transform, text, { size = 3, tone = "mid", anchor = "start" } = {}) {
	return `<text class="iso-face-text" data-tone="${tone}" transform="${transform}" font-size="${size}" text-anchor="${anchor}">${escape(text)}</text>`
}
export function groupSvg(children, extra = {}) {
	return `<g${attrs(extra)}>${Array.isArray(children) ? children.join("") : children}</g>`
}
export function figureSvg({ width, height, label, body, standalone = false, className }) {
	const style = standalone ? `<style>${ISO_CSS}</style>` : ""
	return `<svg${attrs({
		xmlns: "http://www.w3.org/2000/svg",
		class: `iso-svg${standalone ? " iso" : ""}${className ? ` ${className}` : ""}`,
		"data-theme": standalone || undefined,
		viewBox: `0 0 ${width} ${height}`,
		role: "img",
		"aria-label": label,
	})}>${style}${Array.isArray(body) ? body.join("") : body}</svg>`
}
function swatchSvg(mark) {
	if (mark === "raised" || mark === "flat" || mark === "lit") {
		const body = mark === "flat" ? "M2 6.5 8 3.5 14 6.5 8 9.5Z" : "M2 4.5 8 1.5 14 4.5 14 6 8 9 2 6Z"
		const crease = mark === "flat" ? "" : `<path class="iso-swatch-crease" d="M2 4.5 8 7.5 14 4.5"/>`
		return `<svg class="iso-swatch" data-mark="${mark}" viewBox="0 0 16 10" aria-hidden="true"><path d="${body}"/>${crease}</svg>`
	}
	return `<svg class="iso-swatch" data-mark="${mark}" viewBox="0 0 16 10" aria-hidden="true"><path d="M1.5 5h13"/></svg>`
}
export function plateHtml({ fig, title, hint, readout = "", keys = [], caption, body }) {
	const corner = (name, text, extra = "") =>
		`<span class="iso-plate-corner" data-corner="${name}"${extra}>${escape(text)}</span>`
	const legend =
		keys.length > 0 || caption
			? `<figcaption class="iso-legend">${keys.length > 0 ? `<span class="iso-keys">${keys.map((key) => `<span class="iso-key">${swatchSvg(key.mark)}${escape(key.label)}</span>`).join("")}</span>` : ""}${caption ? `<span class="iso-caption">${escape(caption)}</span>` : ""}</figcaption>`
			: ""
	return `<figure class="iso-figure"><div class="iso-plate"><div class="iso-plate-corners" aria-hidden="true">${corner("fig", fig)}${title ? corner("title", title) : ""}${hint ? corner("hint", hint) : ""}${corner("readout", readout, " data-readout")}</div>${body}</div>${legend}</figure>`
}
export function pageHtml({ title, theme = "dark", body, script = "", width = 650 }) {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title><style>${ISO_CSS}${PAGE_CSS.replace("__WIDTH__", String(width))}</style></head><body class="iso" data-theme="${theme}"><main class="iso-page">${body}</main>${script ? `<script type="module">${script.replace(/<\/(script)/gi, "<\\/$1")}</script>` : ""}</body></html>`
}
const PAGE_CSS = `
*{box-sizing:border-box}
html{color-scheme:dark}
body[data-theme="light"]{color-scheme:light}
body{margin:0;background:var(--anatomy-page);color:var(--anatomy-text);font:14px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.iso-page{width:min(__WIDTH__px,100% - 32px);margin:64px auto 96px}
`
export const ISO_CSS = `
.iso{
  --anatomy-page:#0b0b0b;--anatomy-card:#131313;--anatomy-text:#a3a3a3;--anatomy-strong:#e6e6e6;--anatomy-muted:#6e6e6e;
  --anatomy-paper:#131313;--anatomy-face:#1b1b1b;--anatomy-top:#1c1c1c;
  --anatomy-shade-0:#0f0f0f;--anatomy-shade-1:#121212;--anatomy-shade-2:#151515;--anatomy-shade-3:#181818;
  --anatomy-lit-top:#262626;--anatomy-lit-shade:#1d1d1d;
  --anatomy-hi:#d4d4d4;--anatomy-mid:#6a6a6a;--anatomy-lo:#3e3e3e;--anatomy-faint:#2a2a2a;--anatomy-lit:#ffffff;
  --anatomy-halo:#050505;--anatomy-halo-opacity:.9;--anatomy-dot:#e6e6e6;
  --anatomy-red:#ff6b6b;--anatomy-green:#6be0a0;--anatomy-blue:#6b9bff;
  --anatomy-weight:.6px;--anatomy-ease:cubic-bezier(.32,.72,0,1);
  --anatomy-mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace;
  --anatomy-lift:inset 0 1px 0 0 #ffffff0a,inset 0 0 0 1px #ffffff06,0 0 0 1px #00000026,0 1px 1px -.5px #00000014,0 3px 3px -1.5px #00000014,0 6px 6px -3px #00000014,0 12px 12px -6px #00000014;
}
.iso[data-theme="light"]{
  --anatomy-page:#f2f2ef;--anatomy-card:#fbfbfa;--anatomy-text:#57575a;--anatomy-strong:#18181a;--anatomy-muted:#8c8c90;
  --anatomy-paper:#fbfbfa;--anatomy-face:#ffffff;--anatomy-top:#ffffff;
  --anatomy-shade-0:#dcdcd9;--anatomy-shade-1:#e5e5e2;--anatomy-shade-2:#ededea;--anatomy-shade-3:#f4f4f1;
  --anatomy-lit-top:#ffffff;--anatomy-lit-shade:#eeeeeb;
  --anatomy-hi:#26262a;--anatomy-mid:#8a8a8f;--anatomy-lo:#b4b4b8;--anatomy-faint:#d4d4d6;--anatomy-lit:#000000;
  --anatomy-halo:#8a8a80;--anatomy-halo-opacity:.32;--anatomy-dot:#3a3a3e;
  --anatomy-red:#e5484d;--anatomy-green:#30a46c;--anatomy-blue:#3e63dd;
  --anatomy-lift:inset 0 1px 0 0 #ffffff,0 0 0 1px #0000000f,0 1px 1px -.5px #0000000a,0 3px 3px -1.5px #0000000a,0 6px 6px -3px #0000000a,0 12px 12px -6px #0000000a;
}
.iso-svg{display:block;width:100%;height:auto;overflow:visible}
.iso-svg path,.iso-svg circle{vector-effect:non-scaling-stroke}
.iso-fill{fill:var(--anatomy-paper);stroke:none}
.iso-solid[data-lit]>.iso-fill{fill:var(--anatomy-face)}
.iso-shade,.iso-top{stroke:none}
.iso-shade[data-shade="0"]{fill:var(--anatomy-shade-0)}
.iso-shade[data-shade="1"]{fill:var(--anatomy-shade-1)}
.iso-shade[data-shade="2"]{fill:var(--anatomy-shade-2)}
.iso-shade[data-shade="3"]{fill:var(--anatomy-shade-3)}
.iso-top{fill:var(--anatomy-top)}
.iso-solid[data-lit]>.iso-top{fill:var(--anatomy-lit-top)}
.iso-solid[data-lit]>.iso-shade{fill:var(--anatomy-lit-shade)}
.iso-solid[data-seamless]>.iso-shade,.iso-solid[data-seamless]>.iso-top{stroke-width:.4;stroke-linejoin:round}
.iso-solid[data-seamless]>.iso-shade[data-shade="0"]{stroke:var(--anatomy-shade-0)}
.iso-solid[data-seamless]>.iso-shade[data-shade="1"]{stroke:var(--anatomy-shade-1)}
.iso-solid[data-seamless]>.iso-shade[data-shade="2"]{stroke:var(--anatomy-shade-2)}
.iso-solid[data-seamless]>.iso-shade[data-shade="3"]{stroke:var(--anatomy-shade-3)}
.iso-solid[data-seamless]>.iso-top{stroke:var(--anatomy-top)}
.iso-solid[data-seamless][data-lit]>.iso-top{stroke:var(--anatomy-lit-top)}
.iso-solid[data-seamless][data-lit]>.iso-shade{stroke:var(--anatomy-lit-shade)}
.iso-solid[data-lit]>.iso-edge{stroke:var(--anatomy-lit)}
.iso-halo{fill:var(--anatomy-halo);stroke:none;filter:blur(9px);opacity:var(--anatomy-halo-opacity);transform:translateY(3px)}
.iso-line{fill:none;stroke:var(--anatomy-lo);stroke-width:var(--anatomy-weight);stroke-linecap:round;stroke-linejoin:round}
.iso-line[data-tone="hi"]{stroke:var(--anatomy-hi)}
.iso-line[data-tone="mid"]{stroke:var(--anatomy-mid)}
.iso-line[data-tone="lo"]{stroke:var(--anatomy-lo)}
.iso-line[data-tone="faint"]{stroke:var(--anatomy-faint)}
.iso-line[data-tone="lit"]{stroke:var(--anatomy-lit)}
.iso-line[data-tone="red"]{stroke:var(--anatomy-red)}
.iso-line[data-tone="green"]{stroke:var(--anatomy-green)}
.iso-line[data-tone="blue"]{stroke:var(--anatomy-blue)}
.iso-line[data-dotted]{stroke-dasharray:.01 3.5;stroke-width:1}
.iso-line[data-dashed]{stroke-dasharray:3 3}
.iso-line[data-flow]{stroke-dasharray:2 6}
.iso-wire-end{fill:var(--anatomy-paper);stroke:var(--anatomy-lo);stroke-width:var(--anatomy-weight)}
.iso-wire[data-tone="hi"] .iso-wire-end{stroke:var(--anatomy-hi)}
.iso-wire[data-tone="mid"] .iso-wire-end{stroke:var(--anatomy-mid)}
.iso-wire[data-tone="faint"] .iso-wire-end{stroke:var(--anatomy-faint)}
.iso-wire[data-tone="lit"] .iso-wire-end{stroke:var(--anatomy-lit)}
.iso-dots circle{fill:var(--anatomy-dot);stroke:none;opacity:.32}
.iso-dots[data-tone="hi"] circle{opacity:.85}
.iso-dots[data-tone="mid"] circle{opacity:.45}
.iso-dots[data-tone="lo"] circle{opacity:.22}
.iso-dots[data-tone="faint"] circle{opacity:.12}
.iso-face-text{fill:var(--anatomy-mid);font-family:var(--anatomy-mono);letter-spacing:.04em}
.iso-face-text[data-tone="hi"]{fill:var(--anatomy-hi)}
.iso-face-text[data-tone="lo"]{fill:var(--anatomy-lo)}
.iso-face-text[data-tone="faint"]{fill:var(--anatomy-faint)}
.tb-body{fill:var(--anatomy-shade-2);stroke:none}
.tb-shine{fill:var(--anatomy-top);stroke:none}
.tb-shade{fill:var(--anatomy-shade-0);stroke:none}
.tb-ring{fill:none;stroke:var(--anatomy-lo);stroke-width:.45;stroke-linecap:butt;stroke-linejoin:round}
.tb-ring[data-tone="mid"]{stroke:var(--anatomy-mid)}
.tb-ring[data-tone="faint"]{stroke:var(--anatomy-faint)}
.tb-ring[data-tone="hi"]{stroke:var(--anatomy-hi)}
@keyframes iso-flow{to{stroke-dashoffset:-32}}
@keyframes iso-pulse{0%,100%{opacity:.18}12%{opacity:1}40%{opacity:.18}}
.iso-line[data-flow]{animation:iso-flow 1600ms linear infinite}
.iso-dots circle[data-pulse]{animation:iso-pulse 1600ms steps(1,end) infinite;animation-delay:var(--pulse-at,0ms)}
.iso-figure{margin:32px 0 36px}
.iso-plate{position:relative;padding:52px 24px;border-radius:0;background:var(--anatomy-card);box-shadow:0 0 0 1px var(--anatomy-mid);--anatomy-paper:var(--anatomy-card)}
.iso-plate-corners{position:absolute;inset:18px 20px;pointer-events:none}
.iso-plate-corner{position:absolute;color:var(--anatomy-muted);font-family:var(--anatomy-mono);font-size:10.5px;line-height:1;letter-spacing:.04em;white-space:nowrap}
.iso-plate-corner[data-corner="fig"]{top:0;left:0;color:var(--anatomy-text)}
.iso-plate-corner[data-corner="title"]{top:0;right:0;text-transform:uppercase;letter-spacing:.1em}
.iso-plate-corner[data-corner="hint"]{bottom:0;left:0;text-transform:uppercase;letter-spacing:.1em}
.iso-plate-corner[data-corner="readout"]{right:0;bottom:0;color:var(--anatomy-text);font-variant-numeric:tabular-nums}
.iso-plate .iso-svg{margin:0 auto}
.iso-legend{display:grid;gap:8px;margin-top:12px;color:var(--anatomy-muted);font-size:13px;line-height:1.55}
.iso-keys{display:flex;flex-wrap:wrap;gap:6px 18px}
.iso-key{display:inline-flex;align-items:center;gap:7px}
.iso-swatch{width:16px;height:10px;flex:none;overflow:visible}
.iso-swatch path{fill:none;stroke:var(--anatomy-hi);stroke-width:1;vector-effect:non-scaling-stroke;stroke-linejoin:round;stroke-linecap:round}
.iso-swatch[data-mark="raised"] path,.iso-swatch[data-mark="flat"] path{stroke:var(--anatomy-mid)}
.iso-swatch[data-mark="lit"] path{stroke:var(--anatomy-lit)}
.iso-swatch[data-mark="dim"] path{stroke:var(--anatomy-lo)}
.iso-swatch[data-mark="dotted"] path{stroke-dasharray:.01 3;stroke-width:1.4}
.iso-swatch[data-mark="dashed"] path{stroke-dasharray:3 2.5}
.iso-swatch[data-mark="red"] path{stroke:var(--anatomy-red)}
.iso-swatch[data-mark="green"] path{stroke:var(--anatomy-green)}
.iso-swatch[data-mark="blue"] path{stroke:var(--anatomy-blue)}
.iso-swatch-crease{stroke:var(--anatomy-lo)!important}
@media (max-width:560px){.iso-plate{padding:48px 12px 70px}.iso-plate-corner[data-corner="hint"]{bottom:18px}}
@media (prefers-reduced-motion:reduce){.iso-line[data-flow],.iso-dots circle[data-pulse]{animation:none}}
`
