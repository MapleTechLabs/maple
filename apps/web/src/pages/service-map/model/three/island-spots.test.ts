import { describe, expect, it, vi } from "vitest"
import * as THREE from "three"
import { dolphins, fireworks, lighthouse, seaplane } from "./island-secrets"
import { spotsOf } from "./island-spots"
import { disposeScope, group, makeScope } from "./kit"
import { worldOf } from "./maple-scenery-plan"
import { mapPalette } from "./palette"

const world = worldOf([{ id: "village", label: "Village", position: [0, 0, 0], width: 12, depth: 12 }], [])

describe("island discoveries", () => {
	it("tracks the plane at different zoom levels and keeps a minimum touch target", () => {
		const scope = makeScope()
		const plane = seaplane(scope, world, () => false)
		const camera = new THREE.OrthographicCamera(-200, 200, 150, -150, 0.1, 1000)
		camera.position.set(plane.position.x, plane.position.y, 100)
		camera.updateMatrixWorld()
		const size = { width: 400, height: 300 }
		plane.project(camera, size)
		expect(plane.contains({ offsetX: 215, offsetY: 150 })).toBe(true)
		expect(plane.contains({ offsetX: 220, offsetY: 150 })).toBe(false)
		camera.zoom = 20
		camera.position.x += 2
		camera.updateProjectionMatrix()
		camera.updateMatrixWorld()
		plane.project(camera, size)
		expect(plane.contains({ offsetX: 160, offsetY: 150 })).toBe(true)
		expect(plane.contains({ offsetX: 200, offsetY: 150 })).toBe(false)
		disposeScope(scope, plane)
	})
	it("toggles the lantern and only sweeps while traffic runs", () => {
		const scope = makeScope()
		let running = false
		const beacon = lighthouse(scope, world, () => running, true)
		if (!beacon) throw new Error("Missing lighthouse")
		const sweep = beacon.children[0]?.children[0]
		const step = () => {
			for (const frame of scope.frames) frame(0.04)
		}
		expect(beacon.visible).toBe(false)
		beacon.trigger(false)
		expect(beacon.visible).toBe(true)
		const atRest = sweep?.rotation.y
		step()
		expect(sweep?.rotation.y).toBe(atRest)
		running = true
		step()
		expect(sweep?.rotation.y).not.toBe(atRest)
		beacon.trigger(false)
		expect(beacon.visible).toBe(false)
		disposeScope(scope, beacon)
	})
	it("shows a still for reduced motion and puts both surprises away after the last tap", () => {
		const now = vi.spyOn(performance, "now").mockReturnValue(0)
		const scope = makeScope()
		const root = group({}, [dolphins(scope, world, mapPalette(false)), fireworks(scope, [0, 0, 0])])
		const spots = spotsOf(root)
		expect(spots).toHaveLength(2)
		const positions = () => {
			const pose: number[] = []
			root.traverseVisible((node) => {
				pose.push(...node.position.toArray())
				if (node instanceof THREE.InstancedMesh) pose.push(...node.instanceMatrix.array)
			})
			return pose
		}
		const step = (ms: number) => {
			now.mockReturnValue(ms)
			for (const frame of scope.frames) frame(0.04)
		}
		const empty = positions()
		for (const spot of spots) spot.trigger(true)
		const still = positions()
		expect(still).not.toEqual(empty)
		step(3400)
		expect(positions()).toEqual(still)
		for (const spot of spots) spot.trigger(false)
		step(5100)
		expect(positions()).not.toEqual(still)
		expect(positions()).not.toEqual(empty)
		step(8500)
		expect(positions()).toEqual(empty)
		now.mockRestore()
		disposeScope(scope, root)
	})
})
