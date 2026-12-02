// @effect-diagnostics experimentalApiUsage:off
import { effectUiHtml } from "@maple/views/parity/render"
import { pipe, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import * as Chart from "@maple/views/charts/chart"
import { failure } from "../pages/agent-sessions/tools/states"
import { toolsFixtureOf, toolsTotalsOf } from "../pages/agent-sessions/tools/states"
import { MetricStrip } from "./MetricStrip"
import { ScopeRow } from "./ScopeRow"
import { SeriesChart } from "./SeriesChart"

const baselineSeen = new Map<string, number>()
/** The next baseline of this test: its Foldkit original's HTML, stored before that view was deleted. */
const baselinePath = () => {
	const name = pipe(
		expect.getState().currentTestName ?? "",
		Str.toLowerCase,
		Str.replace(/[^a-z0-9]+/g, "-"),
		Str.replace(/^-|-$/g, ""),
	)
	const index = baselineSeen.get(name) ?? 0
	baselineSeen.set(name, index + 1)
	return `__parity__/tools-strip-${name}-${index}.html`
}
const expectHeld = async (view: Parameters<typeof effectUiHtml>[0]) =>
	expect(await effectUiHtml(view)).toMatchFileSnapshot(baselinePath())

const ignore = () => "ignored"
const selection = {
	startTime: "2026-11-01 00:00:00",
	endTime: "2026-11-08 00:00:00",
	tool: undefined,
	model: undefined,
	service: undefined,
	env: undefined,
	search: undefined,
	failingOnly: undefined,
}
const data = toolsFixtureOf(selection)
const totals = toolsTotalsOf(selection)

describe("metric strip parity", () => {
	it.each([
		["calls, p50, with a previous window", "calls", "p50", true, 120],
		["duration, p95, no previous window", "duration", "p95", false, 120],
		["error rate, no sessions", "error_rate", "p90", true, 0],
	] as const)("%s", async (_, metric, percentile, hasPrevious, allSessions) => {
		const base = {
			totals: totals.current,
			previous: hasPrevious ? totals.previous : undefined,
			series: data.series,
			metric,
			percentile,
			allSessions,
			windowLabel: "7d",
			onSelectMetric: ignore,
		}
		await expectHeld((h) =>
			MetricStrip(h, {
				...base,
				percentileHighlight: 0,
				onPickPercentile: ignore,
				onArrowPercentile: ignore,
			}),
		)
	})
})

describe("scope row parity", () => {
	it.each([
		["no chips", []],
		[
			"a tool and a model",
			[
				{ kind: "tool", value: "read_file" },
				{ kind: "model", value: "claude-sonnet-5" },
			],
		],
	] as const)("%s", async (_, chips) => {
		const options = {
			chips,
			summary: "120 of 4.0K calls match · 8 sessions",
			onRemove: ignore,
			onClearAll: "clear",
		}
		await expectHeld((h) => ScopeRow(h, options))
	})
})

describe("series chart parity", () => {
	it.each([
		["loading", { isLoading: true, series: [] }],
		["failed", { failure }],
		["empty", { series: [] }],
		["calls, waiting", { isWaiting: true }],
		[
			"duration for a tool and a model",
			{ metric: "duration", tool: "read_file", model: "claude-sonnet-5" },
		],
	] as const)("%s", async (_, patch) => {
		const inputs = {
			chartId: "agent-tools-scope-chart",
			series: data.scopeSeries,
			metric: "calls" as const,
			percentile: "p90" as const,
			tool: undefined,
			model: undefined,
			isLoading: false,
			failure: undefined,
			isWaiting: false,
			theme: { "--primary": "rgb(1, 2, 3)" },
			timeZone: "UTC",
			...patch,
		}
		await expectHeld((h) => SeriesChart(h, { ...inputs, chart: Chart.init(), onChart: ignore }))
	})
})
