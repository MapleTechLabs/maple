import { Array as Arr, Option } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { BreakdownItem, TimeseriesPoint } from "@maple/domain"
import {
	computeBreakdownStats,
	computeFlags,
	computeTimeseriesStats,
	widgetSeriesStats,
	percentScaleAdvice,
	verdictFromFlags,
} from "./chart-statistics"

const point = (bucket: string, series: Record<string, number>): TimeseriesPoint => ({ bucket, series })

describe("computeTimeseriesStats", () => {
	it("shares the preview budget across queries without cutting a series mid-chart", () => {
		const stats = widgetSeriesStats(true)
		const points = Arr.makeBy(1000, (i) => point(String(i), { a: i, b: i }))
		expect(stats(points).seriesStats[0]?.samples).toHaveLength(1000)
		expect(stats(points).seriesStats[0]?.samples).toHaveLength(6)
		expect(widgetSeriesStats(false)(points).seriesStats[0]?.samples).toHaveLength(6)
	})

	it("returns empty stats for empty input", () => {
		const stats = computeTimeseriesStats([])
		expect(stats.rowCount).toBe(0)
		expect(stats.seriesCount).toBe(0)
		expect(stats.seriesStats).toEqual([])
	})

	it("computes per-series min/max/avg", () => {
		const stats = computeTimeseriesStats([
			point("2026-04-12 00:00:00", { auth: 10, billing: 5 }),
			point("2026-04-12 01:00:00", { auth: 20, billing: 5 }),
			point("2026-04-12 02:00:00", { auth: 30, billing: 5 }),
		])
		expect(stats.rowCount).toBe(3)
		expect(stats.seriesCount).toBe(2)
		expect(stats.firstBucket).toBe("2026-04-12 00:00:00")
		expect(stats.lastBucket).toBe("2026-04-12 02:00:00")
		const auth = Option.getOrThrow(Arr.findFirst(stats.seriesStats, (s) => s.name === "auth"))
		expect(auth.min).toBe(10)
		expect(auth.max).toBe(30)
		expect(auth.avg).toBe(20)
		expect(auth.validCount).toBe(3)
		const billing = Option.getOrThrow(Arr.findFirst(stats.seriesStats, (s) => s.name === "billing"))
		expect(billing.min).toBe(5)
		expect(billing.max).toBe(5)
	})

	it("counts nulls when a series is missing from a bucket", () => {
		const stats = computeTimeseriesStats([
			point("b1", { auth: 1 }),
			point("b2", {}),
			point("b3", { auth: 3 }),
		])
		const auth = stats.seriesStats[0]
		assert.isDefined(auth)
		expect(auth.validCount).toBe(2)
		expect(auth.nullCount).toBe(1)
	})

	it("includes head + tail samples for long series", () => {
		const points: TimeseriesPoint[] = []
		for (let i = 0; i < 10; i++) {
			points.push(point(`b${i}`, { s: i + 1 }))
		}
		const stats = computeTimeseriesStats(points)
		const samples = Arr.getUnsafe(stats.seriesStats, 0).samples
		expect(samples.length).toBe(6)
		expect(Arr.getUnsafe(samples, 0).value).toBe(1)
		expect(Arr.getUnsafe(samples, 5).value).toBe(10)
	})
})

describe("computeBreakdownStats", () => {
	it("returns empty for empty input", () => {
		const stats = computeBreakdownStats([])
		expect(stats.rowCount).toBe(0)
		expect(stats.seriesCount).toBe(0)
	})

	it("aggregates breakdown rows into one logical series", () => {
		const rows: BreakdownItem[] = [
			{ name: "auth", value: 100 },
			{ name: "billing", value: 50 },
			{ name: "checkout", value: 25 },
		]
		const stats = computeBreakdownStats(rows)
		expect(stats.rowCount).toBe(3)
		expect(stats.seriesCount).toBe(1)
		const series = stats.seriesStats[0]
		assert.isDefined(series)
		expect(series.min).toBe(25)
		expect(series.max).toBe(100)
		expect(series.avg).toBeCloseTo(58.333, 2)
	})
})

describe("computeFlags", () => {
	it("flags EMPTY when there are no rows", () => {
		const flags = computeFlags(computeTimeseriesStats([]))
		expect(flags).toContain("EMPTY")
		expect(verdictFromFlags(flags)).toBe("broken")
	})

	it("flags ALL_NULLS when every bucket has empty series", () => {
		const flags = computeFlags(computeTimeseriesStats([point("b1", {}), point("b2", {})]))
		expect(flags).toContain("ALL_NULLS")
		expect(verdictFromFlags(flags)).toBe("broken")
	})

	it("flags ALL_ZEROS when every value is zero", () => {
		const flags = computeFlags(
			computeTimeseriesStats([point("b1", { s: 0 }), point("b2", { s: 0 }), point("b3", { s: 0 })]),
		)
		expect(flags).toContain("ALL_ZEROS")
		// Reported, but a zero error count is usually correct, so it does not downgrade the verdict.
		expect(verdictFromFlags(flags)).toBe("looks_healthy")
	})

	it("flags FLAT_LINE when all non-zero values are equal", () => {
		const flags = computeFlags(
			computeTimeseriesStats([point("b1", { s: 42 }), point("b2", { s: 42 }), point("b3", { s: 42 })]),
		)
		expect(flags).toContain("FLAT_LINE")
		expect(flags).not.toContain("ALL_ZEROS")
	})

	it("flags SINGLE_POINT when only one bucket exists", () => {
		const flags = computeFlags(computeTimeseriesStats([point("b1", { s: 5 })]))
		expect(flags).toContain("SINGLE_POINT")
	})

	it("flags SUSPICIOUS_GAP when more than 30% of buckets are null", () => {
		const points: TimeseriesPoint[] = []
		for (let i = 0; i < 10; i++) {
			points.push(point(`b${i}`, i < 4 ? {} : { s: i }))
		}
		const flags = computeFlags(computeTimeseriesStats(points))
		expect(flags).toContain("SUSPICIOUS_GAP")
	})

	it("flags NEGATIVE_VALUES on count metrics", () => {
		const flags = computeFlags(computeTimeseriesStats([point("b1", { s: 5 }), point("b2", { s: -2 })]), {
			metric: "count",
		})
		expect(flags).toContain("NEGATIVE_VALUES")
	})

	it("flags UNREALISTIC_MAGNITUDE for error_rate > 1.0", () => {
		const flags = computeFlags(
			computeTimeseriesStats([point("b1", { s: 0.5 }), point("b2", { s: 67 })]),
			{ metric: "error_rate" },
		)
		expect(flags).toContain("UNREALISTIC_MAGNITUDE")
	})

	it("flags SINGLE_SERIES_DOMINATES when one series is >99% of total", () => {
		const flags = computeFlags(
			computeTimeseriesStats([
				point("b1", { dominant: 1000, other: 1 }),
				point("b2", { dominant: 1000, other: 1 }),
			]),
		)
		expect(flags).toContain("SINGLE_SERIES_DOMINATES")
	})

	it("flags CARDINALITY_EXPLOSION above 50 series", () => {
		const series: Record<string, number> = {}
		for (let i = 0; i < 60; i++) series[`s${i}`] = i + 1
		const flags = computeFlags(computeTimeseriesStats([point("b1", series)]))
		expect(flags).toContain("CARDINALITY_EXPLOSION")
	})

	it("flags UNIT_MISMATCH when display unit conflicts with metric class", () => {
		const flags = computeFlags(computeTimeseriesStats([point("b1", { s: 5 }), point("b2", { s: 6 })]), {
			metric: "count",
			displayUnit: "ms",
		})
		expect(flags).toContain("UNIT_MISMATCH")
		expect(verdictFromFlags(flags)).toBe("broken")
	})

	it("does not flag UNIT_MISMATCH when widget has no unit", () => {
		const flags = computeFlags(computeTimeseriesStats([point("b1", { s: 5 }), point("b2", { s: 6 })]), {
			metric: "count",
		})
		expect(flags).not.toContain("UNIT_MISMATCH")
	})

	it("returns no flags for healthy timeseries", () => {
		const flags = computeFlags(
			computeTimeseriesStats([
				point("b1", { auth: 10, billing: 8 }),
				point("b2", { auth: 12, billing: 9 }),
				point("b3", { auth: 15, billing: 11 }),
				point("b4", { auth: 14, billing: 10 }),
			]),
			{ metric: "count" },
		)
		expect(flags).toEqual([])
		expect(verdictFromFlags(flags)).toBe("looks_healthy")
	})

	it("preserves preFlags from caller", () => {
		const flags = computeFlags(computeTimeseriesStats([point("b1", { s: 1 }), point("b2", { s: 2 })]), {
			preFlags: ["BROKEN_BREAKDOWN"],
		})
		expect(flags).toContain("BROKEN_BREAKDOWN")
		expect(verdictFromFlags(flags)).toBe("broken")
	})
})

describe("verdictFromFlags", () => {
	it("returns looks_healthy when there are no flags", () => {
		expect(verdictFromFlags([])).toBe("looks_healthy")
	})

	it("returns broken for severe flags", () => {
		expect(verdictFromFlags(["EMPTY"])).toBe("broken")
		expect(verdictFromFlags(["ALL_NULLS"])).toBe("broken")
		expect(verdictFromFlags(["UNIT_MISMATCH"])).toBe("broken")
		expect(verdictFromFlags(["BROKEN_BREAKDOWN"])).toBe("broken")
		expect(verdictFromFlags(["EMPTY_GROUPING"])).toBe("broken")
		expect(verdictFromFlags(["METRIC_NOT_FOUND"])).toBe("broken")
	})

	it("returns suspicious for milder flags", () => {
		expect(verdictFromFlags(["BUILDER_WARNINGS"])).toBe("suspicious")
	})

	it("treats all-zero and flat series as notes: a quiet error count is a correct chart", () => {
		expect(verdictFromFlags(["ALL_ZEROS"])).toBe("looks_healthy")
		expect(verdictFromFlags(["FLAT_LINE"])).toBe("looks_healthy")
	})

	it("treats SUSPICIOUS_GAP as informational — it never downgrades the verdict alone", () => {
		// Sparse/bursty data on low-traffic instances is expected and the UI
		// auto-extends the window; flagging every such widget made "suspicious"
		// meaningless. The flag is still reported, just not verdict-affecting.
		expect(verdictFromFlags(["SUSPICIOUS_GAP"])).toBe("looks_healthy")
		// …but it doesn't suppress a real problem alongside it.
		expect(verdictFromFlags(["SUSPICIOUS_GAP", "BUILDER_WARNINGS"])).toBe("suspicious")
		expect(verdictFromFlags(["SUSPICIOUS_GAP", "EMPTY"])).toBe("broken")
	})
})

// Maple's two percent tokens are inverted relative to Grafana's, so an agent
// reaching for the familiar name picks the wrong one and the widget renders
// 100x off with no error anywhere. These pin both directions.
describe("percent scale", () => {
	const seriesPeaking = (max: number) =>
		computeTimeseriesStats([point("b1", { s: max / 2 }), point("b2", { s: max })])

	it("flags a 0-1 `percent` unit on 0-100 data and names percent_100", () => {
		const stats = seriesPeaking(87.4)
		const flags = computeFlags(stats, { metric: "error_rate", displayUnit: "percent" })
		expect(flags).toContain("PERCENT_SCALE_MISMATCH")
		const advice = percentScaleAdvice(stats, { displayUnit: "percent" })
		expect(advice).toContain("percent_100")
		expect(advice).toContain("100x too high")
	})

	it("flags a `percent_100` unit on 0-1 data and names percent", () => {
		const stats = seriesPeaking(0.042)
		const flags = computeFlags(stats, { metric: "error_rate", displayUnit: "percent_100" })
		expect(flags).toContain("PERCENT_SCALE_MISMATCH")
		expect(percentScaleAdvice(stats, { displayUnit: "percent_100" })).toContain('use "percent"')
	})

	it("error_rate + percent_100 is no longer silently healthy — the regression this fixes", () => {
		const flags = computeFlags(seriesPeaking(0.042), {
			metric: "error_rate",
			displayUnit: "percent_100",
		})
		expect(verdictFromFlags(flags)).not.toBe("looks_healthy")
	})

	it("does not downgrade to broken — the low side is genuinely ambiguous", () => {
		expect(verdictFromFlags(["PERCENT_SCALE_MISMATCH"])).toBe("suspicious")
	})

	it("accepts a correctly-scaled fraction on `percent`", () => {
		const stats = seriesPeaking(0.042)
		expect(percentScaleAdvice(stats, { displayUnit: "percent" })).toBeNull()
		expect(computeFlags(stats, { metric: "error_rate", displayUnit: "percent" })).not.toContain(
			"PERCENT_SCALE_MISMATCH",
		)
	})

	it("accepts correctly-scaled 0-100 data on `percent_100`", () => {
		expect(percentScaleAdvice(seriesPeaking(87.4), { displayUnit: "percent_100" })).toBeNull()
	})

	it("percent_100 no longer classifies as an unknown unit against a duration metric", () => {
		const flags = computeFlags(seriesPeaking(87.4), {
			metric: "p95_duration",
			displayUnit: "percent_100",
		})
		expect(flags).toContain("UNIT_MISMATCH")
	})

	it("skips the ambiguous low-side check for numeric-attribute aggregations", () => {
		expect(
			percentScaleAdvice(seriesPeaking(0.4), {
				displayUnit: "percent_100",
				numericAggregation: true,
			}),
		).toBeNull()
	})

	it("ignores non-percent units and all-zero series", () => {
		expect(percentScaleAdvice(seriesPeaking(1000), { displayUnit: "duration_ms" })).toBeNull()
		expect(percentScaleAdvice(seriesPeaking(0), { displayUnit: "percent_100" })).toBeNull()
	})
})

// Review finding: the flag and its explanation were computed from different
// contexts, so a widget could be reported PERCENT_SCALE_MISMATCH with nothing
// said about what to change. `computeFlags` derives the flag from
// `percentScaleAdvice`, so any context that produces one must produce the other.
describe("the percent flag and its advice never disagree", () => {
	const seriesPeaking = (max: number) =>
		computeTimeseriesStats([point("b1", { s: max / 2 }), point("b2", { s: max })])

	const contexts = [
		{ label: "percent on 0-100 data", stats: seriesPeaking(87.4), ctx: { displayUnit: "percent" } },
		{
			label: "percent_100 on 0-1 data",
			stats: seriesPeaking(0.042),
			ctx: { displayUnit: "percent_100" },
		},
		{
			label: "numeric-attribute aggregation, low side",
			stats: seriesPeaking(0.4),
			ctx: { displayUnit: "percent_100", numericAggregation: true },
		},
		{
			label: "numeric-attribute aggregation, high side",
			stats: seriesPeaking(87.4),
			ctx: { displayUnit: "percent", numericAggregation: true },
		},
		{ label: "correctly scaled", stats: seriesPeaking(0.4), ctx: { displayUnit: "percent" } },
		{ label: "no unit", stats: seriesPeaking(87.4), ctx: {} },
	]

	for (const { label, stats, ctx } of contexts) {
		it(`${label}: flag presence matches advice presence`, () => {
			const flagged = computeFlags(stats, ctx).includes("PERCENT_SCALE_MISMATCH")
			const advised = percentScaleAdvice(stats, ctx) !== null
			expect(flagged).toBe(advised)
		})
	}
})
