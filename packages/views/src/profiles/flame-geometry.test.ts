import { describe, expect, it } from "vitest"
import { Array as Arr, Option } from "effect"
import { flameNodeAt, layoutFlame, rulerStep, startFrame, viewForNewRoot, zoomAnchor } from "./flame-geometry"
import { type ProfileInput, profileTree } from "./profile-tree"

const stack = (frames: ReadonlyArray<string>, value: number) => ({
	frames,
	files: Arr.map(frames, () => "/app/server.js"),
	lines: Arr.map(frames, () => 1),
	value,
})

// main 100: handle 90 (parse 60, render 30), gc 10
const input: ProfileInput = {
	stacks: [
		stack(["main", "handle", "parse"], 60),
		stack(["main", "handle", "render"], 30),
		stack(["main", "gc"], 10),
	],
	totalValue: 100,
}
const layout = layoutFlame(profileTree(input))
const named = (name: string) =>
	Option.getOrUndefined(Arr.findFirst([...layout.byId.values()], (frame) => frame.node.name === name))
const extent = (name: string) => [named(name)?.x0, named(name)?.x1]

describe("layoutFlame", () => {
	it("gives each frame its share of the axis, after its heavier siblings", () => {
		expect(extent("handle")).toEqual([0, 0.9])
		expect(extent("parse")).toEqual([0, 0.6])
		expect(extent("render")[0]).toBeCloseTo(0.6)
		expect(extent("render")[1]).toBeCloseTo(0.9)
		expect(extent("gc")[0]).toBeCloseTo(0.9)
		expect(layout.rows).toBe(4)
	})
})

describe("flameNodeAt", () => {
	it("finds frames by row and horizontal position", () => {
		for (const [x, depth, name] of [
			[0.3, 3, "parse"],
			[0.7, 3, "render"],
			[0.7, 2, "handle"],
			[0.95, 2, "gc"],
			[0.5, 0, "all"],
		] as const) {
			expect.soft(flameNodeAt(layout, x, depth)?.node.name, String(x)).toBe(name)
		}
	})

	it("finds nothing below a frame that called nothing there", () => {
		expect(flameNodeAt(layout, 0.95, 3)).toBeUndefined()
		expect(flameNodeAt(layout, 1.2, 1)).toBeUndefined()
	})
})

describe("rulerStep", () => {
	it("chooses the tick interval from the span and target count", () => {
		for (const [span, target, step] of [
			[1000, 5, 200],
			[32_000, 8, 5000],
			[7, 5, 2],
			[0.9, 4, 0.5],
		] as const) {
			expect.soft(rulerStep(span, target), String(span)).toBeCloseTo(step)
		}
	})
})

describe("startFrame", () => {
	it("starts on the heaviest frame under the root", () => {
		expect(startFrame(layout).node.name).toBe("main")
		const flat = layoutFlame(
			profileTree({
				stacks: [stack(["idle"], 5), stack(["work"], 40), stack(["gc"], 15)],
				totalValue: 60,
			}),
		)
		expect(startFrame(flat).node.name).toBe("work")
	})
})

describe("zoomAnchor", () => {
	const viewport = { start: 0.2, end: 0.6 }

	it("is the axis position under the pointer, wherever a wide frame's centre is", () => {
		expect(zoomAnchor(viewport, 200, 800)).toBeCloseTo(0.3)
		expect(zoomAnchor(viewport, 0, 800)).toBeCloseTo(0.2)
	})
})

describe("viewForNewRoot", () => {
	const zoomed = { viewport: { start: 0.25, end: 0.5 }, scrollY: 90 }

	it("brings the scroll back inside a shallower tree", () => {
		expect(viewForNewRoot(zoomed, true, 36)).toEqual({ viewport: zoomed.viewport, scrollY: 36 })
		expect(viewForNewRoot(zoomed, true, 0).scrollY).toBe(0)
	})
})
