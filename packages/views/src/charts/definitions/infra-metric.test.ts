import { createChartScene, type SceneNode } from "@tanstack/charts"
import { renderChartSvg } from "@tanstack/charts/svg"
import { describe, expect, test } from "vitest"
import { ANY_SERIES } from "../../lib/infra-chart-units"
import { infraMetricSpec } from "../infra-metric-chart"
import {
	infraSeriesBucketValues,
	normalizeHostSeriesRows,
	orderInfraSeries,
	seriesColorTokens,
	summarizeInfraBuckets,
	summarizeInfraSeries,
} from "../infra-metric-series"
import { buildInfraMetric } from "./infra-metric"
import { DateTime, Array as Arr, Option, Order } from "effect"

const START = Date.UTC(2026, 11, 1, 12)
const MINUTE = 60_000
const bucket = (index: number) => DateTime.formatIso(DateTime.makeUnsafe(START + index * MINUTE))

// 1-minute buckets; the workload reported in every bucket but the third.
const rows = Arr.map([0, 1, 3, 4], (index) => ({
	bucket: bucket(index),
	attributeValue: "",
	value: 10 + index,
}))
const xDomain = Arr.map([0, 1, 2, 3, 4], bucket)

const flatten = (nodes: ReadonlyArray<SceneNode>): ReadonlyArray<SceneNode> =>
	Arr.flatMap(nodes, (node) => (node.kind === "group" ? flatten(node.children) : [node]))

/** The point count of every drawn line segment. */
const segments = (gaps: boolean) => {
	const built = buildInfraMetric(
		infraMetricSpec({
			rows,
			unit: "count",
			xDomain,
			gaps,
			theme: {},
			timeZone: "UTC",
			gradientPrefix: "cpu",
		}),
	)
	const { tooltip: _tooltip, ...definition } = built.definition
	const nodes =
		"marks" in definition ? flatten(createChartScene(definition, { width: 600, height: 200 }).nodes) : []
	return Arr.flatMap(nodes, (node) => (node.kind === "polyline" ? [node.points.length] : []))
}

describe("infra metric lines with a silent minute", () => {
	test("a gaps chart breaks the line at the silent bucket", () => {
		expect(segments(true)).toEqual([2, 2])
	})

	test("any other chart bridges the one-minute silence", () => {
		expect(segments(false)).toEqual([4])
	})
})

describe("stacked infra metric bands and focus dots", () => {
	test("breaks geometry and skips focus dots on missing readings while preserving running totals and real zeroes", () => {
		const stackedRows = [
			{ bucket: bucket(0), attributeValue: "user", value: 10 },
			{ bucket: bucket(0), attributeValue: "system", value: 5 },
			{ bucket: bucket(0), attributeValue: "iowait", value: 2 },
			{ bucket: bucket(1), attributeValue: "user", value: 12 },
			{ bucket: bucket(1), attributeValue: "system", value: 6 },
			{ bucket: bucket(1), attributeValue: "iowait", value: 3 },
			{ bucket: bucket(2), attributeValue: "user", value: 9 },
			// `system` has no reading in bucket(2); `iowait` still stacks on `user`
			{ bucket: bucket(2), attributeValue: "iowait", value: 4 },
			{ bucket: bucket(3), attributeValue: "user", value: 8 },
			{ bucket: bucket(3), attributeValue: "system", value: 0 },
			{ bucket: bucket(3), attributeValue: "iowait", value: 2 },
			{ bucket: bucket(4), attributeValue: "user", value: 7 },
			{ bucket: bucket(4), attributeValue: "system", value: 3 },
			{ bucket: bucket(4), attributeValue: "iowait", value: 1 },
		]
		const built = buildInfraMetric(
			infraMetricSpec({
				rows: stackedRows,
				unit: "count",
				stacked: true,
				theme: {},
				timeZone: "UTC",
				gradientPrefix: "cpu-stacked",
			}),
		)
		const { tooltip: _tooltip, ...definition } = built.definition
		const nodes =
			"marks" in definition
				? flatten(createChartScene(definition, { width: 600, height: 200 }).nodes)
				: []
		// Fill-only stacked areas carry no stroke (no vertical walls or floor outline).
		const areas = Arr.filter(nodes, (node) => node.kind === "area")
		expect(areas.length).toBeGreaterThanOrEqual(3)
		expect(
			Arr.every(areas, (node) => node.style?.stroke === "none" || node.style?.stroke === undefined),
		).toBe(true)
		// `system` breaks at bucket(2) into two 2-point segments (keeping the real 0 at bucket(3) finite);
		// `user` and `iowait` stay continuous across all 5 buckets.
		const edgePointCounts = Arr.sort(
			Arr.flatMap(nodes, (node) => (node.kind === "polyline" ? [node.points.length] : [])),
			Order.Number,
		)
		expect(edgePointCounts).toEqual([2, 2, 5, 5])
		// Focus dots emit 5 points for `user`, 4 for `system` (skipping bucket(2)), and 5 for `iowait`.
		const dots = Arr.filter(nodes, (node) => node.kind === "dot")
		expect(dots.length).toBe(14)
	})

	test("stacked tooltip orders top-to-bottom and includes a Total row with absolute figure", () => {
		const stackedRows = [
			{ bucket: bucket(0), attributeValue: "iowait", value: 0.1 },
			{ bucket: bucket(0), attributeValue: "user", value: 0.35 },
			{ bucket: bucket(0), attributeValue: "system", value: 0.15 },
		]
		const spec = infraMetricSpec({
			rows: stackedRows,
			unit: "percent",
			stacked: true,
			absolute: { unit: "cores", totals: { [ANY_SERIES]: 8 } },
			theme: { "--severity-warn": "#ebb432", "--destructive": "#e85d4b" },
			timeZone: "UTC",
			gradientPrefix: "cpu-tooltip",
		})
		// Threshold resolves `--severity-warn`, not `--destructive`.
		expect(spec.thresholdColor).toBe("#ebb432")
		const built = buildInfraMetric(spec)
		const { tooltip: _tooltip, ...definition } = built.definition
		const scene = "marks" in definition ? createChartScene(definition, { width: 600, height: 200 }) : null
		const scenePoint = scene?.points[0]
		expect(scenePoint).toBeDefined()
		const tooltip = scenePoint === undefined ? Option.none() : built.tooltipOf([scenePoint])
		expect(Option.isSome(tooltip)).toBe(true)
		if (Option.isSome(tooltip) && tooltip.value._tag === "Bucket") {
			// Canonical bottom-to-top stack is user -> system -> iowait, so tooltip reads top-to-bottom.
			expect(Arr.map(tooltip.value.rows, (row) => row.label)).toEqual(["iowait", "system", "user"])
			expect(tooltip.value.total).toBe("60% · 4.8 cores")
		}
	})

	test("single-series unstacked chart renders a gradient area wash under the line", () => {
		const built = buildInfraMetric(
			infraMetricSpec({
				rows,
				unit: "count",
				theme: {},
				timeZone: "UTC",
				gradientPrefix: "single-wash",
			}),
		)
		const { tooltip: _tooltip, ...definition } = built.definition
		const nodes =
			"marks" in definition
				? flatten(createChartScene(definition, { width: 600, height: 200 }).nodes)
				: []
		expect(Arr.filter(nodes, (node) => node.kind === "area").length).toBeGreaterThanOrEqual(1)
	})

	test("bytes_per_second y-axis labels preserve /s suffix", () => {
		const built = buildInfraMetric(
			infraMetricSpec({
				rows: [
					{ bucket: bucket(0), attributeValue: "receive", value: 12_000_000 },
					{ bucket: bucket(1), attributeValue: "receive", value: 24_000_000 },
				],
				unit: "bytes_per_second",
				theme: {},
				timeZone: "UTC",
				gradientPrefix: "net-bps",
			}),
		)
		const { tooltip: _tooltip, ...definition } = built.definition
		const scene = "marks" in definition ? createChartScene(definition, { width: 600, height: 200 }) : null
		const svg = scene === null ? "" : renderChartSvg(scene, { ariaLabel: "Network", idPrefix: "net" })
		expect(svg).toContain("/s")
	})
})

describe("host infra series normalization, ordering, colors and summary", () => {
	test("drops idle from CPU and synthesizes busy when idle is the only state", () => {
		const withActive = normalizeHostSeriesRows("cpu", [
			{ bucket: bucket(0), attributeValue: "idle", value: 0.7 },
			{ bucket: bucket(0), attributeValue: "user", value: 0.2 },
			{ bucket: bucket(0), attributeValue: "system", value: 0.1 },
		])
		expect(Arr.map(withActive, (row) => row.attributeValue)).toEqual(["user", "system"])

		const idleOnly = normalizeHostSeriesRows("cpu", [
			{ bucket: bucket(0), attributeValue: "idle", value: 0.75 },
		])
		expect(idleOnly).toEqual([{ bucket: bucket(0), attributeValue: "busy", value: 0.25 }])
	})

	test("drops free and redundant slab_reclaimable from memory, and synthesizes used if free-only", () => {
		const linux = normalizeHostSeriesRows("memory", [
			{ bucket: bucket(0), attributeValue: "free", value: 0.2 },
			{ bucket: bucket(0), attributeValue: "used", value: 0.5 },
			{ bucket: bucket(0), attributeValue: "cached", value: 0.25 },
			{ bucket: bucket(0), attributeValue: "slab_reclaimable", value: 0.08 },
			{ bucket: bucket(0), attributeValue: "buffered", value: 0.05 },
		])
		expect(Arr.map(linux, (row) => row.attributeValue)).toEqual(["used", "cached", "buffered"])

		const freeOnly = normalizeHostSeriesRows("memory", [
			{ bucket: bucket(0), attributeValue: "free", value: 0.4 },
		])
		expect(freeOnly).toEqual([{ bucket: bucket(0), attributeValue: "used", value: 0.6 }])
	})

	test("orders infra states canonically and assigns distinct curated tokens", () => {
		expect(orderInfraSeries(["steal", "iowait", "system", "user"])).toEqual([
			"user",
			"system",
			"iowait",
			"steal",
		])
		expect(orderInfraSeries(["cached", "buffered", "used"])).toEqual(["used", "buffered", "cached"])
		const memColors = seriesColorTokens(["used", "buffered", "cached"])
		expect(new Set(memColors.values()).size).toBe(3)
	})

	test("computes latest, avg and peak for stacked and unstacked series, respecting hiddenKeys and UTC bucket timestamps", () => {
		const rows = [
			{ bucket: "2026-10-01 12:00:00", attributeValue: "user", value: 0.2 },
			{ bucket: "2026-10-01 12:00:00", attributeValue: "system", value: 0.1 },
			{ bucket: bucket(1), attributeValue: "user", value: 0.5 },
			{ bucket: bucket(1), attributeValue: "system", value: 0.2 },
		]
		const stackedSummary = summarizeInfraSeries(rows, true)
		expect(stackedSummary.latest).toBeCloseTo(0.7, 5)
		expect(stackedSummary.avg).toBeCloseTo(0.5, 5)
		expect(stackedSummary.peak).toBeCloseTo(0.7, 5)

		// Hiding `system` drops it from both bucket points and derived summary.
		const filteredPoints = infraSeriesBucketValues(rows, true, ["system"])
		expect(filteredPoints).toHaveLength(2)
		const filteredSummary = summarizeInfraBuckets(filteredPoints)
		expect(filteredSummary.latest).toBeCloseTo(0.5, 5)
		expect(filteredSummary.avg).toBeCloseTo(0.35, 5)
		expect(filteredSummary.peak).toBeCloseTo(0.5, 5)

		// Matching hiddenNamesIn: if hiddenKeys covers every present series, none are hidden so rail matches the plot.
		expect(infraSeriesBucketValues(rows, true, ["user", "system"])).toHaveLength(2)
		expect(summarizeInfraSeries(rows, true, ["user", "system"]).latest).toBeCloseTo(0.7, 5)
	})
})
