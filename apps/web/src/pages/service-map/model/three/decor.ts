import * as THREE from "three"
import { type Child, group, inkBox, inkLines, inkSolid, mesh, type Scope, type Vec3 } from "./kit"
import type { MachineFinish } from "./props"
import { Number as Num, Array as Arr } from "effect"

/** A flat, double-sided triangle with an ink edge: pennants, bunting, pinwheel blades. */
export function flag(
	_scope: Scope,
	{ corners, color, ink }: { corners: readonly [Vec3, Vec3, Vec3]; color: string; ink: string },
): Child {
	const geometry = new THREE.BufferGeometry()
	geometry.setAttribute("position", new THREE.Float32BufferAttribute(corners.flat(), 3))
	const [a, b, c] = corners
	return [
		mesh(
			geometry,
			new THREE.MeshBasicMaterial({
				color,
				side: THREE.DoubleSide,
				polygonOffset: true,
				polygonOffsetFactor: 1,
				polygonOffsetUnits: 1,
			}),
		),
		inkLines([...a, ...b, ...b, ...c, ...c, ...a], ink),
	]
}

/** A sagging string of party flags across a wall's front face. */
export function bunting(scope: Scope, { from, to, finish }: { from: Vec3; to: Vec3; finish: MachineFinish }) {
	const flags = 6
	const at = (t: number) => {
		const sag = Num.multiply(Math.sin(Num.multiply(Math.PI, t)), 0.16)
		return [
			Num.sum(from[0], Num.multiply(Num.subtract(to[0], from[0]), t)),
			Num.subtract(Num.sum(from[1], Num.multiply(Num.subtract(to[1], from[1]), t)), sag),
			Num.sum(from[2], Num.multiply(Num.subtract(to[2], from[2]), t)),
		] as const
	}
	const string = Array.from({ length: 12 }, (_, i) => [
		...at(Num.divideUnsafe(i, 12)),
		...at(Num.divideUnsafe(Num.increment(i), 12)),
	]).flat()
	return group({}, [
		inkLines(string, finish.ink),
		Array.from({ length: flags }, (_, i) => {
			const a = at(Num.divideUnsafe(Num.sum(i, 0.15), flags)),
				b = at(Num.divideUnsafe(Num.sum(i, 0.85), flags)),
				mid = at(Num.divideUnsafe(Num.sum(i, 0.5), flags))
			return flag(scope, {
				corners: [[...a], [...b], [mid[0], Num.subtract(mid[1], 0.2), mid[2]]],
				color: finish.gifts[Num.remainder(i, finish.gifts.length)] ?? finish.face,
				ink: finish.ink,
			})
		}),
	])
}

/** A hanging lantern on a bracket beside an x-facing door, lit in Maple amber. */
export function lantern(_scope: Scope, { position, finish }: { position: Vec3; finish: MachineFinish }) {
	const [x, y, z] = position
	return group({}, [
		inkLines(
			[
				x,
				Num.sum(y, 0.2),
				z,
				Num.sum(x, 0.14),
				Num.sum(y, 0.2),
				z,
				Num.sum(x, 0.14),
				Num.sum(y, 0.2),
				z,
				Num.sum(x, 0.14),
				Num.sum(y, 0.12),
				z,
			],
			finish.ink,
		),
		inkBox({
			size: [0.1, 0.13, 0.1],
			position: [Num.sum(x, 0.14), Num.sum(y, 0.05), z],
			color: finish.gifts[2] ?? finish.signal,
			ink: finish.ink,
		}),
		inkBox({
			size: [0.13, 0.03, 0.13],
			position: [Num.sum(x, 0.14), Num.sum(y, 0.125), z],
			color: finish.face,
			ink: finish.ink,
		}),
	])
}

/** The pool of light a lit lamp throws on the ground at night: steady, and never catches a click. */
export function lampPool({ position, radius, color }: { position: Vec3; radius: number; color: string }) {
	const pool = mesh(
		new THREE.CircleGeometry(radius, 24).rotateX(Num.divideUnsafe(-Math.PI, 2)),
		new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.16, depthWrite: false }),
		{ position },
	)
	pool.renderOrder = 1
	pool.raycast = () => {}
	return pool
}

/** A sugaring spout tapped into a vat with its sap bucket hanging below. */
export function mapleTap(_scope: Scope, { position, finish }: { position: Vec3; finish: MachineFinish }) {
	const bucket = new THREE.CylinderGeometry(0.11, 0.08, 0.2, 6)
	const [x, y, z] = position
	return group({}, [
		inkBox({
			size: [0.14, 0.04, 0.04],
			position: [Num.sum(x, 0.07), y, z],
			color: finish.face,
			ink: finish.ink,
		}),
		inkLines([Num.sum(x, 0.12), y, z, Num.sum(x, 0.12), Num.subtract(y, 0.12), z], finish.ink),
		inkSolid({
			geometry: bucket,
			position: [Num.sum(x, 0.12), Num.subtract(y, 0.22), z],
			color: finish.face,
			ink: finish.ink,
		}),
		inkLines(ringAt([Num.sum(x, 0.12), Num.subtract(y, 0.13), z], 0.105, 6), finish.ink),
	])
}

function ringAt([x, y, z]: Vec3, radius: number, sides: number) {
	return Array.from({ length: sides }, (_, i) => {
		const a = Num.divideUnsafe(Num.multiply(Num.multiply(i, Math.PI), 2), sides),
			b = Num.divideUnsafe(Num.multiply(Num.multiply(Num.increment(i), Math.PI), 2), sides)
		return [
			Num.sum(x, Num.multiply(radius, Math.sin(a))),
			y,
			Num.sum(z, Num.multiply(radius, Math.cos(a))),
			Num.sum(x, Num.multiply(radius, Math.sin(b))),
			y,
			Num.sum(z, Num.multiply(radius, Math.cos(b))),
		]
	}).flat()
}

/** Split firewood stacked three, two, one, end grain toward the camera's right. */
export function logPile(_scope: Scope, { finish, base }: { finish: MachineFinish; base: number }) {
	const log = new THREE.CylinderGeometry(0.15, 0.15, 1.1, 8)
	const logs = [
		[-0.3, 0],
		[0, 0],
		[0.3, 0],
		[-0.15, 1],
		[0.15, 1],
		[0, 2],
	] as const
	return group(
		{},
		Arr.map(logs, ([z, row]) => {
			const y = Num.sum(Num.sum(base, 0.15), Num.multiply(row, 0.26))
			return group({}, [
				inkSolid({
					geometry: log,
					position: [0, y, Num.sum(z, 0.25)],
					rotation: [0, 0, Num.divideUnsafe(Math.PI, 2)],
					color: finish.kraft,
					ink: finish.ink,
				}),
				inkLines(endGrain([0.551, y, Num.sum(z, 0.25)]), finish.ink),
			])
		}),
	)
}

/** Growth rings on the cut end of an x-aligned log. */
function endGrain([x, y, z]: Vec3) {
	return Array.from({ length: 8 }, (_, i) => {
		const a = Num.divideUnsafe(Num.multiply(i, Math.PI), 4),
			b = Num.divideUnsafe(Num.multiply(Num.increment(i), Math.PI), 4)
		return [
			x,
			Num.sum(y, Num.multiply(0.07, Math.sin(a))),
			Num.sum(z, Num.multiply(0.07, Math.cos(a))),
			x,
			Num.sum(y, Num.multiply(0.07, Math.sin(b))),
			Num.sum(z, Num.multiply(0.07, Math.cos(b))),
		]
	}).flat()
}

/** A clump of red-capped toadstools. */
export function toadstools(_scope: Scope, { position, finish }: { position: Vec3; finish: MachineFinish }) {
	const cap = new THREE.CylinderGeometry(0.03, 0.13, 0.1, 8)
	const [x, y, z] = position
	const clumps = [
		[0, 0, 1],
		[0.2, 0.12, 0.75],
		[-0.1, 0.22, 0.6],
	] as const
	return group(
		{},
		Arr.map(clumps, ([dx, dz, scale]) =>
			group({ position: [Num.sum(x, dx), y, Num.sum(z, dz)], scale }, [
				inkBox({
					size: [0.07, 0.16, 0.07],
					position: [0, 0.08, 0],
					color: finish.tape,
					ink: finish.ink,
				}),
				inkSolid({
					geometry: cap,
					position: [0, 0.2, 0],
					color: finish.gifts[0] ?? finish.signal,
					ink: finish.ink,
				}),
			]),
		),
	)
}
