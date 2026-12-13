import { floor } from "@maple/math"
import { describe, expect, it } from "vitest"
import { advance, DELIVERIES, dispatch, distance, FLIGHT_SECONDS, takeOff, type Hit } from "./flight"
import { init, Message, update } from "../scene3d"

const desktop = { width: 1000, height: 720 }
const idle = { axis: { x: 0, y: 0 }, target: null }

describe("Maple Air", () => {
	it.each([desktop, { width: 340, height: 510 }])(
		"can finish five deliveries at $width × $height with only one destination",
		(size) => {
			const f = takeOff(size)
			const stop = { id: "checkout", x: size.width / 2, y: size.height / 2, label: "checkout" }
			let hit: Hit | null = null
			for (let leg = 0; leg < DELIVERIES; leg++) {
				dispatch(f, [stop], size, 0)
				expect(f.route).toHaveLength(3 + floor(leg / 2))
				expect(f.route.at(-1)).toEqual(stop)
				for (const point of f.route) {
					expect(distance(point, f.plane)).toBeGreaterThan(30)
					expect(point.x).toBeGreaterThan(0)
					expect(point.x).toBeLessThan(size.width)
					expect(point.y).toBeGreaterThan(0)
					expect(point.y).toBeLessThan(size.height)
					hit = null
					for (let i = 0; i < 180 && hit === null; i++)
						hit = advance(f, { ...idle, target: point }, size, 1 / 60)
					expect(hit).not.toBeNull()
				}
				expect(hit).toBe(leg < DELIVERIES - 1 ? "delivery" : "won")
			}
			expect(f.time).toBeGreaterThan(0)
			expect(f.streak).toBeLessThanOrEqual(5)
			expect(f.score).toBeGreaterThan(DELIVERIES * 250)
		},
	)
	it("only collects the current hoop and drops the multiplier after a slow split", () => {
		const f = takeOff(desktop)
		f.route = [{ x: 500, y: 300 }, { ...f.plane }, { x: 800, y: 200 }]
		expect(advance(f, idle, desktop, 0.1)).toBeNull()
		f.plane = { x: 500, y: 300 }
		expect(advance(f, idle, desktop, 0.1)).toBe("ring")
		f.plane = { x: 170, y: 489.6 }
		expect(advance(f, idle, desktop, 0.1)).toBe("ring")
		expect(f.score).toBe(150)
		expect(f.streak).toBe(2)
		expect(advance(f, idle, desktop, 2)).toBeNull()
		expect(f.streak).toBe(0)
		expect(advance(f, idle, desktop, FLIGHT_SECONDS)).toBe("lost")
		expect(f.time).toBe(0)
	})
	it("keeps diagonal keyboard travel at the same speed and inside the viewport", () => {
		const horizontal = takeOff(desktop),
			diagonal = takeOff(desktop)
		const start = { ...horizontal.plane }
		advance(horizontal, { axis: { x: 1, y: 0 }, target: null }, desktop, 0.2)
		advance(diagonal, { axis: { x: 1, y: 1 }, target: null }, desktop, 0.2)
		expect(distance(start, diagonal.plane)).toBeCloseTo(distance(start, horizontal.plane))
		for (let i = 0; i < 15; i++) advance(diagonal, { axis: { x: 1, y: 1 }, target: null }, desktop, 0.25)
		expect(diagonal.plane.x).toBeLessThan(desktop.width)
		expect(diagonal.plane.y).toBeLessThan(desktop.height)
	})
	it("keeps flight and shared layout editing mutually exclusive", () => {
		const model = { ...init(), worldState: "ready" as const }
		const open = Message.ChangedFlight({ phase: "ready" })
		const edit = Message.ClickedCustomize()
		const playing = update(model, open)
		expect(playing.outMessage).toBeUndefined()
		expect(update(playing.model, edit).model.isEditing).toBe(false)
		const editing = update(model, edit).model
		expect(editing.isEditing).toBe(true)
		expect(update(editing, open).model.flight).toBeNull()
		const exited = update(playing.model, Message.ChangedFlight({ phase: null })).model
		expect(exited.world).toBe(model.world)
		expect(update(exited, Message.ChangedFlight({ phase: "paused" })).model.flight).toBeNull()
	})
})
