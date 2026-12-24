import { describe, expect, it } from "vitest"
import type { QueryRunResult } from "../formula-results"
import {
	appendPercentChangeSeries,
	combineRows,
	mergeQueryRunResults,
	shiftResultPoints,
} from "./series-merge"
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
	it("keeps the query and group separate when either contains the old delimiter", () => {
		const a = makeQueryResult({
			queryId: "q",
			data: [{ bucket: "T", series: { "edge::api": 2 } }],
		})
		const b = makeQueryResult({
			queryId: "q::edge",
			queryName: "B",
			data: [{ bucket: "T", series: { api: 3 } }],
		})
		expect(combineRows([mergeQueryRunResults([a, b], new Map())])).toEqual([
			{ bucket: "T", "A: edge::api": 2, "B: api": 3 },
		])

		const current = mergeQueryRunResults([a], new Map())
		const previous = mergeQueryRunResults([b], new Map(), { seriesSuffix: " (prev)" })
		const rows = combineRows([current, previous])
		appendPercentChangeSeries(rows, current.seriesNameByStableKey, previous.seriesNameByStableKey)
		expect(rows).toEqual([{ bucket: "T", "edge::api": 2, "api (prev)": 3 }])
	})

	it("assigns one fallback label to a blank query across buckets", () => {
		const result = makeQueryResult({
			queryName: "",
			data: [
				{ bucket: "T", series: { all: 2 } },
				{ bucket: "U", series: { all: 3 } },
			],
		})
		const merged = mergeQueryRunResults([result], new Map())
		expect(merged.seriesNames).toEqual(["unnamed"])
		expect(combineRows([merged])).toEqual([
			{ bucket: "T", unnamed: 2 },
			{ bucket: "U", unnamed: 3 },
		])
	})

	it("preserves literal group names in a grouped result and compares only exact matches", () => {
		const merge = (series: Record<string, number>, seriesSuffix: string) =>
			mergeQueryRunResults(
				[makeQueryResult({ grouped: true, data: [{ bucket: "T", series }] })],
				new Map(),
				{ seriesSuffix },
			)
		const current = merge({ all: 2, __all__: 3, All: 4, ["__proto__"]: 5 }, "")
		const previous = merge({ __all__: 1 }, " (prev)")
		const rows = combineRows([current, previous])
		appendPercentChangeSeries(rows, current.seriesNameByStableKey, previous.seriesNameByStableKey)
		expect(rows).toEqual([
			{
				bucket: "T",
				all: 2,
				__all__: 3,
				All: 4,
				"__proto__ (2)": 5,
				"__all__ (prev)": 1,
				"__all__ (%Δ)": 200,
			},
		])
	})

	it("zero-fills counts only on their own grid and skips a missing comparison boundary", () => {
		const a = makeQueryResult({
			data: [
				{ bucket: "00:00", series: { all: 2 } },
				{ bucket: "00:05", series: {} },
			],
		})
		const b = makeQueryResult({
			queryId: "b",
			queryName: "B",
			data: [{ bucket: "00:01", series: { all: 1 } }],
		})
		const current = mergeQueryRunResults([a, b], new Map())
		const previous = mergeQueryRunResults([{ ...a, data: a.data.slice(0, 1) }], new Map(), {
			seriesSuffix: " (prev)",
		})
		const rows = combineRows([current, previous])
		appendPercentChangeSeries(rows, current.seriesNameByStableKey, previous.seriesNameByStableKey)
		expect(rows).toEqual([
			{ bucket: "00:00", A: 2, "A (prev)": 2, "A (%Δ)": 0 },
			{ bucket: "00:01", B: 1 },
			{ bucket: "00:05", A: 0 },
		])
	})

	it("leaves a reading out of a bucket that held none", () => {
		const latency = makeQueryResult({
			isReading: true,
			data: [
				{ bucket: "00:00", series: { api: 120, worker: 40 } },
				{ bucket: "00:05", series: { api: 130 } },
				{ bucket: "00:10", series: {} },
			],
		})
		expect(combineRows([mergeQueryRunResults([latency], new Map())])).toEqual([
			{ bucket: "00:00", api: 120, worker: 40 },
			{ bucket: "00:05", api: 130 },
			{ bucket: "00:10" },
		])
	})

	it("reserves the timestamp and partial marker even when suffixed labels are taken", () => {
		const bucket = "2026-01-01T00:00:00.000Z"
		const series = { "bucket (2)": 8, bucket: 1, partial: 2 }
		const merged = mergeQueryRunResults([makeQueryResult({ data: [{ bucket, series }] })], new Map())

		expect(combineRows([merged])).toEqual([
			{ bucket, "bucket (2)": 8, "bucket (3)": 1, "partial (2)": 2 },
		])
	})

	it("pairs groups by their original names when trimmed labels collide across periods", () => {
		const usedSeriesNames = new Set<string>()
		const merge = (series: Record<string, number>, seriesSuffix: string) =>
			mergeQueryRunResults(
				[makeQueryResult({ data: [{ bucket: "2026-01-01T00:00:00.000Z", series }] })],
				new Map(),
				{ usedSeriesNames, seriesSuffix },
			)
		const current = merge({ api: 3, "api ": 2 }, "")
		const previous = merge({ "api ": 2, api: 1 }, " (prev)")
		const rows = combineRows([current, previous])
		appendPercentChangeSeries(rows, current.seriesNameByStableKey, previous.seriesNameByStableKey)

		expect(rows[0]).toMatchObject({ api: 3, "api (2)": 2, "api (%Δ)": 200, "api (2) (%Δ)": 0 })
	})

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
	it("keeps a series named like another series' delta and calculates both changes", () => {
		const rows = [{ bucket: "T", A: 2, "A (prev)": 1, "A (%Δ)": 7, "A (%Δ) (prev)": 7 }]
		appendPercentChangeSeries(
			rows,
			new Map([
				["a", "A"],
				["b", "A (%Δ)"],
			]),
			new Map([
				["a", "A (prev)"],
				["b", "A (%Δ) (prev)"],
			]),
		)

		expect(rows[0]).toMatchObject({ "A (%Δ)": 7, "A (%Δ) (2)": 100, "A (%Δ) (%Δ)": 0 })
	})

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
