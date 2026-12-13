import { floor } from "@maple/math"
import { describe, expect, it } from "vitest"
import { Array as Arr } from "effect"
import * as THREE from "three"
import { mapPalette, type MachineKind } from "./appearance"
import { meadowOf } from "./maple-scenery-field"
import { shoreline } from "./coast"
import { shoreField, sea, inlandSurface } from "./water"
import { makeScope, disposeScope } from "./kit"
import { factoryMachine } from "./machines"

const meadow = meadowOf([{ cx: 36, cz: -12, hw: 5, hd: 4 }])

describe("island water", () => {
	it("follows the irregular beach of an off-centre island and saturates offshore", () => {
		const { texture, extent } = shoreField(meadow)
		const { width, data } = texture.image
		const pixel = (n: number) => floor(width * (0.5 + n / (2 * extent)))
		const sample = (x: number, z: number) => data?.[pixel(x - meadow.cx) + pixel(z - meadow.cz) * width]
		for (let i = 0; i < meadow.count; i++) {
			const a = shoreline(meadow, i),
				b = shoreline(meadow, i + 1)
			expect(sample(...a)).toBeLessThan(4)
			expect(sample((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)).toBeLessThan(4)
		}
		expect(sample(meadow.cx + extent - 1, meadow.cz)).toBe(255)
		texture.dispose()
	})
	it("holds both water surfaces on one clock and frees their textures on rebuild", () => {
		const scope = makeScope()
		let playing = true
		const water = sea(scope, meadow, false, () => playing, new THREE.Group(), inlandSurface())
		const clocks = Arr.flatMap(water.children, (child) =>
			child instanceof THREE.Mesh && child.material instanceof THREE.ShaderMaterial
				? [child.material.uniforms.time]
				: [],
		)
		expect(clocks).toHaveLength(2)
		expect(clocks[0]).toBe(clocks[1])
		const step = () => Arr.forEach(scope.frames, (frame) => frame(0.04))
		step()
		playing = false
		step()
		expect(clocks[0]?.value).toBe(0.04)
		playing = true
		step()
		expect(clocks[1]?.value).toBe(0.08)
		let freed = 0
		scope.textures.forEach((texture) =>
			texture.addEventListener("dispose", () => {
				freed++
			}),
		)
		disposeScope(scope, water)
		expect(freed).toBe(2)
	})
})

const buildings: MachineKind[] = ["processor", "gateway", "loader", "tank", "shed"]
describe("service workshops", () => {
	it.each(buildings)(
		"holds the %s still when paused and picks up its pose across a rebuild",
		(building) => {
			let running = true,
				seconds = 0
			const construct = () => {
				const scope = makeScope()
				const root = factoryMachine(scope, {
					building,
					node: {
						id: "workshop",
						label: "Workshop",
						kind: "service",
						namespace: "",
						platform: "unknown",
						throughput: 100,
						errorRate: 0,
					},
					position: [0, 0, 0],
					palette: mapPalette(false),
					view: "atlas",
					dimmed: false,
					selected: false,
					running: () => running,
					wind: () => seconds,
				})
				const pose = () => {
					Arr.forEach(scope.frames, (frame) => frame(0.02))
					const values: number[] = []
					root.traverse((child) => {
						child.updateMatrix()
						values.push(...child.matrix.elements)
						if (child instanceof THREE.InstancedMesh) values.push(...child.instanceMatrix.array)
					})
					return values
				}
				return { pose, dispose: () => disposeScope(scope, root) }
			}
			const first = construct()
			const start = first.pose()
			running = false
			seconds = 3.25
			expect(first.pose()).toEqual(start)
			running = true
			const after = first.pose()
			expect(after).not.toEqual(start)
			const rebuilt = construct()
			expect(rebuilt.pose()).toEqual(after)
			first.dispose()
			rebuilt.dispose()
		},
	)
})
