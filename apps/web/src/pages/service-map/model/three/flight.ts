import { Number as Num, Array as Arr, Order } from "effect"
import type { Size } from "./camera"

// Flight space is in CSS pixels. A waypoint is the projection of a real machine,
// so a delivery lands on its roof in both Atlas and Cascade.
export interface Point {
	x: number
	y: number
}
export interface Stop extends Point {
	id: string
	label: string
}
export const DELIVERIES = 5
export const FLIGHT_SECONDS = 30
export const distance = (a: Point, b: Point) => Math.hypot(Num.subtract(a.x, b.x), Num.subtract(a.y, b.y))
const clamp = (n: number, min: number, max: number) =>
	Num.ReducerMax.combine(min, Num.ReducerMin.combine(n, max))

export interface Flight {
	plane: Point
	velocity: Point
	heading: number
	bank: number
	time: number
	score: number
	delivered: number
	streak: number
	split: number
	gate: number
	route: Point[]
	stop: Stop
}

export const takeOff = ({ width, height }: Size): Flight => ({
	plane: { x: Num.multiply(width, 0.17), y: Num.multiply(height, 0.68) },
	velocity: { x: 0, y: 0 },
	heading: -0.5,
	bank: 0,
	time: FLIGHT_SECONDS,
	score: 0,
	delivered: 0,
	streak: 0,
	split: 0,
	gate: 0,
	route: [],
	stop: { id: "", label: "", x: 0, y: 0 },
})

/** Pick from the far side of the island, then bow the route into open air.
 * More hoops on later runs. Even a single-service map gets an outbound leg. */
export function dispatch(flight: Flight, stops: readonly Stop[], size: Size, roll: number) {
	const { width, height } = size
	const from = flight.plane
	const farthest = Arr.sort(
		stops,
		Order.mapInput(Order.Number, (s: Stop) => -distance(from, s)),
	)
	const pool = Arr.take(farthest, Num.ReducerMax.combine(1, Math.ceil(Num.divideUnsafe(stops.length, 3))))
	const stop = pool[Math.floor(Num.multiply(roll, pool.length))] ?? farthest[0]
	if (!stop) return
	flight.stop = stop
	const count = Num.sum(2, Math.floor(Num.divideUnsafe(flight.delivered, 2)))
	const dx = Num.subtract(stop.x, from.x),
		dy = Num.subtract(stop.y, from.y)
	const span = Math.hypot(dx, dy)
	const radius = Num.multiply(Num.ReducerMin.combine(width, height), 0.27)
	// A perpendicular bow keeps successive hoops separated along the route.
	// When the destination is very close, take a loop around the central field.
	const direction =
		Num.subtract(
			Num.multiply(
				Num.subtract(Num.divideUnsafe(height, 2), Num.divideUnsafe(Num.sum(stop.y, from.y), 2)),
				dx,
			),
			Num.multiply(
				Num.subtract(Num.divideUnsafe(width, 2), Num.divideUnsafe(Num.sum(stop.x, from.x), 2)),
				dy,
			),
		) > 0
			? 1
			: -1
	const origin = Math.atan2(
		Num.subtract(from.y, Num.divideUnsafe(height, 2)),
		Num.subtract(from.x, Num.divideUnsafe(width, 2)),
	)
	flight.route = Array.from({ length: count }, (_, i) => {
		const t = Num.divideUnsafe(Num.increment(i), Num.increment(count))
		const arc = Num.multiply(Num.multiply(Math.sin(Num.multiply(t, Math.PI)), radius), direction)
		const angle = Num.sum(origin, Num.multiply(Num.multiply(t, Math.PI), 2))
		const loop = span < radius
		const x = loop
			? Num.multiply(width, Num.sum(0.5, Num.multiply(0.33, Math.cos(angle))))
			: Num.subtract(
					Num.sum(from.x, Num.multiply(t, dx)),
					Num.divideUnsafe(Num.multiply(arc, dy), span),
				)
		const y = loop
			? Num.multiply(height, Num.sum(0.52, Num.multiply(0.3, Math.sin(angle))))
			: Num.sum(Num.sum(from.y, Num.multiply(t, dy)), Num.divideUnsafe(Num.multiply(arc, dx), span))
		return {
			x: clamp(x, 30, Num.subtract(width, 30)),
			y: clamp(y, 94, Num.subtract(height, 78)),
		}
	})
	flight.route.push(stop)
	flight.gate = 0
}

export interface Steering {
	axis: Point
	target: Point | null
}

export type Hit = "ring" | "delivery" | "won" | "lost"

/** Short fixed substeps keep low frame rates from tunnelling through rings.
 * Time uses the active wall clock, including dropped frames. */
export function advance(f: Flight, steer: Steering, size: Size, delta: number): Hit | null {
	const { width, height } = size
	const speed = clamp(Num.multiply(Math.hypot(width, height), 0.32), 185, 470)
	const radius = clamp(Num.multiply(Num.ReducerMin.combine(width, height), 0.041), 18, 29)
	const target = f.route[f.gate]
	f.time = Num.ReducerMax.combine(0, Num.subtract(f.time, delta))
	if (f.time === 0) return "lost"
	f.split = Num.sum(f.split, delta)
	if (f.split >= 1.6) f.streak = 0
	for (
		let left = Num.ReducerMin.combine(0.25, delta);
		left > 0;
		left = Num.subtract(left, Num.divideUnsafe(1, 90))
	) {
		const dt = Num.ReducerMin.combine(left, Num.divideUnsafe(1, 90))
		const dx = steer.target
			? Num.multiply(Num.divideUnsafe(Num.subtract(steer.target.x, f.plane.x), speed), 9)
			: steer.axis.x
		const dy = steer.target
			? Num.multiply(Num.divideUnsafe(Num.subtract(steer.target.y, f.plane.y), speed), 9)
			: steer.axis.y
		const gain = Num.divideUnsafe(speed, Num.ReducerMax.combine(1, Math.hypot(dx, dy)))
		const drag = Num.subtract(1, Math.exp(Num.multiply(-dt, 17)))
		f.velocity.x = Num.sum(
			f.velocity.x,
			Num.multiply(Num.subtract(Num.multiply(dx, gain), f.velocity.x), drag),
		)
		f.velocity.y = Num.sum(
			f.velocity.y,
			Num.multiply(Num.subtract(Num.multiply(dy, gain), f.velocity.y), drag),
		)
		f.plane.x = clamp(Num.sum(f.plane.x, Num.multiply(f.velocity.x, dt)), 18, Num.subtract(width, 18))
		f.plane.y = clamp(Num.sum(f.plane.y, Num.multiply(f.velocity.y, dt)), 18, Num.subtract(height, 18))
		f.bank = Num.multiply(f.bank, Math.exp(Num.multiply(-dt, 6)))
		if (Math.hypot(f.velocity.x, f.velocity.y) > 5) {
			const turn = Num.subtract(Math.atan2(f.velocity.y, f.velocity.x), f.heading)
			const yaw = Num.multiply(Math.atan2(Math.sin(turn), Math.cos(turn)), drag)
			f.heading = Num.sum(f.heading, yaw)
			f.bank = clamp(Num.sum(f.bank, Num.multiply(yaw, 0.57)), -0.6, 0.6)
		}
		if (target && distance(f.plane, target) <= radius) {
			f.streak = Num.ReducerMin.combine(Num.increment(f.streak), 5)
			f.split = 0
			f.gate = Num.increment(f.gate)
			f.score = Num.sum(f.score, Num.multiply(50, f.streak))
			if (f.gate < f.route.length) return "ring"
			f.score = Num.sum(f.score, 250)
			f.delivered = Num.increment(f.delivered)
			if (f.delivered === DELIVERIES) {
				f.score = Num.sum(f.score, Num.multiply(Math.ceil(f.time), 10))
				return "won"
			}
			return "delivery"
		}
	}
	return null
}
