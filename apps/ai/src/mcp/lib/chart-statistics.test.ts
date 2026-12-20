import { Array as Arr } from "effect"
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
})

describe("computeBreakdownStats", () => {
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

it("computeFlags", () => {
	{
		// flags SINGLE_SERIES_DOMINATES when one series is >99% of total
		const flags = computeFlags(
			computeTimeseriesStats([
				point("b1", { dominant: 1000, other: 1 }),
				point("b2", { dominant: 1000, other: 1 }),
			]),
		)
		expect.soft(flags).toContain("SINGLE_SERIES_DOMINATES")
	}
	{
		// flags UNIT_MISMATCH when display unit conflicts with metric class
		const flags = computeFlags(computeTimeseriesStats([point("b1", { s: 5 }), point("b2", { s: 6 })]), {
			metric: "count",
			displayUnit: "ms",
		})
		expect.soft(flags).toContain("UNIT_MISMATCH")
		expect.soft(verdictFromFlags(flags)).toBe("broken")
	}
})

// Maple's two percent tokens are inverted relative to Grafana's, so an agent
// reaching for the familiar name picks the wrong one and the widget renders
// 100x off with no error anywhere. These pin both directions.
describe("percent scale", () => {
	const seriesPeaking = (max: number) =>
		computeTimeseriesStats([point("b1", { s: max / 2 }), point("b2", { s: max })])

	it("error_rate + percent_100 is no longer silently healthy — the regression this fixes", () => {
		const flags = computeFlags(seriesPeaking(0.042), {
			metric: "error_rate",
			displayUnit: "percent_100",
		})
		expect(verdictFromFlags(flags)).not.toBe("looks_healthy")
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

	it("flag presence matches advice presence", () => {
		for (const { label, stats, ctx } of contexts) {
			const flagged = computeFlags(stats, ctx).includes("PERCENT_SCALE_MISMATCH")
			const advised = percentScaleAdvice(stats, ctx) !== null
			expect.soft(flagged, `${label}: flag presence matches advice presence`).toBe(advised)
		}
	})
})
