import * as DateTime from "effect/DateTime"
import { assert, describe, it } from "@effect/vitest"
import { ENGINE_UNGROUPED_GROUP_KEY } from "@maple/query-client"
import { groupAllMetricsTimeSeriesRows, groupTimeSeriesRows, normalizeBucket } from "./timeseries"
import { makeTraceTimeseriesRow } from "./runtime-test-support"

const start = Date.parse("2026-01-01T00:00:00Z")
const fill = { startMs: start + 30_000, endMs: start + 120_000, bucketSeconds: 60 }

describe("chart buckets", () => {
	it("aligns a partial first bucket, fills gaps and includes the end boundary", () => {
		const rows = [
			{ bucket: DateTime.toDateUtc(DateTime.makeUnsafe(fill.endMs)), groupName: "web", count: 7 },
			{ bucket: "2026-01-01 00:00:00", groupName: "api", count: 2 },
			{ bucket: "2026-01-01T01:00:00+01:00", groupName: "web", count: 3 },
			{ bucket: "2026-01-01 00:03:00", groupName: "api", count: 99 },
		]
		assert.deepStrictEqual(
			groupTimeSeriesRows(rows, (row) => row.count, fill),
			[
				{ bucket: "2026-01-01T00:00:00.000Z", series: { api: 2, web: 3 } },
				{ bucket: "2026-01-01T00:01:00.000Z", series: {} },
				{ bucket: "2026-01-01T00:02:00.000Z", series: { web: 7 } },
			],
		)
	})
	it("treats fractional warehouse times as UTC and leaves malformed times visible", () => {
		assert.strictEqual(normalizeBucket("2026-01-01 12:34:56.001234"), "2026-01-01T12:34:56.001Z")
		assert.strictEqual(normalizeBucket(" invalid "), "invalid")
	})
	it("fills all-metric gaps with zeroes only for ungrouped traces", () => {
		const ungrouped = groupAllMetricsTimeSeriesRows(
			[makeTraceTimeseriesRow({ groupName: ENGINE_UNGROUPED_GROUP_KEY, count: 42 })],
			fill,
			undefined,
		)
		assert.strictEqual(ungrouped[0]?.series.count, 42)
		assert.deepStrictEqual(ungrouped[1]?.series, {
			count: 0,
			avg_duration: 0,
			p50_duration: 0,
			p95_duration: 0,
			p99_duration: 0,
			error_rate: 0,
			apdex: 0,
			estimated_span_count: 0,
		})
		const grouped = groupAllMetricsTimeSeriesRows(
			[makeTraceTimeseriesRow({ groupName: "checkout", count: 42 })],
			fill,
			["service"],
		)
		assert.strictEqual(grouped[0]?.series["count::checkout"], 42)
		assert.deepStrictEqual(grouped[1]?.series, {})
	})

	it("uses the requested grouping even for an empty slice or a service named all", () => {
		const rows = [makeTraceTimeseriesRow({ groupName: "all", count: 7 })]
		assert.strictEqual(groupAllMetricsTimeSeriesRows(rows, fill, ["service"])[0]?.series["count::all"], 7)
		assert.deepStrictEqual(groupAllMetricsTimeSeriesRows([], fill, ["service"])[0]?.series, {})
		assert.strictEqual(groupAllMetricsTimeSeriesRows([], fill, ["none"])[0]?.series.count, 0)
	})
})
