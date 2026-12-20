import { assert, describe, it } from "@effect/vitest"

import { reduceAlertBuckets } from "./alert-reducer"

describe("alert reduction", () => {
	it("ignores missing samples, keeps zero values and totals samples per group", () => {
		for (const [reducer, expected] of [
			["identity", 3],
			["min", 0],
			["max", 3],
			["sum", 3],
			["avg", 1.5],
		] as const) {
			const rows = [
				{ bucket: "00:00", groupKey: "web", value: 100, sampleCount: 0 },
				{ bucket: "00:00", groupKey: "api", value: null, sampleCount: 0 },
				{ bucket: "00:01", groupKey: "web", value: 3, sampleCount: 2 },
				{ bucket: "00:02", groupKey: "web", value: 0, sampleCount: 8 },
			]
			assert.deepStrictEqual(reduceAlertBuckets(rows, reducer), [
				{ groupKey: "web", value: expected, sampleCount: 10, hasData: true },
				{ groupKey: "api", value: null, sampleCount: 0, hasData: false },
			])
		}
	})
})
