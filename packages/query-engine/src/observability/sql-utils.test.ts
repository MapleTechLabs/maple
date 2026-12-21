import { assert, describe, it } from "@effect/vitest"
import { safeUInt } from "./sql-utils"

describe("safeUInt", () => {
	it("collapses negative and non-finite inputs to fallback", () => {
		assert.strictEqual(safeUInt(-1, 20, 1000), 20)
		assert.strictEqual(safeUInt(-100, 10, 1000), 10)
		assert.strictEqual(safeUInt(-0.5, 20, 1000), 20)
		assert.strictEqual(safeUInt(undefined, 20, 1000), 20)
		assert.strictEqual(safeUInt(Number.NaN, 20, 1000), 20)
		assert.strictEqual(safeUInt(Number.POSITIVE_INFINITY, 20, 1000), 20)
		assert.strictEqual(safeUInt(Number.NEGATIVE_INFINITY, 20, 1000), 20)
		// Callers like offset pass fallback = 0 and still clamp negative values to 0.
		assert.strictEqual(safeUInt(-5, 0, 1_000_000), 0)
	})

	it("truncates and clamps non-negative values to [0, max]", () => {
		assert.strictEqual(safeUInt(0, 20, 1000), 0)
		assert.isTrue(Object.is(safeUInt(-0, 20, 1000), 0))
		assert.strictEqual(safeUInt(0.9, 20, 1000), 0)
		assert.strictEqual(safeUInt(25.7, 20, 1000), 25)
		assert.strictEqual(safeUInt(5000, 20, 1000), 1000)
	})
})
