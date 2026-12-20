import { describe, expect, it } from "vitest"

import type { Op } from "./arbitraries.ts"
import { nativeEngine, runScenario } from "./scenarios.ts"
import golden from "./fixtures/golden.json" with { type: "json" }

// Keep one edit sequence per original dashboard template plus generated cases
// covering clamping, overlap, and displacement at each grid width. Expected
// positions come from react-grid-layout 2.3.0, before the native engine replaced it.
// One intentional difference: in generated:8:vertical:7 the old engine let w6's
// minimum width cross the grid edge. Its post-resize snapshots now stop at column 8.
//
// A move is compared at its settled point: what the library converged to as
// the pointer kept firing inside one cell (see `moveItem`).

type Tuple = [string, number, number, number, number]

interface RawOp {
	readonly kind: string
	readonly pick: number
	readonly x?: number
	readonly y?: number
	readonly w?: number
	readonly h?: number
}

const toOp = (op: RawOp): Op =>
	op.kind === "move"
		? { kind: "move", pick: op.pick, x: op.x ?? 0, y: op.y ?? 0 }
		: { kind: "resize", pick: op.pick, w: op.w ?? 0, h: op.h ?? 0 }

describe("golden layouts from react-grid-layout", () => {
	it("matches the settled layouts for every recorded edit sequence", () => {
		for (const entry of golden) {
			const scenario = {
				name: entry.name,
				cols: entry.cols,
				compaction: entry.compaction === "none" ? ("none" as const) : ("vertical" as const),
				layout: entry.layout,
				ops: entry.ops.map(toOp),
			}
			const actual = runScenario(nativeEngine, scenario).map((snapshot) =>
				snapshot.map((item): Tuple => [item.i, item.x, item.y, item.w, item.h]),
			)
			expect(actual, entry.name).toEqual(entry.expected)
		}
	})
})
