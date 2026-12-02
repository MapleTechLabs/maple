import { overviewBenchRows } from "./tanstack/bench-data"
import { Option, Array as Arr } from "effect"
import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import * as Chart from "@maple/views/charts/chart"
import { bucketTooltipBody } from "@maple/views/charts/foldkit/bucket-tooltip"
import { ChartSpec } from "@maple/views/charts/chart-spec"
import { latencySeries } from "@maple/views/charts/fixed-metric-legend"
import { fixedMetricLegend } from "@maple/views/charts/foldkit/fixed-metric-legend"
import type { FixedMetricSeries } from "@maple/views/charts/fixed-metric-series"
import { plotFrame } from "@maple/views/charts/foldkit/plot-frame"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { ResolveThemeColors } from "@maple/views/charts/foldkit/theme-colors"
import { chartSkeleton } from "@maple/views/ui/chart-skeleton"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { isReady, type Message, type Model, toChart } from "./chart-bench"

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

type ChartInputs = Readonly<{ chartId: string; ariaLabel: string; spec: ChartSpec }>

/** The plot frame with the bucket tooltip. */
const chartView = Submodel.defineView<Chart.Model, Chart.Message, ChartInputs>((model, inputs, h) =>
	plotFrame(h, {
		chartId: inputs.chartId,
		spec: inputs.spec,
		ariaLabel: inputs.ariaLabel,
		className: CHART_CLASS,
		tooltipBody: (portal) =>
			Option.flatMap(model.tooltip, (tooltip) =>
				tooltip._tag === "Bucket"
					? Option.some(bucketTooltipBody(h, tooltip, portal))
					: Option.none(),
			),
	}),
)

const chart = (h: HtmlBuilder<Message>, model: Model, entry: (typeof CHARTS)[number]): Html =>
	model.themeColors === null || !isReady(model)
		? h.div([h.Class(CHART_CLASS)], [chartSkeleton(h, entry.kind === "Latency" ? "line" : "area")])
		: h.submodel({
				slotId: entry.id,
				model: model.charts[entry.id] ?? Chart.init(),
				view: chartView,
				viewInputs: {
					chartId: entry.id,
					ariaLabel: entry.ariaLabel,
					spec: ChartSpec.BenchOverview({
						chart: entry.kind,
						rows: BENCH_ROWS,
						colors: colorsOf(model.themeColors),
						gradientId: entry.gradientId,
						marginLeft: Y_AXIS_WIDTH,
					}),
				},
				toParentMessage: toChart(entry.id),
			})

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

const chartWithLegend = (h: HtmlBuilder<Message>, model: Model, entry: (typeof CHARTS)[number]): Html => {
	const series = model.themeColors === null ? [] : legendSeries(entry.kind, model.themeColors)
	return h.div(
		[h.Key(entry.id)],
		[
			// Every chart gets a title row; the legend sits on its right when there is more than one series.
			h.div(
				[h.Class("flex min-h-8 items-center justify-between gap-3 pb-1")],
				[
					eyebrow(h, { variant: "label", as: "h3" }, [entry.title]),
					...(series.length === 0 ? [] : [fixedMetricLegend(h, series)]),
				],
			),
			chart(h, model, entry),
		],
	)
}

export const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.div(
		[
			h.DataAttribute("testid", "tanstack-chart-bench"),
			h.DataAttribute("bench-renderer", "tanstack-canvas"),
			h.Class("min-h-screen bg-background p-6 text-foreground"),
			h.OnMount(ResolveThemeColors({ tokens: TOKENS })),
		],
		[
			h.div(
				[h.Class("grid grid-cols-1 gap-8")],
				Arr.map(CHARTS, (entry) => chartWithLegend(h, model, entry)),
			),
		],
	)
