import { Number as Num, Array as Arr, Option } from "effect"
import { hash } from "./maple-scenery-sketch"
import type { District } from "./spatial-layout"

// Where a falling leaf is at time `t`, as a pure function, so motion never accumulates drift and
// a paused map holds every leaf exactly. Each leaf runs a cycle: it grows in at a crown, flutters
// down on the shared breeze, settles flat on the ground, rests, shrinks away and waits.

/** A deciduous crown leaves can break off: its centre, height and spread. */
export interface LeafSource {
	readonly x: number
	readonly z: number
	readonly top: number
	readonly radius: number
}

export interface LeafPose {
	readonly x: number
	readonly y: number
	readonly z: number
	/** Euler angles in radians (XYZ). */
	readonly rx: number
	readonly ry: number
	readonly rz: number
	/** 0 while hidden, 1 while fully grown. */
	readonly scale: number
}

/** Seconds a leaf takes to bud on the crown and to shrink away after resting. */
const GROW = 0.6

const SHRINK = 0.9

/** The breeze: a steady drift with slow gusts, the same for every leaf. */
const WIND_DIRECTION = { x: 0.92, z: -0.39 }

/** Breeze speed (units per second) at time `t`: gentle, with gusts every half minute or so. */
export const windAt = (t: number) => {
	const gust = Num.ReducerMax.combine(
		0,
		Num.multiply(Math.sin(Num.multiply(t, 0.21)), Math.sin(Num.sum(Num.multiply(t, 0.083), 1.3))),
	)
	return Num.sum(
		Num.sum(0.12, Num.multiply(0.05, Math.sin(Num.multiply(t, 0.37)))),
		Num.multiply(0.28, gust),
	)
}

/** Where a leaf comes to rest: on a zone's grass, else the meadow floor. */
export const groundAt = (districts: ReadonlyArray<District>, floor: number, x: number, z: number) => {
	const zone = Arr.findFirst(
		districts,
		(d) =>
			Math.abs(Num.subtract(x, d.position[0])) <= Num.divideUnsafe(d.width, 2) &&
			Math.abs(Num.subtract(z, d.position[2])) <= Num.divideUnsafe(d.depth, 2),
	)
	return Option.match(zone, {
		onNone: () => Num.sum(floor, 0.012),
		onSome: (d) => Num.sum(d.position[1], 0.168),
	})
}

/** When a fall meets the ground right under the leaf. Cached per leaf for its current round only:
 * every frame of a fall asks, the answer never changes, and old rounds are never asked again. */
interface Landing {
	readonly round: number
	readonly fall: number
	readonly ground: number
}

const landings = new WeakMap<LeafWorld, Map<number, Landing>>()

/** Scan step, seconds: at the slowest sink this is under a hundredth of a unit of height. */
const SCAN = 0.02

/** Walks the fall forward until its height reaches the ground beneath it (a zone's grass is higher
 * than the meadow), so a leaf drifting over a zone's edge lands on the surface it is really over. */
const landingOf = (
	world: LeafWorld,
	index: number,
	round: number,
	top: number,
	sink: number,
	at: (u: number) => { readonly x: number; readonly z: number },
): Landing => {
	const cache = landings.get(world) ?? new Map<number, Landing>()
	landings.set(world, cache)
	const known = cache.get(index)
	if (known !== undefined && known.round === round) return known
	const groundUnder = (u: number) => {
		const p = at(u)
		return groundAt(world.districts, world.floor, p.x, p.z)
	}
	const limit = Num.increment(
		Math.ceil(Num.divideUnsafe(Num.divideUnsafe(Num.subtract(top, world.floor), sink), SCAN)),
	)
	const step = Option.getOrElse(
		Arr.findFirst(
			Arr.makeBy(limit, (n) => Num.multiply(n, SCAN)),
			(u) => Num.subtract(top, Num.multiply(sink, u)) <= groundUnder(u),
		),
		() => Num.multiply(limit, SCAN),
	)
	// Within the step the ground is level: land exactly where the descent meets it.
	const ground = groundUnder(step)
	const exact = Num.ReducerMax.combine(0, Num.divideUnsafe(Num.subtract(top, ground), sink))
	const landing = {
		round,
		fall: Num.ReducerMax.combine(0.5, groundUnder(exact) === ground ? exact : step),
		ground,
	}
	cache.set(index, landing)
	return landing
}

export interface LeafWorld {
	readonly sources: ReadonlyArray<LeafSource>
	readonly districts: ReadonlyArray<District>
	readonly floor: number
}

/** Leaf `index`'s pose at `t`. The tree, start point, rhythm and rest are drawn per cycle, so a
 * leaf falls from a different crown each time round. */
export const leafPose = (world: LeafWorld, index: number, t: number): LeafPose => {
	const hidden: LeafPose = { x: 0, y: -100, z: 0, rx: 0, ry: 0, rz: 0, scale: 0 }
	if (world.sources.length === 0) return hidden
	// A fixed cycle per leaf, long enough for the tallest fall plus rest and a pause.
	const cycle = Num.sum(22, Num.multiply(hash(index, 9.1), 10))
	const clock = Num.sum(t, Num.multiply(hash(index, 4.4), cycle))
	const round = Math.floor(Num.divideUnsafe(clock, cycle))
	const age = Num.subtract(clock, Num.multiply(round, cycle))
	const pick = (salt: number) => hash(Num.sum(Num.multiply(index, 7.3), Num.multiply(round, 1.7)), salt)

	const source = world.sources[Math.floor(Num.multiply(pick(1), world.sources.length))] ?? world.sources[0]
	if (source === undefined) return hidden
	const angle = Num.multiply(Num.multiply(pick(2), Math.PI), 2)
	const reach = Num.multiply(Math.sqrt(pick(3)), source.radius)
	const start = {
		x: Num.sum(source.x, Num.multiply(Math.cos(angle), reach)),
		y: Num.multiply(source.top, Num.sum(0.7, Num.multiply(pick(4), 0.25))),
		z: Num.sum(source.z, Num.multiply(Math.sin(angle), reach)),
	}
	// Flutter: a pendulum across the breeze, its own period, size and starting side.
	const period = Num.sum(1.6, Num.multiply(pick(5), 1.4))
	const omega = Num.divideUnsafe(Num.multiply(Math.PI, 2), period)
	const swing = Num.sum(0.16, Num.multiply(pick(6), 0.2))
	const phase = Num.multiply(Num.multiply(pick(7), Math.PI), 2)
	const sink = Num.sum(0.22, Num.multiply(pick(8), 0.12))
	const tumbler = pick(9) < 0.2
	// Bigger than the litter: a falling leaf is seen against the meadow from far above.
	const size = Num.sum(1.3, Num.multiply(pick(10), 0.6))
	// The breeze when it let go carries it the whole way down.
	const wind = windAt(Num.subtract(t, age))
	const across = { x: -WIND_DIRECTION.z, z: WIND_DIRECTION.x }

	const at = (u: number, calm = 1) => {
		const sway = Num.multiply(Math.sin(Num.sum(Num.multiply(omega, u), phase)), swing)
		const drift = Num.multiply(wind, u)
		return {
			x: Num.sum(Num.sum(start.x, Num.multiply(WIND_DIRECTION.x, drift)), Num.multiply(across.x, sway)),
			z: Num.sum(Num.sum(start.z, Num.multiply(WIND_DIRECTION.z, drift)), Num.multiply(across.z, sway)),
			// It sinks fastest through the middle of a swing and floats at the ends.
			y: Num.sum(
				Num.subtract(start.y, Num.multiply(sink, u)),
				Num.multiply(
					Num.multiply(0.05, calm),
					Math.cos(Num.multiply(2, Num.sum(Num.multiply(omega, u), phase))),
				),
			),
		}
	}
	const { fall, ground } = landingOf(world, index, round, start.y, sink, at)
	const rest = Num.sum(4, Num.multiply(pick(11), 5))
	const yaw = Num.multiply(Num.multiply(pick(12), Math.PI), 2)

	// Euler XYZ on a leaf drawn in its XY plane: rz spins it in its own plane (its heading once
	// flat), ry rocks it into the swing, and rx lays it down (-PI/2 is flat).
	const spin = (u: number) => Num.sum(yaw, Num.multiply(u, 0.25))
	// A tumbler turns end over end, then eases into the whole turn nearest its landing.
	const TUMBLE_RATE = 3.1
	const landingTurn = Num.multiply(
		Num.multiply(
			Num.round(Num.divideUnsafe(Num.multiply(fall, TUMBLE_RATE), Num.multiply(Math.PI, 2)), 0),
			Math.PI,
		),
		2,
	)
	const tumble = (u: number, calm: number) =>
		Num.sum(landingTurn, Num.multiply(Num.subtract(Num.multiply(u, TUMBLE_RATE), landingTurn), calm))
	if (age < fall) {
		// Bob, rocking and pitch ease out over the last half second: it touches down flat, on the ground.
		const calm = Num.ReducerMin.combine(1, Num.divideUnsafe(Num.subtract(fall, age), 0.5))
		const p = at(age, calm)
		const rock = Num.multiply(
			Num.multiply(Math.cos(Num.sum(Num.multiply(omega, age), phase)), 0.75),
			calm,
		)
		const grown = Num.ReducerMin.combine(1, Num.divideUnsafe(age, GROW))
		return tumbler
			? {
					...p,
					rx: Num.sum(Num.divideUnsafe(-Math.PI, 2), tumble(age, calm)),
					ry: Num.multiply(rock, 0.5),
					rz: spin(age),
					scale: Num.multiply(size, grown),
				}
			: {
					...p,
					rx: Num.sum(Num.divideUnsafe(-Math.PI, 2), Num.multiply(0.35, calm)),
					ry: rock,
					rz: spin(age),
					scale: Num.multiply(size, grown),
				}
	}
	const settled = at(fall, 0)
	const lying = {
		x: settled.x,
		y: ground,
		z: settled.z,
		rx: Num.divideUnsafe(-Math.PI, 2),
		ry: 0,
		rz: spin(fall),
	}
	if (age < Num.sum(fall, rest)) return { ...lying, scale: size }
	const fading = Num.divideUnsafe(Num.subtract(Num.subtract(age, fall), rest), SHRINK)
	return fading < 1 ? { ...lying, scale: Num.multiply(size, Num.subtract(1, fading)) } : hidden
}
