import { expect, it } from "vitest"
import { formatStatValue, sparklineValues } from "./tiles-stat"

it("leaves a gap where a sparkline bucket has no value, and reads it as no value", () => {
	const values = sparklineValues({
		_tag: "Ready",
		data: {
			_tag: "Rows",
			rows: [
				{ bucket: "2026-10-01 10:00:00", p95: 120 },
				{ bucket: "2026-10-01 10:01:00", p95: null },
				{ bucket: "2026-10-01 10:02:00", p95: 0 },
			],
		},
	})
	expect(values).toEqual([120, null, 0])
	expect(formatStatValue(values[1], "duration_ms")).toBe(formatStatValue(undefined))
})
