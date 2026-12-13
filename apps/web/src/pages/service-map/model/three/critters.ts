import { fractionalPart } from "@maple/ui/lib/number"
import type { InkPalette } from "./palette"
import { DEER_NECK, DEER_YAW, drawBird, drawBlimp, drawDeerHead, drawDuck } from "./maple-scenery"
import type { Waterway } from "./maple-scenery-field"
import { type Bounds, hash, prototypes, type Sketch, sketchOf } from "./maple-scenery-sketch"
import * as THREE from "three"
import { lampPool } from "./decor"
import { group, inkBox, inkSolid, mesh, type Running, type Scope, sketchDrawing, type Vec3 } from "./kit"
import { Number as Num, Context, Random, Array as Arr } from "effect"

const liveRandom = Context.get(Context.empty(), Random.Random)

/** Seconds of motion so far; frozen while paused. */
export function clock(scope: Scope, running: Running): { value: number } {
	const elapsed = { value: 0 }
	scope.frames.push((delta) => {
		if (running()) elapsed.value = Num.sum(elapsed.value, Num.ReducerMin.combine(delta, 0.05))
	})
	return elapsed
}

/** Seconds a clicked duck spends hopping. */
export const HOP = 0.45

/** Seconds a startled duck takes to fly off, and later to glide back in. */
export const FLIGHT = 2.6

/** Clicks in quick succession that scare a duck off the lake. */
const STARTLE = 5

/** Seconds a duck stays away before it comes back. */
const AWAY = 25

/** What a click on a duck did: the scene keeps drawing for `seconds` and quacks `alarm` or not.
 * `null` when the duck is off the lake, so the click is a plain miss. */
export type DuckClick = { readonly seconds: number; readonly alarm: boolean } | null

/** Each duck's click hit box, mapped to what a click on it does. */
export const duckClicks = new WeakMap<THREE.Object3D, () => DuckClick>()

interface Duck {
	readonly phase: number
	readonly lane: number
	readonly speed: number
	/** When the current hop lands, in seconds on `performance.now()`'s clock. */
	landsAt: number
	/** Quick clicks so far, and when the last one came. */
	strikes: number
	struckAt: number
	/** When the duck took off; `null` while it is on the water. */
	tookOffAt: number | null
}

/** Mallards paddle a steady loop round the lake. A click makes one hop and quack; a few quick
 * clicks and the duck flies off, gliding back in a while later. Each duck's hit box carries
 * `duckClicks` entry, which the scene's click handler calls. */
export function ducks(
	scope: Scope,
	{
		water,
		floor,
		palette,
		running,
	}: { water: Waterway; floor: number; palette: InkPalette; running: Running },
): ReadonlyArray<THREE.Group> {
	const elapsed = clock(scope, running)
	const flock = Arr.map([0.12, 0.16, 0.6], (phase, i): Duck => ({
		phase,
		lane: Num.multiply(Num.subtract(hash(i, 8.1), 0.5), 0.7),
		speed: 0.13,
		landsAt: 0,
		strikes: 0,
		struckAt: 0,
		tookOffAt: null,
	}))
	const now = () => Num.divideUnsafe(performance.now(), 1000)
	const draw = (sketch: Sketch) => {
		const stock = prototypes()
		drawDuck(sketch, stock, palette)
		stock.dispose()
	}
	const click = (duck: Duck): DuckClick => {
		const t = now()
		if (duck.tookOffAt !== null) return null
		duck.strikes = Num.subtract(t, duck.struckAt) < 1.5 ? Num.increment(duck.strikes) : 1
		duck.struckAt = t
		if (duck.strikes < STARTLE) {
			duck.landsAt = Num.sum(t, HOP)
			return { seconds: HOP, alarm: false }
		}
		duck.strikes = 0
		duck.landsAt = 0
		duck.tookOffAt = t
		return { seconds: FLIGHT, alarm: true }
	}
	// The duck is tiny on screen, so a roomier invisible box takes its clicks.
	const target = (duck: Duck) => {
		const box = mesh(
			new THREE.BoxGeometry(0.4, 0.3, 0.3),
			new THREE.MeshBasicMaterial({ visible: false }),
			{
				position: [0, 0.1, 0],
			},
		)
		duckClicks.set(box, () => click(duck))
		return box
	}
	// Wings hinge at the shoulders, folded out of sight until the duck takes off.
	const wing = (side: number) => {
		const hinge = group({ position: [-0.01, 0.09, Num.multiply(side, 0.055)] }, [
			inkBox({
				size: [0.11, 0.014, 0.17],
				position: [0, 0, Num.multiply(side, 0.085)],
				color: palette.soil,
				ink: palette.ink,
			}),
		])
		hinge.visible = false
		return hinge
	}
	const wings = Arr.map(flock, () => [wing(-1), wing(1)] as const)
	const groups = Arr.map(flock, (duck, i) =>
		group({}, [group({}, [sketchDrawing(draw, palette.ink), wings[i]]), target(duck)]),
	)
	/** Poses the body for a flight `u` of the way out (0 on the water, 1 gone), forward along +x,
	 * its wings beating on real time `t`. */
	const fly = (
		body: THREE.Object3D,
		pair: readonly [THREE.Object3D, THREE.Object3D],
		u: number,
		sign: number,
		t: number,
	) => {
		const lift = Num.multiply(u, u)
		const beat = Math.sin(Num.multiply(Num.multiply(Num.multiply(t, Math.PI), 2), 5))
		body.position.set(
			Num.multiply(Num.multiply(sign, lift), 9),
			Num.sum(Num.multiply(Math.pow(u, 1.4), 5.5), Num.multiply(beat, 0.015)),
			0,
		)
		body.rotation.set(
			0,
			0,
			Num.multiply(Num.multiply(sign, Num.ReducerMin.combine(1, Num.multiply(u, 5))), 0.35),
		)
		body.scale.setScalar(
			Num.ReducerMax.combine(
				0.001,
				Num.subtract(1, Num.ReducerMax.combine(0, Num.divideUnsafe(Num.subtract(u, 0.7), 0.3))),
			),
		)
		// A positive turn about x lifts the -z wing, a negative one the +z wing.
		const [left, right] = pair
		const stroke = Num.sum(0.15, Num.multiply(beat, 0.85))
		left.visible = true
		right.visible = true
		left.rotation.x = stroke
		right.rotation.x = -stroke
	}
	scope.frames.push(() => {
		const t = now()
		Arr.forEach(flock, (duck, i) => {
			const node = groups[i]
			const body = node?.children[0]
			const pair = wings[i]
			if (node === undefined || body === undefined || pair === undefined) return
			const s = Num.remainder(
				Num.sum(Num.multiply(duck.phase, water.length), Num.multiply(elapsed.value, duck.speed)),
				water.length,
			)
			const point = water.at(s)
			// The tangent is the outward normal turned a quarter: (-nz, nx).
			node.position.set(
				Num.subtract(point.x, Num.multiply(Num.multiply(point.nx, duck.lane), point.w)),
				floor,
				Num.subtract(point.z, Num.multiply(Num.multiply(point.nz, duck.lane), point.w)),
			)
			node.rotation.y = Math.atan2(-point.nx, -point.nz)
			// Hops and flights run on real time, so a paused map still answers the click.
			const gone = duck.tookOffAt === null ? null : Num.subtract(t, duck.tookOffAt)
			// Out on +x, away a while, then back in from behind along the mirrored path.
			const back = gone === null ? 0 : Num.subtract(Num.subtract(gone, FLIGHT), AWAY)
			if (gone !== null && back < FLIGHT) {
				if (gone < FLIGHT) fly(body, pair, Num.divideUnsafe(gone, FLIGHT), 1, t)
				else if (back < 0) fly(body, pair, 1, 1, t)
				else fly(body, pair, Num.subtract(1, Num.divideUnsafe(back, FLIGHT)), -1, t)
				return
			}
			if (gone !== null) {
				duck.tookOffAt = null
				body.scale.setScalar(1)
				body.rotation.set(0, 0, 0)
				body.position.set(0, 0, 0)
				Arr.forEach(pair, (hinge) => {
					hinge.visible = false
				})
			}
			const left = Num.ReducerMax.combine(0, Num.subtract(duck.landsAt, t))
			const u = Num.subtract(1, Num.divideUnsafe(left, HOP))
			body.position.y = left > 0 ? Num.multiply(Math.sin(Num.multiply(Math.PI, u)), 0.12) : 0
			body.rotation.z =
				left > 0 ? Num.multiply(Math.sin(Num.multiply(Num.multiply(Math.PI, 2), u)), 0.25) : 0
		})
	})
	return groups
}

/** Chance that a pass brings the blimp: most visits to the map never see it. */
const BLIMP_CHANCE = 0.3

/** Now and then a Maple blimp drifts across the sky over the far edge of the map. Each pass
 * rolls its own chance; between passes the sky stays empty for a while. */
export function blimp(
	scope: Scope,
	{ bounds, palette, running }: { bounds: Bounds; palette: InkPalette; running: Running },
): THREE.Group {
	const elapsed = clock(scope, running)
	const draw = (sketch: Sketch) => {
		const stock = prototypes()
		drawBlimp(sketch, stock, palette)
		stock.dispose()
	}
	const craft = group({ scale: 2.2 }, [sketchDrawing(draw, palette.ink)])
	craft.visible = false
	const { minX, maxX, minZ } = bounds
	const span = Num.sum(Num.subtract(maxX, minX), 24)
	const crossing = Num.divideUnsafe(span, 0.4)
	const cycle = Num.sum(crossing, 45)
	// A fresh roll per mount, so a reload can bring it.
	const seed = Num.multiply(liveRandom.nextDoubleUnsafe(), 1000)
	scope.frames.push(() => {
		const pass = Math.floor(Num.divideUnsafe(elapsed.value, cycle))
		const u = Num.divideUnsafe(Num.subtract(elapsed.value, Num.multiply(pass, cycle)), crossing)
		craft.visible = u < 1 && hash(pass, seed) < BLIMP_CHANCE
		if (!craft.visible) return
		craft.position.set(
			Num.sum(Num.subtract(minX, 12), Num.multiply(u, span)),
			Num.sum(3.4, Num.multiply(Math.sin(Num.multiply(elapsed.value, 0.5)), 0.12)),
			Num.subtract(minZ, 2.5),
		)
		craft.rotation.set(0, 0, Num.multiply(Math.sin(Num.multiply(elapsed.value, 0.35)), 0.04))
	})
	return craft
}

/** Birds glide slow arcs high behind the map, where they can never cover a machine:
 * one along the far side, a pair down the left. One draw for every bird. */
export function birds(
	scope: Scope,
	{ bounds, palette, running }: { bounds: Bounds; palette: InkPalette; running: Running },
): THREE.InstancedMesh {
	const elapsed = clock(scope, running)
	const pose = new THREE.Object3D()
	const { mesh: geometry, outline } = sketchOf((sketch, stock) => drawBird(sketch, stock, palette.ink))
	outline.dispose()
	const { minX, maxX, minZ, maxZ } = bounds
	const route = (lane: number, u: number): Vec3 =>
		lane === 0
			? [
					Num.sum(Num.subtract(minX, 6), Num.multiply(u, Num.sum(Num.subtract(maxX, minX), 12))),
					4.4,
					Num.subtract(
						Num.subtract(minZ, 4),
						Num.multiply(Math.sin(Num.multiply(u, Math.PI)), 1.6),
					),
				]
			: [
					Num.subtract(
						Num.subtract(minX, 4),
						Num.multiply(Math.sin(Num.multiply(u, Math.PI)), 1.6),
					),
					4.1,
					Num.subtract(Num.sum(maxZ, 6), Num.multiply(u, Num.sum(Num.subtract(maxZ, minZ), 12))),
				]
	const flight = [
		{ lane: 0, phase: 0.1, side: 0, back: 0 },
		{ lane: 1, phase: 0.55, side: 0, back: 0 },
		{ lane: 1, phase: 0.55, side: 0.32, back: 0.28 },
	]
	const instanced = new THREE.InstancedMesh(
		geometry,
		new THREE.MeshBasicMaterial({ vertexColors: true }),
		flight.length,
	)
	instanced.frustumCulled = false
	scope.frames.push(() => {
		Arr.forEach(flight, (bird, i) => {
			const span =
				bird.lane === 0
					? Num.sum(Num.subtract(maxX, minX), 12)
					: Num.sum(Num.subtract(maxZ, minZ), 12)
			const u = fractionalPart(
				Num.sum(bird.phase, Num.divideUnsafe(Num.multiply(elapsed.value, 0.3), span)),
			)
			const [x, y, z] = route(bird.lane, u)
			const [ax, , az] = route(bird.lane, Num.sum(u, 0.01))
			const yaw = Math.atan2(-Num.subtract(az, z), Num.subtract(ax, x))
			// Wingmates hold station behind and beside the leader, in the leader's frame.
			const [c, s] = [Math.cos(yaw), Math.sin(yaw)]
			const [lx, lz] = [-bird.back, bird.side]
			pose.position.set(
				Num.sum(Num.sum(x, Num.multiply(lx, c)), Num.multiply(lz, s)),
				y,
				Num.sum(Num.subtract(z, Num.multiply(lx, s)), Num.multiply(lz, c)),
			)
			pose.rotation.set(0, yaw, 0)
			pose.updateMatrix()
			instanced.setMatrixAt(i, pose.matrix)
		})
		instanced.instanceMatrix.needsUpdate = true
	})
	return instanced
}

/** Woodsmoke from the campfire: puffs rise, swell and thin out, drifting away from the map. */
export function campfire(
	scope: Scope,
	{ at, palette, night, running }: { at: Vec3; palette: InkPalette; night: boolean; running: Running },
): THREE.Group {
	const elapsed = clock(scope, running)
	const puff = new THREE.IcosahedronGeometry(0.11, 0)
	// A steady warm pool of firelight on the ground; it never flickers.
	const glow = night ? lampPool({ position: [0, 0.012, 0], radius: 1.05, color: palette.glow }) : null
	const puffs = Arr.map([0, 1, 2], () =>
		group({}, [inkSolid({ geometry: puff, color: palette.cloud, ink: palette.ink })]),
	)
	scope.frames.push(() => {
		Arr.forEach(puffs, (node, i) => {
			const t = fractionalPart(Num.sum(Num.multiply(elapsed.value, 0.26), Num.divideUnsafe(i, 3)))
			node.position.set(
				Num.multiply(-t, 0.3),
				Num.sum(0.65, Num.multiply(t, 1.1)),
				Num.multiply(-t, 0.2),
			)
			node.scale.setScalar(
				Num.ReducerMax.combine(
					0.001,
					Num.multiply(Math.sin(Num.multiply(Math.PI, t)), Num.sum(0.7, Num.multiply(t, 0.6))),
				),
			)
		})
	})
	const [x, y, z] = at
	return group({ position: [x, y, z] }, [glow, puffs])
}

/** The deer's head turns slowly from side to side while it grazes by the water. */
export function deerHead(
	scope: Scope,
	{ at, palette, running }: { at: Vec3; palette: InkPalette; running: Running },
): THREE.Group {
	const elapsed = clock(scope, running)
	const draw = (sketch: Sketch) => {
		const stock = prototypes()
		drawDeerHead(sketch, stock, palette)
		stock.dispose()
	}
	const neck = group({ position: DEER_NECK }, [sketchDrawing(draw, palette.ink)])
	scope.frames.push(() => {
		neck.rotation.y = Num.multiply(Math.sin(Num.multiply(elapsed.value, 0.3)), 0.5)
	})
	return group({ position: at, rotation: [0, DEER_YAW, 0] }, [neck])
}
