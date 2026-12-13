import { fractionalPart } from "@maple/ui/lib/number"
import type { MachineFinish as LegacyMachineFinish } from "./palette"
import * as THREE from "three"
import {
	type Child,
	group,
	inkOutline,
	mesh,
	paperMaterial,
	type Running,
	type Scope,
	shadeFaces,
	type Vec3,
} from "./kit"
import { Number as Num, Array as Arr } from "effect"
import { codeUnitAt } from "@maple/strings"

/** The shared finish, its `running` read live so a pause needs no rebuild. */
export type MachineFinish = Omit<LegacyMachineFinish, "running"> & { readonly running: Running }

/** Colours the shared finish does not carry, resolved and faded like the rest. */
export type MapleFinish = MachineFinish & {
	stone: string
	iron: string
	glow: string
	timber: string
	shingle: string
	shutter: string
	/** Request volume in [0, 1]; 0 means idle, so chimneys go cold. */
	activity: number
	/** Error-rate health: elevated brings a worker, degraded darkens lamps and flies a flag. */
	trouble: "healthy" | "elevated" | "degraded"
	/** Stable per-node hash, so each homestead keeps its own roof, yard and quirks. */
	seed: number
	soil: string
	water: string
	moss: string
	/** Dark paper: lit lamps throw a pool of light on the ground. */
	night: boolean
	/** Seconds of wind so far: one clock for the whole map, standing still while it is paused. */
	wind: () => number
}

/** Sways something on the map's wind. A rebuilt machine picks its swing up where it was, and
 * one that is not running holds its pose. */
export function breeze(
	scope: Scope,
	{ running, wind }: Pick<MapleFinish, "running" | "wind">,
	apply: (seconds: number) => void,
) {
	apply(wind())
	scope.frames.push(() => {
		if (running()) apply(wind())
	})
}

/** FNV-1a over a node id: the same service always draws the same homestead. */
export function seedOf(id: string) {
	return (
		Arr.reduce(Array.from(id), 2166136261, (hash, char) =>
			Math.imul(hash ^ codeUnitAt(char, 0), 16777619),
		) >>> 0
	)
}

/** A deterministic choice in [0, n) for one named trait of a seeded machine. */
export function variant(seed: number, salt: number, n: number) {
	const mixed = Math.imul(seed ^ Math.imul(Num.increment(salt), 0x9e3779b1), 0x85ebca6b)
	return Num.remainder((mixed ^ (mixed >>> 15)) >>> 0, n)
}

/** One solid in a merged batch: a box or an n-sided prism, placed and turned. */
export type Part =
	| { box: readonly [number, number, number]; at: Vec3; turn?: Vec3 }
	| { prism: readonly [number, number, number, number]; at: Vec3; turn?: Vec3 }

function partGeometry(part: Part) {
	const base =
		"box" in part ? new THREE.BoxGeometry(...part.box) : new THREE.CylinderGeometry(...part.prism)
	const solid = base.toNonIndexed()
	base.dispose()
	const [rx, ry, rz] = part.turn ?? [0, 0, 0]
	solid.applyMatrix4(new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rx, ry, rz)))
	solid.translate(...part.at)
	// Flat facet normals after the turn, so face tones follow the world-facing side.
	solid.computeVertexNormals()
	return solid
}

function mergeParts(parts: readonly Part[]) {
	const solids = Arr.map(parts, partGeometry)
	const join = (name: string) =>
		new THREE.Float32BufferAttribute(
			Arr.flatMap(solids, (solid) => Array.from(solid.getAttribute(name).array)),
			3,
		)
	const merged = new THREE.BufferGeometry()
	merged.setAttribute("position", join("position"))
	merged.setAttribute("normal", join("normal"))
	Arr.forEach(solids, (solid) => solid.dispose())
	return shadeFaces(merged)
}

/** Many solids in one mesh and one ink draw: hoops, shingles, logs, shutters. */
export function inkParts(
	_scope: Scope,
	{ parts, color, ink }: { parts: readonly Part[]; color: string; ink: string },
): Child {
	if (parts.length === 0) return null
	const faces = mergeParts(parts)
	const lines = new THREE.EdgesGeometry(faces, 20)
	return group({}, [mesh(faces, paperMaterial(color)), inkOutline(lines, ink)])
}

export const range = (count: number) => Array.from({ length: Num.ReducerMax.combine(0, count) }, (_, i) => i)

/** An octagon of end grain on an x- or z-facing cut. */
export function grain([x, y, z]: Vec3, normal: "x" | "z", radius: number) {
	const at = (k: number) => {
		const u = Num.multiply(radius, Math.cos(Num.divideUnsafe(Num.multiply(k, Math.PI), 4))),
			v = Num.multiply(radius, Math.sin(Num.divideUnsafe(Num.multiply(k, Math.PI), 4)))
		return normal === "x" ? [x, Num.sum(y, v), Num.sum(z, u)] : [Num.sum(x, u), Num.sum(y, v), z]
	}
	return Arr.flatMap(range(8), (k) => [...at(k), ...at(Num.increment(k))])
}

/** Smoke that reads request volume: one lazy wisp near idle, a thick fast column when busy,
 * sooty when the service is degraded, none at all when idle. Frozen when paused. */
export function mapleSmoke(scope: Scope, { position, finish }: { position: Vec3; finish: MapleFinish }) {
	if (finish.activity <= 0) return null
	const count = Num.sum(3, Num.round(Num.multiply(finish.activity, 5), 0))
	const speed = Num.sum(0.16, Num.multiply(finish.activity, 0.24))
	const color = finish.trouble === "degraded" ? finish.iron : finish.tape
	const puffs = new THREE.InstancedMesh(
		shadeFaces(new THREE.IcosahedronGeometry(0.15, 0)),
		new THREE.MeshBasicMaterial({
			color,
			vertexColors: true,
			transparent: true,
			opacity: 0.6,
			depthWrite: false,
		}),
		count,
	)
	puffs.position.set(...position)
	puffs.frustumCulled = false
	puffs.raycast = () => {}
	const pose = new THREE.Object3D()
	const phase = Num.divideUnsafe(variant(finish.seed, 32, 100), 100)
	breeze(scope, finish, (seconds) => {
		for (let i = 0; i < count; i = Num.increment(i)) {
			const t = fractionalPart(
				Num.sum(Num.sum(Num.multiply(seconds, speed), Num.divideUnsafe(i, count)), phase),
			)
			const size = Num.multiply(
				Num.multiply(
					Num.sum(0.5, Num.multiply(finish.activity, 0.58)),
					Math.sin(Num.multiply(Math.PI, t)),
				),
				Num.sum(0.68, t),
			)
			pose.position.set(
				Num.sum(
					Num.multiply(Num.multiply(t, t), 0.64),
					Num.multiply(0.045, Math.sin(Num.multiply(10, t))),
				),
				Num.multiply(t, Num.sum(0.86, Num.multiply(finish.activity, 0.64))),
				Num.multiply(-0.14, t),
			)
			pose.scale.set(Num.multiply(size, 1.25), size, size)
			pose.rotation.z = Num.sum(Num.multiply(t, 4), i)
			pose.updateMatrix()
			puffs.setMatrixAt(i, pose.matrix)
		}
		puffs.instanceMatrix.needsUpdate = true
	})
	return puffs
}
