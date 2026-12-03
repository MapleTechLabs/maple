// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { overviewBenchRows } from "./tanstack/bench-data"
import { Array as Arr } from "effect"
import { ChartSpec } from "@maple/views/charts/chart-spec"
import { latencySeries } from "@maple/views/charts/fixed-metric-legend"
import type { FixedMetricSeries } from "@maple/views/charts/fixed-metric-series"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { BucketTooltipOf } from "@maple/views/kit/charts/BucketTooltip"
import { PlotFrame } from "@maple/views/kit/charts/PlotFrame"
import { FixedMetricLegend } from "@maple/views/kit/charts/FixedMetricLegend"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { HStack } from "@maple/views/kit/Stack"
import { type BenchMessage, type BenchState, defineChartBench } from "./chart-bench"

// `/lab/bench/tanstack`: the three `/` overview
// charts on the canvas renderer off identical rows, deliberately without the linked cursor.

const CHART_CLASS = "h-[220px] w-full"
/** One y-axis gutter for the column, wide enough for "800ms", so the time ticks line up. */
const Y_AXIS_WIDTH = 56
const TOKENS = [
	"--chart-throughput",
	"--chart-error",
	"--chart-p99",
	"--chart-p95",
	"--chart-p50",
	"--border",
	"--background",
]

type Kind = "Throughput" | "ErrorRate" | "Latency"

/** `overviewBenchRows` as chart rows (its index signature is `unknown`). */
const BENCH_ROWS = Arr.map(overviewBenchRows, (row) => ({
	bucket: row.bucket,
	throughput: row.throughput,
	errorRate: row.errorRate,
	p50LatencyMs: row.p50LatencyMs,
	p95LatencyMs: row.p95LatencyMs,
	p99LatencyMs: row.p99LatencyMs,
}))

const CHARTS: ReadonlyArray<
	Readonly<{ id: string; kind: Kind; title: string; ariaLabel: string; gradientId: string }>
> = [
	{
		id: "bench-throughput",
		kind: "Throughput",
		title: "Throughput",
		ariaLabel: "Request volume",
		gradientId: "benchThroughput",
	},
	{
		id: "bench-error-rate",
		kind: "ErrorRate",
		title: "Error rate",
		ariaLabel: "Error rate",
		gradientId: "benchErrorRate",
	},
	{
		id: "bench-latency",
		kind: "Latency",
		title: "Latency",
		ariaLabel: "Latency percentiles",
		gradientId: "benchLatency",
	},
]

const colorsOf = (theme: ThemeColors): Readonly<Record<string, string>> => ({
	throughput: resolveColor(theme, "--chart-throughput"),
	error: resolveColor(theme, "--chart-error"),
	p99: resolveColor(theme, "--chart-p99"),
	p95: resolveColor(theme, "--chart-p95"),
	p50: resolveColor(theme, "--chart-p50"),
	border: resolveColor(theme, "--border"),
	background: resolveColor(theme, "--background"),
})

type H = Html.H<BenchMessage>

const chart = (h: H, state: BenchState, entry: (typeof CHARTS)[number]) => {
	const theme = state.model.theme
	return theme === null || !state.isReady
		? h.div.class(CHART_CLASS).children(ChartSkeleton(h, entry.kind === "Latency" ? "line" : "area"))
		: PlotFrame(h, {
				chartId: entry.id,
				ariaLabel: entry.ariaLabel,
				className: CHART_CLASS,
				onMessage: state.chart(entry.id).onMessage,
				tooltipBody: BucketTooltipOf(h, state.chart(entry.id).model.tooltip),
				spec: ChartSpec.BenchOverview({
					chart: entry.kind,
					rows: BENCH_ROWS,
					colors: colorsOf(theme),
					gradientId: entry.gradientId,
					marginLeft: Y_AXIS_WIDTH,
				}),
			})
}

/** The swatch strip in a multi-series chart's header row; single-series charts need none. */
const legendSeries = (kind: Kind, theme: ThemeColors): ReadonlyArray<FixedMetricSeries> =>
	kind === "Latency"
		? latencySeries(theme)
		: kind === "Throughput"
			? [
					{
						key: "throughput",
						label: "Throughput (/s)",
						color: resolveColor(theme, "--chart-throughput"),
					},
					{
						key: "errors",
						label: "Errors (/s)",
						color: resolveColor(theme, "--chart-error"),
						dashed: true,
					},
				]
			: []

const chartWithLegend = (h: H, state: BenchState, entry: (typeof CHARTS)[number]) => {
	const theme = state.model.theme
	const series = theme === null ? [] : legendSeries(entry.kind, theme)
	return h.div.key(entry.id).children(
		// Every chart gets a title row; the legend sits on its right when there is more than one series.
		HStack(h, { gap: "3", justify: "between", className: "min-h-8 pb-1" }).children(
			Eyebrow(h, { variant: "label", as: "h3" }, [entry.title]),
			series.length === 0 ? null : FixedMetricLegend(h, series),
		),
		chart(h, state, entry),
	)
}

export const lab = defineChartBench("TanStack charts", {
	testId: "tanstack-chart-bench",
	tokens: TOKENS,
	attributes: { "data-bench-renderer": "tanstack-canvas" },
	body: (h, state) =>
		h.div
			.class("grid grid-cols-1 gap-8")
			.children(Arr.map(CHARTS, (entry) => chartWithLegend(h, state, entry))),
})
