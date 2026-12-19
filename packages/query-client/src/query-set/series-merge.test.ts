import { describe, expect, it } from "vitest"
import type { QueryRunResult } from "../formula-results"
import { appendPercentChangeSeries, mergeQueryRunResults, shiftResultPoints } from "./series-merge"
import { Array as Arr } from "effect"

function makeQueryResult(overrides: Partial<QueryRunResult> = {}): QueryRunResult {
	return {
		queryId: "q-1",
		queryName: "A",
		source: "traces",
		status: "success",
		error: null,
		warnings: [],
		data: [],
		...overrides,
	}
}

describe("mergeQueryRunResults", () => {
	it("recognises the ungrouped key case-insensitively", () => {
		const merged = mergeQueryRunResults(
			[
				makeQueryResult({
					queryId: "q-1",
					data: [{ bucket: "2026-01-01T00:00:00.000Z", series: { All: 3 } }],
				}),
			],
			new Map([["q-1", "Requests"]]),
		)

		expect(merged.seriesNames).toEqual(["Requests"])
	})
})

describe("shiftResultPoints / shiftRunResults", () => {
	it("passes an unparseable bucket through rather than producing Invalid Date", () => {
		const shifted = shiftResultPoints([{ bucket: "not-a-date", series: {} }], 1000)
		expect(Arr.getUnsafe(shifted, 0).bucket).toBe("not-a-date")
	})
})

describe("appendPercentChangeSeries", () => {
	it("prev=0 & cur=0 is 0% (genuinely unchanged); prev=0 & cur>0 leaves a gap, not a fake 0%", () => {
		const rows: Array<Record<string, string | number>> = [
			{
				bucket: "2026-01-01T00:00:00.000Z",
				"Errors: checkout": 0,
				"Errors: checkout (prev)": 0,
			},
			{
				bucket: "2026-01-01T01:00:00.000Z",
				"Errors: checkout": 5,
				"Errors: checkout (prev)": 0,
			},
		]

		appendPercentChangeSeries(
			rows,
			new Map([["q-1::checkout", "Errors: checkout"]]),
			new Map([["q-1::checkout", "Errors: checkout (prev)"]]),
		)

		expect(Arr.getUnsafe(rows, 0)["Errors: checkout (%Δ)"]).toBe(0)
		expect(rows[1]).not.toHaveProperty("Errors: checkout (%Δ)")
	})
})
