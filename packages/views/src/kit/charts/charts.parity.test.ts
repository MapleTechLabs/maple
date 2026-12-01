// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Array as Arr, Option } from "effect"
import type { Html as FoldkitHtml, HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import * as Chart from "../../charts/chart"
import { ChartTooltip } from "../../charts/chart-spec"
import * as FoldkitHbar from "../../charts/hbar-chart"
import * as FoldkitHeatmap from "../../charts/heatmap-chart"
import { heatmapLegend } from "../../charts/heatmap-legend"
import * as FoldkitHistogram from "../../charts/histogram-chart"
import * as FoldkitInfra from "../../charts/infra-metric-chart"
import { linkedCursorOverlay } from "../../charts/linked-cursor"
import * as FoldkitPie from "../../charts/pie-chart"
import * as FoldkitPlotBox from "../../charts/plot-box-chart"
import { legendColumn, legendRow, type PlotLegendState, statsLegend } from "../../charts/plot-legend"
import {
	hbarSampleData,
	heatmapSampleData,
	histogramSampleData,
	pieSampleData,
} from "../../charts/series/sample-data"
import * as FoldkitSparkline from "../../charts/sparkline"
import { seriesDefinitionsOf } from "../../charts/timeseries"
import { type TimeseriesLegendInputs, timeseriesLegend } from "../../charts/timeseries-legend"
import { effectUiHtml, firstDifference, foldkitHtml } from "../../parity/render"
import { HbarChart } from "./HbarChart"
import { HeatmapChart } from "./HeatmapChart"
import { HeatmapLegend } from "./HeatmapLegend"
import { HistogramChart } from "./HistogramChart"
import { InfraMetricChart, MetricChart, TitledHeader } from "./InfraMetricChart"
import { LinkedCursorOverlay } from "./LinkedCursor"
import { PieChart } from "./PieChart"
import { PlotBoxChart } from "./PlotBoxChart"
import { LegendColumn, LegendRow, StatsLegend } from "./PlotLegend"
import { Sparkline } from "./Sparkline"
import { TimeseriesLegend } from "./TimeseriesLegend"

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
const tooltip = (value: ChartTooltip) =>
	Chart.Message.ChangedChartTooltip({ maybeTooltip: Option.some(value) })

describe("plot legend parity", () => {
	const series = [
		{ key: "api", label: "api", color: "#0a7" },
		{ key: "web", label: "web", color: "#a70", dashed: true, value: "12", secondary: "40%" },
	]
	const states: ReadonlyArray<PlotLegendState> = [
		{ series, highlighted: Option.none(), active: Option.none(), label: "Share" },
		{ series, highlighted: Option.some("api"), active: Option.none(), label: "Share" },
		{ series, highlighted: Option.some("api"), active: Option.some("web"), label: "Share" },
		{ series: [], highlighted: Option.none(), active: Option.none(), label: "Empty" },
	]

	it("row, column and stats legend in each hover and pin state", async () => {
		for (const state of states) {
			expect(
				await difference(
					(h) => legendRow(h, state, "justify-center"),
					(h, onMessage) => LegendRow(h, state, onMessage, "justify-center"),
				),
			).toBeNull()
			expect(
				await difference(
					(h) => legendColumn(h, state),
					(h, onMessage) => LegendColumn(h, state, onMessage),
				),
			).toBeNull()
			expect(
				await difference(
					(h) => h.div([], Option.toArray(statsLegend(h, state))),
					(h, onMessage) => h.div.children(Option.getOrUndefined(StatsLegend(h, state, onMessage))),
				),
			).toBeNull()
		}
	})
})

describe("timeseries legend parity", () => {
	const data = [
		{ bucket: "2024-01-01T00:00:00Z", api: 10, web: 0, idle: 0 },
		{ bucket: "2024-01-01T01:00:00Z", api: 14, web: 3, idle: 0 },
		{ bucket: "2024-01-01T02:00:00Z", api: 12, web: 5, idle: 0 },
	]
	const { definitions } = seriesDefinitionsOf(data)
	const series = [
		{
			key: "s1",
			label: "api",
			color: "#0a7",
			mark: { icon: "AnthropicIcon", className: "text-primary" },
		},
		{ key: "s2", label: "web", color: "#a70" },
		{ key: "s3", label: "idle", color: "#777" },
	] as const
	const base: TimeseriesLegendInputs = {
		series,
		data,
		definitions,
		unit: "duration_ms",
		rateBasis: "per_bucket",
		nowMs: Date.UTC(2025, 0, 1),
		legend: "visible",
		seriesStats: false,
	}
	const cases: ReadonlyArray<readonly [TimeseriesLegendInputs, Chart.Model]> = [
		[base, Chart.init()],
		[{ ...base, legend: "right" }, sized(400, 180)],
		[{ ...base, legend: "right", seriesStats: true }, sized(400, 180)],
		[
			{ ...base, seriesStats: true },
			fold(Chart.Message.ToggledLegendSeries({ key: "web", keys: ["api", "web", "idle"] })),
		],
		[{ ...base, legend: "hidden" }, Chart.init()],
		[{ ...base, series: [] }, Chart.init()],
	]

	it("compact and stats, below and beside, with a hidden series, and hidden", async () => {
		for (const [inputs, model] of cases) {
			expect(
				await difference(
					(h) => h.div([], [timeseriesLegend(h, model, inputs)]),
					(h, onMessage) => h.div.children(TimeseriesLegend(h, model, inputs, onMessage)),
				),
			).toBeNull()
		}
	})
})

describe("heatmap legend parity", () => {
	it("a span, a flat domain and a hovered value", async () => {
		for (const inputs of [
			{ domain: [0, 100], span: 100, hovered: null },
			{ domain: [5, 5], span: 0, hovered: null },
			{ domain: [1, 1000], span: 999, hovered: 250 },
		] as const) {
			const legend = {
				...inputs,
				scaleType: "linear",
				colorAt: (value: number) => `oklch(0.5 0.1 ${value})`,
				unit: "ms",
				insetLeft: 40,
				insetRight: 8,
			} as const
			expect(
				await difference(
					(h) => heatmapLegend(h, legend),
					(h) => HeatmapLegend(h, legend),
				),
			).toBeNull()
		}
	})
})

describe("histogram parity", () => {
	const theme = { "--chart-1": "#0a7" }
	const raw = Arr.map(Arr.range(1, 40), (index) => ({ latency: index * 3.5 }))
	const cases = [
		[{ chartId: "h1", data: histogramSampleData, theme }, Chart.init()],
		[
			{ chartId: "h1", data: histogramSampleData, theme, tooltip: "hidden", logScale: true },
			Chart.init(),
		],
		[
			{ chartId: "h2", data: raw, theme, unit: "duration_ms", bucketCount: 8, className: "h-40" },
			fold(tooltip(ChartTooltip.NumericBin({ x1: 3.5, x2: 20, value: 6 }))),
		],
		[
			{ chartId: "h3", data: histogramSampleData, theme },
			fold(tooltip(ChartTooltip.CategoricalBin({ name: "50-100", value: 41 }))),
		],
		[{ chartId: "h4", data: [], theme, className: "h-40" }, Chart.init()],
	] as const

	it("prebucketed and raw rows, each tooltip, and no data", async () => {
		for (const [inputs, model] of cases) {
			expect(
				await difference(
					(h) => FoldkitHistogram.view(model, inputs, h),
					(h, onMessage) => HistogramChart(h, { model, onMessage, ...inputs }),
				),
			).toBeNull()
		}
	})
})

describe("hbar parity", () => {
	const many = Arr.map(Arr.range(1, 14), (index) => ({ name: `op-${index}`, value: index * 10 }))
	const cases = [
		[{ data: hbarSampleData }, Chart.init()],
		[
			{ data: hbarSampleData, unit: "duration_ms", className: "h-48" },
			sized(300, 200, Chart.Message.EnteredLegendItem({ key: "1" })),
		],
		[{ data: [...many, { name: "", value: 3 }] }, sized(300, 120)],
		[{ data: [] }, Chart.init()],
	] as const

	it("unmeasured, measured with a hovered row, cut with the more strip, and no data", async () => {
		for (const [inputs, model] of cases) {
			expect(
				await difference(
					(h) => FoldkitHbar.view(model, inputs, h),
					(h, onMessage) => HbarChart(h, { model, onMessage, ...inputs }),
				),
			).toBeNull()
		}
	})
})

describe("pie parity", () => {
	const theme = { "--background": "#ffffff" }
	const plot = Chart.Message.RenderedPlot({
		plot: {
			x: 10,
			y: 10,
			width: 300,
			height: 200,
			domainStartMs: 0,
			domainEndMs: 0,
			rangeStart: 0,
			rangeEnd: 0,
		},
	})
	const slice = ChartTooltip.PieSlice({
		name: "api-gateway",
		value: 4820,
		fraction: 0.43,
		color: "#0a7",
		collapsedCount: 2,
	})
	const cases = [
		[{ chartId: "p1", data: pieSampleData, theme }, Chart.init()],
		[{ chartId: "p1", data: pieSampleData, theme, legend: "right", unit: "count" }, sized(670, 300)],
		[{ chartId: "p1", data: pieSampleData, theme, legend: "right" }, sized(200, 300)],
		[{ chartId: "p1", data: pieSampleData, theme, legend: "hidden", tooltip: "hidden" }, Chart.init()],
		[{ chartId: "p2", data: pieSampleData, theme, donut: true }, fold(plot, focus("api-gateway"))],
		[{ chartId: "p2", data: pieSampleData, theme, donut: true, innerRadius: 10 }, fold(plot)],
		[
			{ chartId: "p3", data: pieSampleData, theme, showLabels: true, showPercent: false },
			fold(tooltip(slice), Chart.Message.ClickedLegendItem({ key: "api-gateway" })),
		],
		[{ chartId: "p4", data: [], theme, className: "h-40" }, Chart.init()],
	] as const

	it("chips, side table, donut total, tooltip, pinned slice and no data", async () => {
		for (const [inputs, model] of cases) {
			expect(
				await difference(
					(h) => FoldkitPie.view(model, inputs, h),
					(h, onMessage) => PieChart(h, { model, onMessage, ...inputs }),
				),
			).toBeNull()
		}
	})
})

describe("heatmap parity", () => {
	const theme = { "--foreground": "#111" }
	const isoData = Arr.flatMap(Arr.range(0, 5), (hour) =>
		Arr.map(["a", "b"], (y) => ({
			x: `2024-01-01T0${hour}:00:00Z`,
			y,
			value: hour === 2 ? 0 : hour * 3,
		})),
	)
	const cases = [
		[{ chartId: "m1", data: heatmapSampleData, theme }, sized(600, 240)],
		[
			{
				chartId: "m1",
				data: heatmapSampleData,
				theme,
				unit: "count",
				colorScale: "viridis",
				scaleType: "log",
			},
			sized(
				600,
				240,
				focus("06:00\u000012:00"),
				tooltip(ChartTooltip.HeatmapSlot({ x: "06:00", y: "0-100ms", value: 78 })),
			),
		],
		[
			{
				chartId: "m2",
				data: isoData,
				theme,
				timeZone: "UTC",
				xDomain: Arr.map(Arr.range(0, 7), (hour) => `2024-01-01T0${hour}:00:00Z`),
			},
			sized(
				500,
				200,
				tooltip(ChartTooltip.HeatmapSlot({ x: "2024-01-01T01:00:00Z", y: "a", value: null })),
			),
		],
		[
			{ chartId: "m3", data: isoData, theme, yLabels: { a: "Alpha", b: "Beta" }, className: "h-60" },
			Chart.init(),
		],
		[{ chartId: "m4", data: [], theme, className: "h-40" }, Chart.init()],
	] as const

	it("labels, scales, a hovered cell, empty-column footnote, time columns and the empty grid", async () => {
		for (const [inputs, model] of cases) {
			expect(
				await difference(
					(h) => FoldkitHeatmap.view(model, inputs, h),
					(h, onMessage) => HeatmapChart(h, { model, onMessage, ...inputs }),
				),
			).toBeNull()
		}
	})
})

describe("infra metric parity", () => {
	const START = Date.UTC(2026, 11, 1, 12)
	const bucket = (index: number) => new Date(START + index * 60_000).toISOString()
	const rows = Arr.flatMap([0, 1, 2, 3], (index) => [
		{ bucket: bucket(index), attributeValue: "user", value: 0.2 + index / 10 },
		{ bucket: bucket(index), attributeValue: "system", value: 0.1 },
	])
	const options = { rows, unit: "percent", theme: {}, timeZone: "UTC" } as const
	const spec = FoldkitInfra.infraMetricSpec({ ...options, gradientPrefix: "cpu" })
	const bucketTip = tooltip(
		ChartTooltip.Bucket({
			heading: "12:01",
			rows: [{ label: "user", color: "#0a7", dashed: false, value: "30%" }],
		}),
	)

	it("a built spec: plain, linked and waiting with a tooltip, an overlay and a header, and empty", async () => {
		const cases = [
			[{ chartId: "i1", spec }, Chart.init()],
			[
				{
					chartId: "i1",
					spec,
					linkedChartId: "cpu",
					isWaiting: true,
					height: 160,
					className: "mt-2",
				},
				fold(bucketTip),
			],
			[{ chartId: "i1", spec: { ...spec, rows: [] }, height: 120 }, Chart.init()],
			[{ chartId: "i1", spec, plotAreaHeight: 180, reportPlot: true }, Chart.init()],
		] as const
		for (const [inputs, model] of cases) {
			expect(
				await difference(
					(h) => FoldkitInfra.view(model, inputs, h),
					(h, onMessage) => InfraMetricChart(h, { model, onMessage, ...inputs }),
				),
			).toBeNull()
		}
		expect(
			await difference(
				(h) =>
					FoldkitInfra.view(
						Chart.init(),
						{ chartId: "i2", spec, header: h.p([], ["CPU"]), overlay: h.span([], ["deploy"]) },
						h,
					),
				(h, onMessage) =>
					InfraMetricChart(h, {
						model: Chart.init(),
						onMessage,
						chartId: "i2",
						spec,
						header: h.p.children("CPU"),
						overlay: h.span.children("deploy"),
					}),
			),
		).toBeNull()
	})

	it("rows with a titled header that reads the series info", async () => {
		expect(
			await difference(
				(h) =>
					FoldkitInfra.metricView(
						Chart.init(),
						{
							...options,
							chartId: "i3",
							linkedChartId: "cpu",
							header: FoldkitInfra.titledHeader("CPU", (hh, info) =>
								hh.span([], [Arr.join(info.series, ",")]),
							),
						},
						h,
					),
				(h, onMessage) =>
					MetricChart(h, {
						...options,
						model: Chart.init(),
						onMessage,
						chartId: "i3",
						linkedChartId: "cpu",
						header: TitledHeader(h, "CPU", (info) => h.span.children(Arr.join(info.series, ","))),
					}),
			),
		).toBeNull()
	})
})

describe("plot box, sparkline and linked cursor overlay parity", () => {
	it("the plot box with and without a bucket tooltip", async () => {
		const spec = FoldkitInfra.infraMetricSpec({
			rows: [{ bucket: "2026-12-01T12:00:00Z", attributeValue: "", value: 1 }],
			unit: "count",
			theme: {},
			timeZone: "UTC",
			gradientPrefix: "box",
		})
		const inputs = { chartId: "b1", spec, ariaLabel: "Requests", height: 180 }
		for (const model of [
			Chart.init(),
			fold(tooltip(ChartTooltip.Bucket({ heading: "12:00", rows: [], total: "1" }))),
			fold(tooltip(ChartTooltip.CategoricalBin({ name: "x", value: 1 }))),
		]) {
			expect(
				await difference(
					(h) => FoldkitPlotBox.view(model, inputs, h),
					(h, onMessage) => PlotBoxChart(h, { model, onMessage, ...inputs }),
				),
			).toBeNull()
		}
	})

	it("a sparkline: values, empty, framed when empty, and each curve and fill option", async () => {
		for (const inputs of [
			{ chartId: "s", values: [1, 3, 2], color: "#0a7", revision: 1 },
			{ chartId: "s", values: [], color: "#0a7", revision: 1 },
			{
				chartId: "s",
				values: [],
				color: "#0a7",
				revision: 1,
				className: "h-6",
				isFramedWhenEmpty: true,
			},
			{
				chartId: "s",
				values: [4, 1],
				color: "var(--chart-2)",
				revision: 2,
				className: "h-8 w-24",
				curve: "monotone",
				fillOpacity: [0.5, 0.1],
				animatesEntrance: false,
			},
		] as const) {
			expect(
				await difference(
					(h) => FoldkitSparkline.view(Chart.init(), inputs, h),
					(h, onMessage) => Sparkline(h, { ...inputs, onMessage }),
				),
			).toBeNull()
		}
	})

	it("the linked cursor overlay", async () => {
		expect(
			await difference(
				(h) => linkedCursorOverlay(h, "latency"),
				(h) => LinkedCursorOverlay(h, "latency"),
			),
		).toBeNull()
	})
})
