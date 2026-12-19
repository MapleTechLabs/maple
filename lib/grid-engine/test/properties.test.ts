import * as Gen from "@maple/oracle/gen"
import { describe, expect, it } from "vitest"

import {
	clampPosition,
	clampSize,
	collides,
	compact,
	moveItem,
	normalizeLayout,
	resizeItem,
	type Layout,
} from "../src/index.ts"
import { CANONICAL_COLS, cleanLayoutArb, layoutArb, opArb, type Op } from "./arbitraries.ts"

// Invariants that hold for any board and any edit, independent of what
// react-grid-layout happened to do. These outlive the parity suite.

function overlaps(layout: Layout): boolean {
	return layout.some((a, index) => layout.slice(index + 1).some((b) => collides(a, b)))
}

function inBounds(layout: Layout, cols: number): boolean {
	return layout.every((item) => item.x >= 0 && item.y >= 0 && item.x + item.w <= cols)
}

/** Nothing could float up: every item rests on row 0 or on another item. */
function settled(layout: Layout): boolean {
	return layout.every(
		(item) =>
			item.y === 0 ||
			layout.some(
				(other) =>
					other.i !== item.i &&
					other.y + other.h === item.y &&
					other.x < item.x + item.w &&
					other.x + other.w > item.x,
			),
	)
}

const cols = CANONICAL_COLS

/** Apply an op the way the canvas does: clamp, then step. */
function apply(layout: Layout, op: Op): Layout {
	const item = layout[op.pick % layout.length]
	if (item === undefined) return layout
	if (op.kind === "move") {
		const target = clampPosition(item, op.x, op.y, cols)
		return moveItem(layout, item.i, target.x, target.y)
	}
	const size = clampSize(item, op.w, op.h, cols)
	return resizeItem(layout, item.i, size.w, size.h)
}

describe("normalizeLayout", () => {
	it("is idempotent, and returns the same array when there is nothing to do", () => {
		Gen.assert(layoutArb(cols), (layout) => {
			const once = normalizeLayout(layout, cols, "vertical")
			expect(normalizeLayout(once, cols, "vertical")).toBe(once)
			expect(compact(once, "vertical")).toBe(once)
		})
	})
})

describe("editing", () => {
	it("respects the right edge when a stored tile is narrower than its minimum", () => {
		const tile = { i: "stat", x: 11, y: 0, w: 1, h: 2, minW: 2 }
		expect(clampSize(tile, 2, 2, cols)).toEqual({ w: 1, h: 2 })
		expect(clampSize({ ...tile, x: 10 }, 1, 2, cols)).toEqual({ w: 2, h: 2 })
	})

	it("keeps the board overlap-free, in bounds and packed through any edit sequence", () => {
		Gen.assert(
			Gen.all([cleanLayoutArb(cols), Gen.array(opArb(cols), { maxLength: 25 })]),
			([input, ops]) => {
				let layout = normalizeLayout(input, cols, "vertical")
				for (const op of ops) {
					layout = apply(layout, op)
					expect(overlaps(layout)).toBe(false)
					expect(inBounds(layout, cols)).toBe(true)
					expect(settled(layout)).toBe(true)
				}
			},
		)
	})
})
