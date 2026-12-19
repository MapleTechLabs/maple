import { assert, describe, it } from "@effect/vitest"
import { ENGINE_UNGROUPED_GROUP_KEY } from "@maple/query-client"
import { groupAllMetricsTimeSeriesRows, normalizeBucket } from "./timeseries"
import { makeTraceTimeseriesRow } from "./runtime-test-support"

const start = Date.parse("2026-01-01T00:00:00Z")
const fill = { startMs: start + 30_000, endMs: start + 120_000, bucketSeconds: 60 }

describe("chart buckets", () => {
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
})
