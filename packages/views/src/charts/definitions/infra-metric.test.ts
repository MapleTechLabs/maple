import { createChartScene, type SceneNode } from "@tanstack/charts"
import { describe, expect, test } from "vitest"
import { infraMetricSpec } from "../infra-metric-chart"
import { buildInfraMetric } from "./infra-metric"
import { Array as Arr } from "effect"

const START = Date.UTC(2026, 11, 1, 12)
const MINUTE = 60_000
const bucket = (index: number) => new Date(START + index * MINUTE).toISOString()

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
	test("draws fill-only stacked areas with separate top-edge lines and skips focus dots on missing readings", () => {
		const stackedRows = [
			{ bucket: bucket(0), attributeValue: "user", value: 10 },
			{ bucket: bucket(0), attributeValue: "system", value: 5 },
			{ bucket: bucket(1), attributeValue: "user", value: 12 },
			// `system` has no reading in bucket(1)
			{ bucket: bucket(2), attributeValue: "user", value: 8 },
			{ bucket: bucket(2), attributeValue: "system", value: 4 },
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
		expect(areas.length).toBe(2)
		expect(
			Arr.every(areas, (node) => node.style?.stroke === "none" || node.style?.stroke === undefined),
		).toBe(true)
		// One top-edge line per series.
		const edgeLines = Arr.filter(nodes, (node) => node.kind === "polyline")
		expect(edgeLines.length).toBe(2)
		// Focus dots emit 3 points for `user` and 2 points for `system` (skipping bucket(1)).
		const dots = Arr.filter(nodes, (node) => node.kind === "dot")
		expect(dots.length).toBe(5)
	})
})
