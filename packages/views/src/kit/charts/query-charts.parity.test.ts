// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Array as Arr, Option, Record as Rec } from "effect"
import type { Html as FoldkitHtml, HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import * as FoldkitArea from "../../charts/area-chart"
import * as FoldkitBar from "../../charts/bar-chart"
import * as Chart from "../../charts/chart"
import { ChartSpec, ChartTooltip } from "../../charts/chart-spec"
import { type ExemplarDot, exemplarOverlay } from "../../charts/exemplar-overlay"
import * as FoldkitFixed from "../../charts/fixed-metric-chart"
import { fixedMetricLegend, latencySeries } from "../../charts/fixed-metric-legend"
import * as FoldkitFunnel from "../../charts/funnel-chart"
import * as FoldkitDropoff from "../../charts/funnel-dropoff-chart"
import * as FoldkitPaths from "../../charts/paths-chart"
import { layoutPaths, toGraph } from "../../charts/paths-layout"
import { pathsTooltip } from "../../charts/paths-tooltip"
import { funnelDropoffSampleData, funnelSampleData, pathsSampleData } from "../../charts/series/sample-data"
import { effectUiHtml, firstDifference, foldkitHtml } from "../../parity/render"
import { AreaChart } from "./AreaChart"
import { BarChart } from "./BarChart"
import { ExemplarOverlay } from "./ExemplarOverlay"
import { FixedMetricChart } from "./FixedMetricChart"
import { FixedMetricLegend } from "./FixedMetricLegend"
import { FunnelChart } from "./FunnelChart"
import { FunnelDropoffChart } from "./FunnelDropoffChart"
import { PathsChart } from "./PathsChart"
import { PathsTooltip } from "./PathsTooltip"

type M = Chart.Message

/** The Foldkit view and its port, rendered with the chart's messages as the owner's. */
const difference = async (
	foldkit: (h: HtmlBuilder<M>) => FoldkitHtml,
	effectUi: (h: Html.H<unknown>, onMessage: (message: M) => M) => View.Content<unknown> | null,
): Promise<string | null> => {
	const [want, got] = await Promise.all([
		foldkitHtml<M>(foldkit),
		effectUiHtml((h) => effectUi(h, (message) => message) ?? h.span),
	])
	return firstDifference(want, got)
}

const fold = (...messages: ReadonlyArray<M>): Chart.Model =>
	Arr.reduce(messages, Chart.init(), (model, message) => Chart.update(model, message).model)

const sized = (width: number, height: number, ...messages: ReadonlyArray<M>) =>
	fold(Chart.Message.ResizedChartContainer({ width, height }), ...messages)

const focus = (key: string) => Chart.Message.ChangedChartFocus({ maybeKey: Option.some(key) })
const group = (name: string) => Chart.Message.ChangedActiveGroup({ maybeGroup: Option.some(name) })
const tooltip = (value: ChartTooltip) =>
	Chart.Message.ChangedChartTooltip({ maybeTooltip: Option.some(value) })

const bucketTip = tooltip(
	ChartTooltip.Bucket({
		heading: "12:01",
		rows: [{ label: "api", color: "#0a7", dashed: false, value: "14" }],
		total: "17",
	}),
)

const NOW = Date.UTC(2025, 0, 1)
const series = [
	{ bucket: "2024-01-01T00:00:00Z", api: 10, web: 2, idle: 0 },
	{ bucket: "2024-01-01T01:00:00Z", api: 14, web: 3, idle: 0 },
	{ bucket: "2024-01-01T02:00:00Z", api: 12, web: 5, idle: 0, partial: true },
]
const theme = {
	"--chart-1": "#0a7",
	"--border": "#ddd",
	"--background": "#fff",
	"--muted-foreground": "#777",
}
const hideWeb = Chart.Message.ToggledLegendSeries({ key: "web", keys: ["api", "web", "idle"] })

describe("area chart parity", () => {
	const base = { chartId: "a1", data: series, theme, nowMs: NOW } as const
	const cases = [
		[base, Chart.init()],
		[{ ...base, legend: "visible", unit: "requests_per_sec", timeZone: "UTC" }, fold(bucketTip)],
		[{ ...base, legend: "right", seriesStats: true, className: "h-40" }, sized(500, 200, hideWeb)],
		[
			{
				...base,
				legend: "visible",
				mark: "line",
				stacked: true,
				curveType: "monotone",
				showPoints: true,
				showTooltip: false,
				rateBasis: "per_second",
				seriesLabels: { s1: "API" },
				axis: {
					thresholds: [{ value: 12, color: "#f00", label: "SLO" }],
					logScale: true,
					softMin: null,
					softMax: 20,
					fitYAxisToData: false,
				},
				reportPlot: true,
			},
			fold(tooltip(ChartTooltip.CategoricalBin({ name: "x", value: 1 }))),
		],
		[{ ...base, data: [], legend: "visible" }, Chart.init()],
	] as const

	it("hidden, below and beside legends, stats, a hidden series, each mark option and no rows", async () => {
		for (const [inputs, model] of cases) {
			expect(
				await difference(
					(h) => FoldkitArea.view(model, inputs, h),
					(h, onMessage) => AreaChart(h, { model, onMessage, ...inputs }),
				),
			).toBeNull()
		}
	})
})

describe("bar chart parity", () => {
	const wide = Arr.map(Arr.range(0, 2), (index) => ({
		bucket: `2024-01-01T0${index}:00:00Z`,
		...Rec.fromEntries(Arr.map(Arr.range(1, 12), (n) => [`svc-${n}`, n * (index + 1)] as const)),
	}))
	const base = { chartId: "b1", data: series, theme, nowMs: NOW } as const
	const cases = [
		[base, Chart.init()],
		[
			{
				...base,
				legend: "visible",
				stacked: true,
				seriesMarks: { api: { icon: "AnthropicIcon", className: "text-primary" } },
			},
			fold(bucketTip, hideWeb),
		],
		[{ ...base, legend: "right", seriesStats: true, host: "bar", unit: "duration_ms" }, sized(480, 160)],
		[{ ...base, data: wide, legend: "visible", showTooltip: false, className: "h-48" }, Chart.init()],
	] as const

	it("plain, stacked with marks and a hidden series, stats beside, the Other fold, and the bar host", async () => {
		for (const [inputs, model] of cases) {
			expect(
				await difference(
					(h) => FoldkitBar.view(model, inputs, h),
					(h, onMessage) => BarChart(h, { model, onMessage, ...inputs }),
				),
			).toBeNull()
		}
	})
})

describe("fixed metric chart and legend parity", () => {
	const spec = ChartSpec.FixedMetric({
		chart: "Latency",
		rows: [],
		colors: { border: "#ddd", background: "#fff" },
		perSecond: false,
		timeZone: "UTC",
		nowMs: NOW,
		gradientPrefix: "lat",
		showTooltip: true,
	})
	if (spec._tag !== "FixedMetric") throw new TypeError("FixedMetric spec expected")
	const legendSeries = [
		...latencySeries({ "--chart-p99": "#a00" }),
		{ key: "x", label: "Errors", color: "#f00", dashed: true },
	]

	it("the legend strip", async () => {
		for (const entries of [legendSeries, []]) {
			expect(
				await difference(
					(h) => fixedMetricLegend(h, entries),
					(h) => FixedMetricLegend(h, entries),
				),
			).toBeNull()
		}
	})

	it("bare, with a legend, an overlay, a reported plot and a bucket tooltip", async () => {
		const inputs = { chartId: "f1", ariaLabel: "Latency", spec } as const
		for (const model of [Chart.init(), fold(bucketTip)]) {
			expect(
				await difference(
					(h) => FoldkitFixed.view(model, inputs, h),
					(h, onMessage) => FixedMetricChart(h, { model, onMessage, ...inputs }),
				),
			).toBeNull()
			expect(
				await difference(
					(h) =>
						FoldkitFixed.view(
							model,
							{
								...inputs,
								className: "h-40",
								reportPlot: true,
								legend: fixedMetricLegend(h, legendSeries),
								overlay: h.span([], ["deploy"]),
							},
							h,
						),
					(h, onMessage) =>
						FixedMetricChart(h, {
							model,
							onMessage,
							...inputs,
							className: "h-40",
							reportPlot: true,
							legend: FixedMetricLegend(h, legendSeries),
							overlay: h.span.children("deploy"),
						}),
				),
			).toBeNull()
		}
	})
})

describe("exemplar overlay parity", () => {
	// A time-only plot (a band or time y) has no value scale to place a dot on.
	const timeOnly = {
		x: 0,
		y: 0,
		width: 600,
		height: 200,
		domainStartMs: 0,
		domainEndMs: 60_000,
		rangeStart: 0,
		rangeEnd: 600,
	}
	const plot = {
		...timeOnly,
		valueStart: 0,
		valueEnd: 2,
		valueRangeStart: 200,
		valueRangeEnd: 0,
	}
	const dot = (key: string, atMs: number, value: number, baseline?: number): ExemplarDot => ({
		key,
		atMs,
		value,
		baseline,
		title: `${value}s`,
		rows: [{ label: "Service", value: "api" }],
	})
	const dots = [
		dot("a", 10_000, 1.5, 1),
		dot("b", 20_000, 1.05, 1),
		dot("c", 30_000, 3),
		dot("d", 90_000, 1),
	]

	it("standing, quiet, pinned to the top, off the plot, and the cursor's bucket", async () => {
		for (const activeMs of [undefined, 20_000]) {
			expect(
				await difference(
					(h) =>
						exemplarOverlay(h, {
							plot,
							dots,
							onSelect: () => Chart.Message.LeftChart(),
							activeMs,
						}),
					(h) =>
						ExemplarOverlay(h, {
							plot,
							dots,
							onSelect: () => Chart.Message.LeftChart(),
							activeMs,
						}),
				),
			).toBeNull()
		}
		expect(
			await difference(
				(h) =>
					exemplarOverlay(h, { plot: timeOnly, dots, onSelect: () => Chart.Message.LeftChart() }),
				(h) =>
					ExemplarOverlay(h, { plot: timeOnly, dots, onSelect: () => Chart.Message.LeftChart() }),
			),
		).toBeNull()
	})
})

describe("funnel chart parity", () => {
	const grouped = Arr.flatMap(funnelSampleData, (row) => [
		{ ...row, group: "web" },
		{ ...row, value: Math.round(row.value / 2), group: "ios" },
	])
	const many = Arr.map(Arr.range(1, 12), (n) => ({
		name: n === 4 ? "" : `Step ${n}`,
		value: 1000 - n * 50,
	}))
	const cases = [
		[{ data: funnelSampleData }, Chart.init()],
		[{ data: funnelSampleData, showStepPercent: true, unit: "duration_ms" }, sized(400, 300, focus("1"))],
		[
			{ data: funnelSampleData, showStepPercent: false, isSingleHue: true, className: "h-40" },
			sized(400, 90),
		],
		[{ data: grouped }, sized(400, 300, focus("2"), group("ios"))],
		[{ data: grouped, showStepPercent: true }, Chart.init()],
		[{ data: many }, sized(300, 160)],
		[{ data: [], className: "h-40" }, Chart.init()],
	] as const

	it("plain, step conversion, single hue, grouped with a hovered group, cut rows and no data", async () => {
		for (const [inputs, model] of cases) {
			expect(
				await difference(
					(h) => FoldkitFunnel.view(model, inputs, h),
					(h, onMessage) => FunnelChart(h, { model, onMessage, ...inputs }),
				),
			).toBeNull()
		}
	})
})

describe("funnel drop-off chart parity", () => {
	const grouped = Arr.flatMap(funnelSampleData, (row) => [
		{ ...row, group: "web" },
		{ ...row, value: Math.round(row.value / 2), group: "ios" },
	])
	const cases = [
		[{ data: funnelDropoffSampleData }, Chart.init()],
		[{ data: funnelDropoffSampleData }, sized(900, 300, focus("2"))],
		[{ data: funnelDropoffSampleData, unit: "count" }, sized(320, 300, focus("3"))],
		[
			{ data: funnelDropoffSampleData, showStepPercent: false, className: "h-60" },
			sized(170, 200, focus("1")),
		],
		[{ data: grouped }, sized(900, 300, focus("1"))],
		[{ data: [{ name: "Only", value: 10 }] }, Chart.init()],
		[{ data: [{ name: "Zero", value: 0 }], className: "h-40" }, Chart.init()],
	] as const

	it("plain, hovered with the card right and left, narrow pills, counts, cut columns, grouped and no data", async () => {
		for (const [inputs, model] of cases) {
			expect(
				await difference(
					(h) => FoldkitDropoff.view(model, inputs, h),
					(h, onMessage) => FunnelDropoffChart(h, { model, onMessage, ...inputs }),
				),
			).toBeNull()
		}
	})
})

describe("paths chart and tooltip parity", () => {
	const { nodes, links } = toGraph(pathsSampleData)
	const graph = layoutPaths(nodes, links, 900, 360, false)
	const ids = [...graph.nodes.keys()]
	const anchorId = ids[0] ?? ""
	const deepId = ids[ids.length - 1] ?? ""
	const before = Arr.map(pathsSampleData, (row) => ({ ...row }))

	it("unmeasured, measured, hovered on the anchor and a deep node, reversed, narrow and no data", async () => {
		const cases = [
			[{ data: pathsSampleData }, Chart.init()],
			[{ data: pathsSampleData, className: "h-80" }, sized(900, 360)],
			[{ data: pathsSampleData }, sized(900, 360, focus(anchorId))],
			[{ data: pathsSampleData }, sized(900, 360, focus(deepId))],
			[{ data: before, direction: "before" }, sized(900, 360, focus(deepId))],
			[{ data: pathsSampleData }, sized(320, 200)],
			[{ data: [] }, sized(900, 360)],
		] as const
		for (const [inputs, model] of cases) {
			expect(
				await difference(
					(h) => FoldkitPaths.view(model, inputs, h),
					(h, onMessage) => PathsChart(h, { model, onMessage, ...inputs }),
				),
			).toBeNull()
		}
	})

	it("the hover card on the anchor and on a later node, forward and reversed", async () => {
		const anchor = Option.getOrThrow(Arr.findFirst(nodes, (node) => node.column === 0))
		for (const id of [anchorId, deepId]) {
			const node = graph.nodes.get(id)
			if (node === undefined) throw new TypeError(`no node ${id}`)
			for (const reverse of [false, true]) {
				const inputs = { node, anchor, graph, links, width: 900, height: 360, reverse }
				expect(
					await difference(
						(h) => pathsTooltip(h, inputs),
						(h) => PathsTooltip(h, inputs),
					),
				).toBeNull()
			}
		}
	})
})
