import * as Gen from "@maple/oracle/gen"
import { describe, expect, it } from "vitest"

import { cellAt, itemRect, sizeAt, type GridGeometry, type GridItem } from "../src/index.ts"

const item = (x: number, y: number, w: number, h: number, extra: Partial<GridItem> = {}): GridItem => ({
	i: "a",
	x,
	y,
	w,
	h,
	...extra,
})

describe("geometry", () => {
	it("round-trips: a tile drawn at its cell maps back to that cell and size", () => {
		const geometryArb = Gen.all({
			width: Gen.int(240, 2400),
			cols: Gen.pick([12, 8, 6, 1]),
			gap: Gen.pick([[12, 12] as const, [10, 10] as const, [8, 8] as const]),
		})
		Gen.assert(
			Gen.all([geometryArb, Gen.natural, Gen.int(0, 50), Gen.natural, Gen.int(1, 10)]),
			([g, rawX, y, rawW, h]) => {
				const geometry: GridGeometry = { ...g, rowHeight: 60, padding: [0, g.gap[1]] }
				const w = (rawW % g.cols) + 1
				const x = rawX % (g.cols - w + 1)
				const tile = item(x, y, w, h)
				const rect = itemRect(geometry, tile)
				expect(cellAt(geometry, tile, rect.left, rect.top)).toEqual({ x, y })
				expect(sizeAt(geometry, tile, rect.width, rect.height)).toEqual({ w, h })
			},
		)
	})
})
