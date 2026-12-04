import { describe, expect, test } from "vitest"
import { retentionLevel, retentionMaxRate, retentionPercent } from "./retention-grid.helpers"

describe("retentionLevel", () => {
	test("steps evenly up to the grid's best cell", () => {
		expect(retentionLevel(0, 0.5)).toBe(0)
		expect(retentionLevel(0.05, 0.5)).toBe(0)
		expect(retentionLevel(0.2, 0.5)).toBe(1)
		expect(retentionLevel(0.3, 0.5)).toBe(2)
		expect(retentionLevel(0.5, 0.5)).toBe(4)
	})

	test("a grid nobody came back in has no scale", () => {
		expect(retentionLevel(0, 0)).toBe(0)
	})
})

describe("retentionMaxRate", () => {
	test("skips periods that have not started", () => {
		expect(
			retentionMaxRate([
				{ key: "a", label: "A", size: 10, cells: [{ rate: 0.4, count: 4 }, null] },
				{
					key: "b",
					label: "B",
					size: 10,
					cells: [
						{ rate: 0.6, count: 6 },
						{ rate: 0.1, count: 1 },
					],
				},
			]),
		).toBe(0.6)
	})
})

describe("retentionPercent", () => {
	test("never rounds a real share to nothing", () => {
		expect(retentionPercent(0)).toBe("0%")
		expect(retentionPercent(0.002)).toBe("<1%")
		expect(retentionPercent(0.414)).toBe("41%")
		expect(retentionPercent(1)).toBe("100%")
	})
})
