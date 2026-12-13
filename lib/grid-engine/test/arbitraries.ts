import * as Gen from "@maple/oracle/gen"
import type { GridItem, Layout } from "../src/index.ts"

// Generators shared by the property and parity suites. Layouts are deliberately
// dirty: overlaps, holes, items hanging off the right edge and wider than the
// grid are all things stored dashboards contain (MCP writes, imports, older
// clients), and the grid has to draw them the same way regardless.

export const CANONICAL_COLS = 12

export const itemArb = (cols: number) =>
	Gen.map(
		Gen.all({
			x: Gen.int(-2, cols + 2),
			y: Gen.int(0, 40),
			w: Gen.int(1, cols + 2),
			h: Gen.int(1, 10),
			minW: Gen.optional(Gen.int(1, 4)),
			minH: Gen.optional(Gen.int(1, 4)),
			maxW: Gen.optional(Gen.int(4, Math.max(4, cols))),
			maxH: Gen.optional(Gen.int(4, 12)),
		}),
		({ minW, minH, maxW, maxH, ...box }) => {
			// Absent, not `undefined`: stored layouts omit the keys.
			const item: {
				x: number
				y: number
				w: number
				h: number
				minW?: number
				minH?: number
				maxW?: number
				maxH?: number
			} = box
			if (minW !== undefined) item.minW = minW
			if (minH !== undefined) item.minH = minH
			if (maxW !== undefined) item.maxW = maxW
			if (maxH !== undefined) item.maxH = maxH
			return item
		},
	)

export const layoutArb = (cols: number, maxLength = 40): Gen.Arbitrary<Layout> =>
	Gen.map(Gen.array(itemArb(cols), { minLength: 0, maxLength }), (items) =>
		items.map((item, index): GridItem => ({ i: `w${index}`, ...item })),
	)

/** A layout that is already in bounds, like anything the grid has drawn once. */
export const cleanLayoutArb = (cols: number, maxLength = 40): Gen.Arbitrary<Layout> =>
	Gen.map(
		Gen.array(
			Gen.map(
				Gen.all({
					w: Gen.int(1, cols),
					h: Gen.int(1, 8),
					x: Gen.natural,
					y: Gen.int(0, 40),
				}),
				(box) => ({ ...box, x: box.x % (cols - box.w + 1) }),
			),
			{ minLength: 1, maxLength },
		),
		(items) => items.map((item, index): GridItem => ({ i: `w${index}`, ...item })),
	)

export type Op =
	| { readonly kind: "move"; readonly pick: number; readonly x: number; readonly y: number }
	| { readonly kind: "resize"; readonly pick: number; readonly w: number; readonly h: number }

export const opArb = (cols: number): Gen.Arbitrary<Op> =>
	Gen.oneOf(
		Gen.all({
			kind: Gen.Constant("move" as const),
			pick: Gen.natural,
			x: Gen.int(-1, cols),
			y: Gen.int(-1, 50),
		}),
		Gen.all({
			kind: Gen.Constant("resize" as const),
			pick: Gen.natural,
			w: Gen.int(0, cols + 1),
			h: Gen.int(0, 12),
		}),
	)

/** Only the boxes, in order, for comparing implementations. */
export function boxes(layout: ReadonlyArray<{ i: string; x: number; y: number; w: number; h: number }>) {
	return layout.map(({ i, x, y, w, h }) => ({ i, x, y, w, h }))
}
