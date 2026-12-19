import { describe, expect, it } from "vitest"

import {
	chartFences,
	hasOpenFence,
	parseChartSpec,
	rankedRows,
	staticChartUnit,
	timeseriesRows,
} from "./chat-chart-spec"
import { Array as Arr } from "effect"

const timeseries = JSON.stringify({
	type: "line",
	title: "p95 latency",
	unit: "ms",
	data: [
		{ bucket: "2026-09-11T10:00:00Z", series: { "checkout-api": 142 } },
		{ bucket: "2026-09-11T10:01:00Z", series: { "checkout-api": 388 } },
	],
})

it("reads a timeseries fence and flattens its series onto the rows a chart takes and reads a ranked fence", () => {
	{
		const spec = parseChartSpec(timeseries)
		expect.soft(spec?.type).toBe("line")
		if (spec?.type === "ranked" || spec == null) throw new Error("expected a timeseries spec")
		expect.soft(timeseriesRows(spec.data)).toEqual([
			{ bucket: "2026-09-11T10:00:00Z", "checkout-api": 142 },
			{ bucket: "2026-09-11T10:01:00Z", "checkout-api": 388 },
		])
	}

	{
		const spec = parseChartSpec(
			JSON.stringify({ type: "ranked", data: [{ name: "TimeoutError", value: 412 }] }),
		)
		if (spec?.type !== "ranked") throw new Error("expected a ranked spec")
		expect.soft(rankedRows(spec.data)).toEqual([{ name: "TimeoutError", value: 412 }])
	}
})

it("refuses malformed chart specifications", () => {
	for (const [_label, source] of [
		["a truncated fence", '{"type":"line","data":[{"bucket":"2026-09-11T10:0'],
		["a chart type nothing renders", JSON.stringify({ type: "sankey", data: [{ name: "a", value: 1 }] })],
		["ranked points in a line chart", JSON.stringify({ type: "line", data: [{ name: "a", value: 1 }] })],
		["a non-numeric value", JSON.stringify({ type: "ranked", data: [{ name: "a", value: "many" }] })],
		["no rows at all", JSON.stringify({ type: "area", data: [] })],
		[
			"buckets that are not times",
			JSON.stringify({ type: "line", data: [{ bucket: "sometime", series: { api: 1 } }] }),
		],
		[
			"rows that name no series",
			JSON.stringify({ type: "line", data: [{ bucket: "2026-09-11T10:00:00Z", series: {} }] }),
		],
		["prose", "the p95 climbed to 388ms"],
	] as const) {
		expect.soft(parseChartSpec(source), String(_label)).toBeNull()
	}
})

it("lands every unit on one the image renderer knows, scaling the values with it", () => {
	expect(staticChartUnit("ms")).toEqual({ unit: "duration_ms", scale: 1 })
	expect(staticChartUnit("s")).toEqual({ unit: "duration_ms", scale: 1000 })
	expect(staticChartUnit("ns")).toEqual({ unit: "duration_ms", scale: 1 / 1_000_000 })
	// A fence's `percent` is the number as a reader says it; only the 0–1
	// aliases are scaled onto the renderer's 0–100 scale.
	expect(staticChartUnit("%")).toEqual({ unit: "percent", scale: 1 })
	expect(staticChartUnit("ratio")).toEqual({ unit: "percent", scale: 100 })
	expect(staticChartUnit("bytes")).toEqual({ unit: "bytes", scale: 1 })
	expect(staticChartUnit("furlongs")).toEqual({ unit: "number", scale: 1 })
})

describe("chartFences", () => {
	it("returns the charts of a reply in the order they appear in it", () => {
		const reply = Arr.join(
			[
				"Latency climbed after the deploy.",
				"```chart",
				'{"type":"line","data":[]}',
				"```",
				"And the errors with it:",
				"```chart",
				'{"type":"ranked","data":[]}',
				"```",
			],
			"\n",
		)

		expect(chartFences(reply)).toEqual(['{"type":"line","data":[]}', '{"type":"ranked","data":[]}'])
	})
})

describe("hasOpenFence", () => {
	it("agrees with the scan a caller would otherwise re-derive", () => {
		expect(hasOpenFence("plain prose")).toBe(false)
		expect(hasOpenFence(Arr.join(["```chart", '{"type":"bar"}'], "\n"))).toBe(true)
		expect(hasOpenFence(Arr.join(["```chart", '{"type":"bar"}', "```"], "\n"))).toBe(false)
		// A run of backticks inside a longer fence is payload, not the fence closing.
		expect(hasOpenFence(Arr.join(["````chart", '{"note":"```"}'], "\n"))).toBe(true)
		expect(hasOpenFence(Arr.join(["````chart", '{"note":"```"}', "````"], "\n"))).toBe(false)
		// Backticks mid-line open nothing: a fence is a line construct.
		expect(hasOpenFence("write ``` to open a fence")).toBe(false)
	})
})
