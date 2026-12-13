import { hypot } from "@maple/math"
import { mapPalette } from "./appearance"
import * as THREE from "three"
import { Number as Num, Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { type Child, disposeTree, group, makeScope, type Scope, type Vec3 } from "./kit"
import { butterflies, fallingLeaves } from "./life"
import { breeze } from "./props-kit"

const world = {
	sources: [{ x: 0, z: 0, top: 1.2, radius: 0.35 }],
	districts: [],
	floor: -0.14,
}

/** Builds one moving thing and returns a way to run frames and read every instance's matrix. */
const staged = (build: (scope: Scope) => Child) => {
	const scope = makeScope()
	const meshes = Arr.filter([build(scope)].flat(), (child) => child instanceof THREE.InstancedMesh)
	const step = (seconds: number) =>
		Arr.forEach(
			Arr.makeBy(Num.round(seconds / 0.05, 0), () => 0.05),
			(delta) => Arr.forEach(scope.frames, (frame) => frame(delta)),
		)
	const matrices = () => Arr.flatMap(meshes, (mesh) => Array.from(mesh.instanceMatrix.array))
	return { step, matrices }
}

describe("falling leaves in the scene", () => {
	it("hold exactly still while traffic is paused, and move again once it plays", () => {
		const state = { playing: true }
		const scene = staged((scope) =>
			fallingLeaves(scope, { world, palette: mapPalette(false), running: () => state.playing }),
		)
		scene.step(3)
		state.playing = false
		const paused = scene.matrices()
		scene.step(5)
		expect(scene.matrices()).toEqual(paused)
		state.playing = true
		scene.step(1)
		expect(scene.matrices()).not.toEqual(paused)
	})
})

describe("butterflies in the scene", () => {
	// Two glades far enough apart that a butterfly at the wrong one is out of range.
	const glades: ReadonlyArray<Vec3> = [
		[0, 0, 0],
		[6, 0, -3],
	]
	const flock = (running: () => boolean) =>
		staged((scope) =>
			butterflies(scope, { anchors: glades, floor: -0.14, palette: mapPalette(false), running }),
		)

	it("hold exactly still while traffic is paused, and fly again once it plays", () => {
		const state = { playing: true }
		const scene = flock(() => state.playing)
		scene.step(3)
		state.playing = false
		const paused = scene.matrices()
		scene.step(5)
		expect(scene.matrices()).toEqual(paused)
		state.playing = true
		scene.step(1)
		expect(scene.matrices()).not.toEqual(paused)
	})

	it("stay within a short flight of the glade they belong to", () => {
		const scene = flock(() => true)
		// Instances come as two wings per butterfly, then one body each.
		const homes = [...Arr.flatMap(glades, (glade) => [glade, glade]), ...glades]
		// Sampled every second for a minute; each instance matrix carries its position in 12 to 14.
		const farthest = Arr.map(Arr.range(1, 60), () => {
			scene.step(1)
			return Num.ReducerMax.combineAll(
				Arr.zipWith(Arr.chunksOf(scene.matrices(), 16), homes, (m, [x, , z]) =>
					hypot((m[12] ?? 0) - x, (m[14] ?? 0) - z),
				),
			)
		})
		expect(Num.ReducerMax.combineAll(farthest)).toBeLessThan(1.4)
	})
})

describe("freeing a rebuilt scene", () => {
	it("releases the per-instance buffers of instanced life", () => {
		const scope = makeScope()
		const root = group({}, [
			fallingLeaves(scope, { world, palette: mapPalette(false), running: () => true }),
		])
		const released = { count: 0 }
		const instanced = Arr.filter(root.children, (child) => child instanceof THREE.InstancedMesh)
		Arr.forEach(instanced, (mesh) =>
			mesh.addEventListener("dispose", () => {
				released.count += 1
			}),
		)
		disposeTree(root)
		expect(instanced.length).toBeGreaterThan(0)
		expect(released.count).toBe(instanced.length)
	})
})

describe("the breeze", () => {
	/** Something swaying on `wind`, reporting the wind time of its current pose. */
	const sway = (wind: { seconds: number }, running: () => boolean) => {
		const scope = makeScope()
		const pose = { seconds: -1 }
		breeze(scope, { running, wind: () => wind.seconds }, (seconds) => {
			pose.seconds = seconds
		})
		return { pose, frame: () => Arr.forEach(scope.frames, (frame) => frame(0.016)) }
	}

	it("poses a thing on the wind as it is built, so a rebuilt machine keeps its swing", () => {
		expect(sway({ seconds: 7.5 }, () => true).pose.seconds).toBe(7.5)
		expect(sway({ seconds: 7.5 }, () => false).pose.seconds).toBe(7.5)
	})

	it("keeps one thing swaying while its dimmed neighbour holds still", () => {
		const wind = { seconds: 3 }
		const lively = sway(wind, () => true)
		const dimmed = sway(wind, () => false)
		wind.seconds = 4
		dimmed.frame()
		lively.frame()
		expect(lively.pose.seconds).toBe(4)
		expect(dimmed.pose.seconds).toBe(3)
	})
})
