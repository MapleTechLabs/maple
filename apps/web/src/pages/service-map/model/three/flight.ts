import { Array as Arr, Order } from "effect"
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
export const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max))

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
	plane: { x: width * 0.17, y: height * 0.68 },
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
	const pool = Arr.take(farthest, Math.max(1, Math.ceil(stops.length / 3)))
	const stop = pool[Math.floor(roll * pool.length)] ?? farthest[0]
	if (!stop) return
	flight.stop = stop
	const count = 2 + Math.floor(flight.delivered / 2)
	const dx = stop.x - from.x,
		dy = stop.y - from.y
	const span = Math.hypot(dx, dy)
	const radius = Math.min(width, height) * 0.27
	// A perpendicular bow keeps successive hoops separated along the route.
	// When the destination is very close, take a loop around the central field.
	const direction =
		(height / 2 - (stop.y + from.y) / 2) * dx - (width / 2 - (stop.x + from.x) / 2) * dy > 0 ? 1 : -1
	const origin = Math.atan2(from.y - height / 2, from.x - width / 2)
	flight.route = Array.from({ length: count }, (_, i) => {
		const t = (i + 1) / (count + 1)
		const arc = Math.sin(t * Math.PI) * radius * direction
		const angle = origin + t * Math.PI * 2
		const loop = span < radius
		const x = loop ? width * (0.5 + 0.33 * Math.cos(angle)) : from.x + t * dx - (arc * dy) / span
		const y = loop ? height * (0.52 + 0.3 * Math.sin(angle)) : from.y + t * dy + (arc * dx) / span
		return {
			x: clamp(x, 30, width - 30),
			y: clamp(y, 94, height - 78),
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
	const speed = clamp(Math.hypot(width, height) * 0.32, 185, 470)
	const radius = clamp(Math.min(width, height) * 0.041, 18, 29)
	const target = f.route[f.gate]
	f.time = Math.max(0, f.time - delta)
	if (f.time === 0) return "lost"
	f.split += delta
	if (f.split >= 1.6) f.streak = 0
	for (let left = Math.min(0.25, delta); left > 0; left -= 1 / 90) {
		const dt = Math.min(left, 1 / 90)
		const dx = steer.target ? ((steer.target.x - f.plane.x) / speed) * 9 : steer.axis.x
		const dy = steer.target ? ((steer.target.y - f.plane.y) / speed) * 9 : steer.axis.y
		const gain = speed / Math.max(1, Math.hypot(dx, dy))
		const drag = 1 - Math.exp(-dt * 17)
		f.velocity.x += (dx * gain - f.velocity.x) * drag
		f.velocity.y += (dy * gain - f.velocity.y) * drag
		f.plane.x = clamp(f.plane.x + f.velocity.x * dt, 18, width - 18)
		f.plane.y = clamp(f.plane.y + f.velocity.y * dt, 18, height - 18)
		f.bank *= Math.exp(-dt * 6)
		if (Math.hypot(f.velocity.x, f.velocity.y) > 5) {
			const turn = Math.atan2(f.velocity.y, f.velocity.x) - f.heading
			const yaw = Math.atan2(Math.sin(turn), Math.cos(turn)) * drag
			f.heading += yaw
			f.bank = clamp(f.bank + yaw * 0.57, -0.6, 0.6)
		}
		if (target && distance(f.plane, target) <= radius) {
			f.streak = Math.min(f.streak + 1, 5)
			f.split = 0
			f.gate++
			f.score += 50 * f.streak
			if (f.gate < f.route.length) return "ring"
			f.score += 250
			f.delivered++
			if (f.delivered === DELIVERIES) {
				f.score += Math.ceil(f.time) * 10
				return "won"
			}
			return "delivery"
		}
	}
	return null
}
