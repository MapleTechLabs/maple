import { describe, expect, it } from "vitest"
import { findNextPosition } from "./placement"

describe("findNextPosition", () => {
	const left = [{ layout: { x: 0, y: 0, w: 6, h: 2 } }, { layout: { x: 0, y: 2, w: 6, h: 2 } }]

	it("counts a widget that starts above the bottom row but still occupies it", () => {
		const widgets = [...left, { layout: { x: 6, y: 0, w: 6, h: 4 } }]
		expect(findNextPosition(widgets, 3)).toEqual({ x: 0, y: 4 })
	})

	it("packs beside a tall widget when there is still room, or below a shorter one", () => {
		const right = { x: 6, y: 0, w: 3, h: 4 }
		expect(findNextPosition([...left, { layout: right }], 3)).toEqual({ x: 9, y: 2 })
		expect(findNextPosition([...left, { layout: { ...right, h: 2 } }], 3)).toEqual({ x: 6, y: 2 })
	})
})
