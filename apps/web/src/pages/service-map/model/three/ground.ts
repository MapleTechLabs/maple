import { FACE_TONE, fade, type InkPalette } from "./appearance"
import type { FactoryLink } from "./factory-routing"
import type { District } from "./spatial-layout"
import * as THREE from "three"
import {
	type Child,
	group,
	inkBox,
	inkLines,
	inkOutline,
	mesh,
	paperMaterial,
	type Scope,
	shadeFaces,
	type Vec3,
} from "./kit"
import { linkSeed } from "./transport"
import { Number as Num, Array as Arr, Order } from "effect"
import { codeUnitAt } from "@maple/strings"

// The zone and path drawing: stone terraces, meadow mats, worn paths, terrace steps and their
// helpers.

/** Zones and terraces are solid plinths standing on the paper. */
export const PLINTH_FLOOR = -0.14

const MOSS = 0.07

/** Between the meadow floor (-0.15) and the mats' base, so paths never fight either. */
const WORN_Y = -0.143

/** Cascade terraces are dry-stone retaining walls under a moss mat, with grass
 * drooping over the top edge so the cut sits naturally in the meadow. */
export function stoneTerrace(
	_scope: Scope,
	{ district, palette }: { district: District; palette: InkPalette },
) {
	const [x, y, z] = district.position
	const { width, depth } = district
	const top = Num.sum(y, 0.16)
	const body = Num.subtract(Num.subtract(top, MOSS), PLINTH_FLOOR)
	const joints = stoneCourses(district, body)
	const edge = Num.subtract(top, MOSS)
	const front = (s: number): Vec3 => [
		Num.sum(x, s),
		edge,
		Num.sum(Num.sum(z, Num.divideUnsafe(depth, 2)), 0.03),
	]
	const side = (s: number): Vec3 => [
		Num.sum(Num.sum(x, Num.divideUnsafe(width, 2)), 0.03),
		edge,
		Num.sum(z, s),
	]
	const fringe = [
		...grassFringe(width, front, [0, 0, 1], district.id),
		...grassFringe(depth, side, [1, 0, 0], district.id),
	]
	return group({}, [
		inkBox({
			position: [x, Num.sum(PLINTH_FLOOR, Num.divideUnsafe(body, 2)), z],
			size: [width, body, depth],
			color: palette.stone,
			ink: palette.ink,
		}),
		inkBox({
			position: [x, Num.subtract(top, Num.divideUnsafe(MOSS, 2)), z],
			size: [Num.sum(width, 0.06), MOSS, Num.sum(depth, 0.06)],
			color: palette.plinth,
			ink: palette.ink,
		}),
		inkLines(joints, fade(palette.ink, palette.stone, 0.45)),
		inkLines(fringe, palette.evergreen),
	])
}

/** A small stable number per zone id, so wobble and tufts never reshuffle. */
function zoneSeed(id: string) {
	let seed = 7
	for (let i = 0; i < id.length; i = Num.increment(i))
		seed = Num.remainder(Num.sum(Num.multiply(seed, 31), codeUnitAt(id, i)), 997)
	return seed
}

/** Atlas zones in Maple are a soft-edged mat of moss over a soil lip. The
 * outline wobbles mostly outward, never more than 0.11 inside the layout
 * rectangle, so pads stay covered and belts still land on turf. */
function meadowOutline({ id, width, depth }: District) {
	const radius = Num.ReducerMin.combineAll([1.1, Num.divideUnsafe(width, 3), Num.divideUnsafe(depth, 3)])
	const rounded = new THREE.Shape()
	const [w, d] = [Num.divideUnsafe(width, 2), Num.divideUnsafe(depth, 2)]
	rounded.moveTo(Num.sum(-w, radius), -d)
	rounded.lineTo(Num.subtract(w, radius), -d)
	rounded.quadraticCurveTo(w, -d, w, Num.sum(-d, radius))
	rounded.lineTo(w, Num.subtract(d, radius))
	rounded.quadraticCurveTo(w, d, Num.subtract(w, radius), d)
	rounded.lineTo(Num.sum(-w, radius), d)
	rounded.quadraticCurveTo(-w, d, -w, Num.subtract(d, radius))
	rounded.lineTo(-w, Num.sum(-d, radius))
	rounded.quadraticCurveTo(-w, -d, Num.sum(-w, radius), -d)
	const perimeter = Num.multiply(2, Num.sum(width, depth))
	const samples = Num.ReducerMax.combine(48, Num.round(Num.divideUnsafe(perimeter, 0.25), 0))
	const ring = rounded.getSpacedPoints(samples).slice(0, samples)
	const salt = zoneSeed(id)
	// Whole-number frequencies keep the noise periodic, so the outline closes cleanly.
	const waves = Arr.map(
		[
			{ k: 2, a: 0.45 },
			{ k: 5, a: 0.35 },
			{ k: Num.ReducerMax.combine(7, Num.round(Num.divideUnsafe(perimeter, 1.6), 0)), a: 0.2 },
		],
		(wave, i) => ({
			...wave,
			phase: Num.multiply(
				Num.remainder(Num.multiply(salt, Num.sum(i, 3)), 360),
				Num.divideUnsafe(Math.PI, 180),
			),
		}),
	)
	const outline = Arr.map(ring, (point, i) => {
		const t = Num.divideUnsafe(i, samples)
		const next = ring[Num.remainder(Num.increment(i), samples)] ?? point,
			previous = ring[Num.remainder(Num.decrement(Num.sum(i, samples)), samples)] ?? point
		const tangent = next.clone().sub(previous).normalize()
		const noise = Arr.reduce(waves, 0, (sum, { k, a, phase }) =>
			Num.sum(
				sum,
				Num.multiply(
					a,
					Math.sin(Num.sum(Num.multiply(Num.multiply(Num.multiply(2, Math.PI), k), t), phase)),
				),
			),
		)
		return point
			.clone()
			.addScaledVector(
				new THREE.Vector2(tangent.y, -tangent.x),
				Num.sum(0.09, Num.multiply(0.2, noise)),
			)
	})
	return new THREE.Shape(outline)
}

/** Neighbouring namespaces get slightly different moss, so each zone reads as its own field. */
function zoneMoss(id: string, palette: InkPalette) {
	const tones = [
		palette.plinth,
		fade(palette.plinth, palette.evergreen, 0.35),
		fade(palette.plinth, palette.kraft, 0.22),
		fade(palette.plinth, palette.stone, 0.25),
	]
	return tones[Num.remainder(zoneSeed(id), tones.length)] ?? palette.plinth
}

export function meadowMat(_scope: Scope, { district, palette }: { district: District; palette: InkPalette }) {
	const [x, y, z] = district.position
	const top = Num.sum(y, 0.16)
	const edge = meadowOutline(district)
	const faces = new THREE.ExtrudeGeometry(edge, {
		depth: Num.subtract(top, PLINTH_FLOOR),
		bevelEnabled: false,
	})
	// Shape y becomes world -z, extrusion becomes height.
	faces.rotateX(Num.divideUnsafe(-Math.PI, 2)).translate(x, PLINTH_FLOOR, z)
	shadeFaces(faces)
	const lines = new THREE.EdgesGeometry(faces, 35)
	const tufts = meadowTufts(edge, x, top, z, district.id)
	const turf = mesh(faces, paperMaterial("#ffffff"))
	paintTurf(turf.geometry, zoneMoss(district.id, palette), palette.soil)
	return group({}, [turf, inkOutline(lines, palette.ink), inkLines(tufts, palette.evergreen)])
}

/** Moss on the top face, soil on the sides, keeping the baked isometric tones.
 * Rewrites the colour attribute in place so palette changes need no new geometry. */
function paintTurf(geometry: THREE.BufferGeometry, moss: string, soil: string) {
	const normal = geometry.getAttribute("normal")
	const colors = geometry.getAttribute("color")
	if (normal == null || colors == null) return
	const [top, wall] = [new THREE.Color(moss), new THREE.Color(soil)]
	const tone = new THREE.Color()
	for (let i = 0; i < normal.count; i = Num.increment(i)) {
		const [nx, ny, nz] = [normal.getX(i), normal.getY(i), normal.getZ(i)]
		const shade =
			ny > 0.5
				? FACE_TONE.top
				: nz > 0.5
					? FACE_TONE.front
					: nx > 0.5
						? FACE_TONE.side
						: FACE_TONE.hidden
		tone.copy(ny > 0.5 ? top : wall).multiplyScalar(shade)
		colors.setXYZ(i, tone.r, tone.g, tone.b)
	}
	colors.needsUpdate = true
}

/** Grass blades poking up and out along the mat's edge, a pair every few steps. */
function meadowTufts(edge: THREE.Shape, x: number, top: number, z: number, seed: string) {
	const ring = edge.extractPoints(1).shape
	const salt = zoneSeed(seed)
	const points: number[] = []
	Arr.forEach(ring, (point, i) => {
		if (Num.remainder(Num.sum(i, salt), 5) !== 0) return
		const next = ring[Num.remainder(Num.increment(i), ring.length)] ?? point
		const tangent = next.clone().sub(point).normalize()
		const [ox, oz] = [tangent.y, tangent.x]
		const [px, pz] = [Num.sum(x, point.x), Num.subtract(z, point.y)]
		for (const lean of [0.03, 0.07]) {
			const height = Num.sum(0.07, Num.multiply(Num.remainder(Num.sum(salt, i), 3), 0.025))
			points.push(
				px,
				top,
				pz,
				Num.sum(px, Num.multiply(ox, lean)),
				Num.sum(top, height),
				Num.sum(pz, Num.multiply(oz, lean)),
			)
		}
	})
	return points
}

/** Short drooping grass strokes along an edge, outward along `out`, seeded so a
 * zone keeps its tufts across renders. */
function grassFringe(length: number, at: (s: number) => Vec3, out: Vec3, seed: string) {
	const points: number[] = []
	const salt = zoneSeed(seed)
	for (
		let i = 0, s = Num.sum(Num.divideUnsafe(-length, 2), 0.15);
		s < Num.subtract(Num.divideUnsafe(length, 2), 0.1);
		i = Num.increment(i)
	) {
		const [px, py, pz] = at(s)
		const drop = Num.sum(
			0.05,
			Num.multiply(Num.divideUnsafe(Num.remainder(Num.sum(salt, Num.multiply(i, 7)), 5), 5), 0.08),
		)
		const lean = Num.sum(0.02, Num.multiply(Num.remainder(Num.sum(salt, Num.multiply(i, 3)), 3), 0.015))
		points.push(
			px,
			py,
			pz,
			Num.sum(px, Num.multiply(out[0], lean)),
			Num.subtract(py, drop),
			Num.sum(pz, Num.multiply(out[2], lean)),
		)
		s = Num.sum(
			s,
			Num.sum(0.14, Num.multiply(Num.remainder(Num.sum(salt, Num.multiply(i, 11)), 4), 0.05)),
		)
	}
	return points
}

/** Trodden earth under every Atlas boardwalk: one ragged strip per belt, all
 * merged into one mesh just above the meadow. Mats sit higher and cover it. */
export function wornPaths(
	_scope: Scope,
	{ links, palette }: { links: ReadonlyArray<FactoryLink>; palette: InkPalette },
) {
	const vertices: number[] = [],
		indices: number[] = []
	for (const link of links) {
		const salt = linkSeed(link.id)
		const length = link.curve.getLength()
		const samples = Num.ReducerMax.combine(8, Math.ceil(Num.divideUnsafe(length, 0.2)))
		const start = Num.divideUnsafe(vertices.length, 3)
		for (let i = 0; i <= samples; i = Num.increment(i)) {
			const point = link.curve.getPointAt(Num.divideUnsafe(i, samples))
			const tangent = link.curve.getTangentAt(Num.divideUnsafe(i, samples))
			const side = new THREE.Vector3(tangent.z, 0, -tangent.x).normalize()
			for (const sign of [-1, 1]) {
				// Ragged edges: each side frays on its own seeded rhythm.
				const fray = Num.sum(
					Num.multiply(
						Math.sin(Num.sum(Num.sum(Num.multiply(i, 1.7), salt), Num.multiply(sign, 2.3))),
						0.5,
					),
					Num.multiply(Math.sin(Num.sum(Num.multiply(i, 0.61), Num.multiply(salt, 0.37))), 0.5),
				)
				const half = Num.sum(
					Num.sum(link.kind === "conveyor" ? 0.36 : 0.24, 0.16),
					Num.multiply(fray, 0.08),
				)
				const edge = point.clone().addScaledVector(side, Num.multiply(sign, half))
				vertices.push(edge.x, WORN_Y, edge.z)
			}
			if (i < samples) {
				const n = Num.sum(start, Num.multiply(i, 2))
				indices.push(
					n,
					Num.sum(n, 2),
					Num.increment(n),
					Num.increment(n),
					Num.sum(n, 2),
					Num.sum(n, 3),
				)
			}
		}
	}
	const paths = new THREE.BufferGeometry()
	paths.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3))
	paths.setIndex(indices)
	const meadow = fade(palette.plinth, palette.paper, 0.4)
	return mesh(
		paths,
		new THREE.MeshBasicMaterial({
			color: fade(palette.soil, meadow, 0.35),
			side: THREE.DoubleSide,
			polygonOffset: true,
			polygonOffsetFactor: 1,
			polygonOffsetUnits: 1,
		}),
	)
}

/** Timber steps down the gap between neighbouring Cascade terraces. They sit at
 * the near end of the shared edge, past the outermost machine, where no belt runs. */
export function terraceSteps(
	_scope: Scope,
	{ districts, palette }: { districts: ReadonlyArray<District>; palette: InkPalette },
): Child {
	const tiers = Arr.sort(
		districts,
		Order.mapInput(Order.Number, (district: District) => district.position[0]),
	)
	return Arr.flatMap(tiers.slice(1), (lower, i) => {
		const upper = tiers[i]
		if (upper === undefined) return []
		const from = Num.sum(upper.position[0], Num.divideUnsafe(upper.width, 2)),
			to = Num.subtract(lower.position[0], Num.divideUnsafe(lower.width, 2))
		const drop = Num.subtract(upper.position[1], lower.position[1])
		if (Num.subtract(to, from) < 0.3 || drop <= 0) return []
		const z = Num.subtract(
			Num.ReducerMin.combine(
				Num.sum(upper.position[2], Num.divideUnsafe(upper.depth, 2)),
				Num.sum(lower.position[2], Num.divideUnsafe(lower.depth, 2)),
			),
			0.45,
		)
		const count = 3
		const tread = Num.divideUnsafe(Num.subtract(to, from), count)
		const lowTop = Num.sum(lower.position[1], 0.16)
		return Array.from({ length: count }, (_, step) => {
			const height = Num.subtract(
				Num.sum(
					lowTop,
					Num.divideUnsafe(Num.multiply(drop, Num.subtract(count, step)), Num.increment(count)),
				),
				PLINTH_FLOOR,
			)
			return inkBox({
				position: [
					Num.sum(from, Num.multiply(tread, Num.sum(step, 0.5))),
					Num.sum(PLINTH_FLOOR, Num.divideUnsafe(height, 2)),
					z,
				],
				size: [tread, height, 0.5],
				color: palette.kraft,
				ink: palette.ink,
			})
		})
	})
}

/** Dry-stone courses on the two visible faces: bed joints every course and
 * staggered head joints with a little irregular spacing, like laid fieldstone. */
function stoneCourses({ position: [x, , z], width, depth }: District, body: number) {
	const joints: number[] = []
	const course = 0.17
	const courses = Num.ReducerMax.combine(1, Num.round(Num.divideUnsafe(body, course), 0))
	const rise = Num.divideUnsafe(body, courses)
	const faces = [
		{
			length: width,
			at: (s: number, h: number) => [Num.sum(x, s), h, Num.sum(z, Num.divideUnsafe(depth, 2))],
		},
		{
			length: depth,
			at: (s: number, h: number) => [Num.sum(x, Num.divideUnsafe(width, 2)), h, Num.sum(z, s)],
		},
	]
	for (let c = 0; c < courses; c = Num.increment(c)) {
		const low = Num.sum(PLINTH_FLOOR, Num.multiply(c, rise)),
			high = Num.sum(low, rise)
		for (const { length, at } of faces) {
			if (c > 0)
				joints.push(...at(Num.divideUnsafe(-length, 2), low), ...at(Num.divideUnsafe(length, 2), low))
			let s = Num.sum(
				Num.sum(Num.divideUnsafe(-length, 2), 0.12),
				Num.multiply(Num.remainder(c, 2), 0.17),
			)
			for (
				let stone = c;
				s < Num.subtract(Num.divideUnsafe(length, 2), 0.08);
				stone = Num.increment(stone)
			) {
				joints.push(...at(s, low), ...at(s, high))
				s = Num.sum(s, Num.sum(0.3, Num.multiply(Num.remainder(Num.multiply(stone, 7), 5), 0.04)))
			}
		}
	}
	return joints
}
