import { describe, expect, it } from "vitest"
import { Option } from "effect"
import { checkBreakdown, checkSeries } from "./metrics-aggregation.oracle-checks"

const labelOf = (verdict: ReturnType<typeof checkBreakdown>) =>
	Option.match(verdict, { onNone: () => "pass", onSome: (v) => v.label })

describe("metrics breakdown check", () => {
	const expected = { kind: "breakdown", groups: { A: 10, B: 9 }, limit: 2 }

	it("accepts the top groups, each once and rejects the top group returned twice in place of the second", () => {
		{
			const rows = [
				{ name: "A", value: 10 },
				{ name: "B", value: 9 },
			]
			expect.soft(labelOf(checkBreakdown({ kind: "breakdown", rows }, expected))).toBe("pass")
		}

		// The case that passed before: the row count matched and a record of the rows hid the repeat.
		{
			const rows = [
				{ name: "A", value: 10 },
				{ name: "A", value: 10 },
			]
			expect.soft(labelOf(checkBreakdown({ kind: "breakdown", rows }, expected))).toBe("distinct names")
		}
	})
})

describe("metrics timeseries check", () => {
	const bucket = "2026-01-01T00:00:00.000Z"
	const later = "2026-01-01T00:05:00.000Z"
	const expected = { kind: "timeseries", buckets: { [bucket]: { api: 1 }, [later]: { api: 2 } } }

	it("accepts every bucket once and ignores empty ones", () => {
		{
			const rows = [
				[bucket, { api: 1 }],
				["2026-01-01T00:10:00.000Z", {}],
				[later, { api: 2 }],
			] as const
			expect.soft(labelOf(checkSeries({ kind: "timeseries", rows }, expected))).toBe("pass")
		}
		{
			// rejects a bucket returned twice with the same groups
			const rows = [
				[bucket, { api: 1 }],
				[bucket, { api: 1 }],
				[later, { api: 2 }],
			] as const
			expect.soft(labelOf(checkSeries({ kind: "timeseries", rows }, expected))).toBe("distinct buckets")
		}
	})
})
