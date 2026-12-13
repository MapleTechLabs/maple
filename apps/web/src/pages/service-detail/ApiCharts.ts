// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { parseBucketMs } from "@maple/ui/lib/format"
import { ChartSpec, specCache } from "@maple/views/charts/chart-spec"
import { LATENCY_SERIES } from "@maple/views/charts/fixed-metric-series"
import { stackedBreakdown } from "@maple/views/charts/stacked-breakdown-chart"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { BucketTooltipOf } from "@maple/views/kit/charts/BucketTooltip"
import * as Chart from "@maple/views/kit/charts/Chart"
import { FixedMetricChart } from "@maple/views/kit/charts/FixedMetricChart"
import { PlotFrame } from "@maple/views/kit/charts/PlotFrame"
import { Sparkline } from "@maple/views/kit/charts/Sparkline"
import { DateTime, Array as Arr, Record as Rec } from "effect"
import type { ApiBucket } from "./data"
import { bucketAxis, perBuckets, responseRows, type StatusClass, type WindowMs } from "./derive-api"

// The API tab's charts: the responses-by-status stack, the latency lines and the sparklines.

/** The status classes' colours; 2xx stays calm, 4xx is the warning hue, 5xx the error one. */
export const STATUS_COLORS = {
	"2xx": "var(--severity-info)",
	"4xx": "var(--warning)",
	"5xx": "var(--severity-error)",
	unknown: "var(--muted-foreground)",
} as const satisfies Record<StatusClass, string>

const STACK_ORDER = ["5xx", "4xx", "2xx", "unknown"] as const

export const SPARK_TOKENS = {
	requests: "--chart-throughput",
	client: "--warning",
	server: "--severity-error",
	latency: "--chart-p95",
	bytes: "--chart-5",
	// A failure-class spark with nothing in it draws neutral; red is for real failures.
	quiet: "--muted-foreground",
} as const

/** Every token the API tab paints on canvas. */
export const API_THEME_TOKENS = [
	...Rec.values(SPARK_TOKENS),
	"--severity-info",
	"--muted-foreground",
	...Arr.map(LATENCY_SERIES, (series) => series.token),
	"--border",
	"--background",
]

export type ChartContext = Readonly<{ theme: ThemeColors; timeZone: string; nowMs: number }>

const EMPTY_CHART = Chart.init()

const responseRowsOf = perBuckets(responseRows)

/** The stacked 2xx/4xx/5xx request rate, with an optional overlay (deploy markers) over the plot. */
export const StatusChart = <M>(
	h: Html.H<M>,
	options: Readonly<{
		chartId: string
		chart: Chart.Model | undefined
		buckets: ReadonlyArray<ApiBucket>
		bucketSeconds: number
		window: WindowMs
		context: ChartContext
		className: string
		overlay?: View.Content<M> | undefined
		/** Room above the plot for marker labels. */
		marginTop?: number | undefined
		/** The chart reports its plot so the caller can lay markers over it. */
		reportPlot?: boolean | undefined
		onMessage: (message: Chart.Message) => M
	}>,
) => {
	const built = stackedBreakdown({
		rows: responseRowsOf(options.buckets, options.bucketSeconds, options.window),
		colors: STATUS_COLORS,
		// Paint order is bottom up: errors sit on the axis where a small band stays visible.
		order: STACK_ORDER,
		theme: options.context.theme,
		timeZone: options.context.timeZone,
		gradientPrefix: options.chartId,
		marginTop: options.marginTop,
	})
	const model = options.chart ?? EMPTY_CHART
	return PlotFrame(h, {
		chartId: options.chartId,
		spec: built.spec,
		ariaLabel: "Responses by status",
		className: options.className,
		overlay: options.overlay,
		reportPlot: options.reportPlot ?? false,
		onMessage: options.onMessage,
		tooltipBody: BucketTooltipOf(h, model.tooltip),
	})
}

/** Latency rows on the window's axis; a bucket without requests has no latency, so it is a gap. */
const latencyRowsOf = perBuckets(
	(buckets: ReadonlyArray<ApiBucket>, bucketSeconds: number, window: WindowMs) => {
		const byTime = new Map(
			Arr.flatMap(buckets, (bucket) => {
				const ms = parseBucketMs(bucket.bucket)
				return ms === null ? [] : [[ms, bucket] as const]
			}),
		)
		return Arr.map(bucketAxis(buckets, bucketSeconds, window), (ms) => {
			const bucket = byTime.get(ms)
			return {
				bucket: DateTime.formatIso(DateTime.makeUnsafe(ms)),
				p50LatencyMs: bucket?.p50DurationMs ?? null,
				p95LatencyMs: bucket?.p95DurationMs ?? null,
				p99LatencyMs: bucket?.p99DurationMs ?? null,
			}
		})
	},
)

const latencySpec = specCache(
	(
		rows: ReturnType<typeof latencyRowsOf>,
		rest: Omit<Parameters<typeof ChartSpec.FixedMetric>[0], "rows">,
	) => ChartSpec.FixedMetric({ ...rest, rows }),
)

/** One endpoint's p50/p95/p99 over the window, on the service page's latency chart. */
export const LatencyChart = <M>(
	h: Html.H<M>,
	options: Readonly<{
		chartId: string
		chart: Chart.Model | undefined
		buckets: ReadonlyArray<ApiBucket>
		bucketSeconds: number
		window: WindowMs
		context: ChartContext
		className: string
		onMessage: (message: Chart.Message) => M
	}>,
) =>
	FixedMetricChart(h, {
		model: options.chart ?? EMPTY_CHART,
		onMessage: options.onMessage,
		chartId: options.chartId,
		ariaLabel: "Latency percentiles",
		className: options.className,
		spec: latencySpec(latencyRowsOf(options.buckets, options.bucketSeconds, options.window), {
			chart: "Latency",
			colors: {
				border: resolveColor(options.context.theme, "--border"),
				background: resolveColor(options.context.theme, "--background"),
				...Rec.fromEntries(
					Arr.map(LATENCY_SERIES, (series) => [
						series.key,
						resolveColor(options.context.theme, series.token),
					]),
				),
			},
			perSecond: false,
			timeZone: options.context.timeZone,
			nowMs: options.context.nowMs,
			gradientPrefix: options.chartId,
			showTooltip: true,
		}),
	})

/** A line sparkline in the tile or row colour; canvas, so the colour is resolved here. */
export const ApiSparkline = <M>(
	h: Html.H<M>,
	options: Readonly<{
		chartId: string
		values: ReadonlyArray<number>
		token: string
		theme: ThemeColors
		className: string
		onMessage: (message: Chart.Message) => M
	}>,
) =>
	Sparkline(h, {
		chartId: options.chartId,
		values: options.values,
		color: resolveColor(options.theme, options.token),
		className: options.className,
		revision: 0,
		fillOpacity: [0.18, 0],
		onMessage: options.onMessage,
	})
