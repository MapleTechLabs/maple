// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { exp, floor, sin } from "@maple/math"
import { Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ChartSpec } from "@maple/views/charts/chart-spec"
import { SERIES_FALLBACK_COLOR, seriesColorTokens, seriesDefinitionsOf } from "@maple/views/charts/timeseries"
import { BucketTooltipOf } from "@maple/views/kit/charts/BucketTooltip"
import * as Chart from "@maple/views/kit/charts/Chart"
import { ResolveThemeColors, resolveColor, ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { PlotFrame } from "@maple/views/kit/charts/PlotFrame"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, DateTime, Option, Schema, Array as Arr, Record as Rec } from "effect"
import { makeIsland } from "../../effect-island/island"
import { LinePreview, PlotLayer, RunClock, SCRIPT_MS } from "./live-script"

/**
 * A latency chart as a dashboard draws it: the query builder's line chart (`QueryBuilderArea`,
 * through the `area` host) over example percentiles. Time runs on, so the line glides to the left
 * a little every frame and the newest bucket is the in-flight one the chart dashes.
 */

const PERCENTILES = ["p50", "p95", "p99"] as const
type Percentile = (typeof PERCENTILES)[number]

const START_MS = Date.UTC(2026, 4, 3, 11, 0, 0)
const BUCKET_MS = 60_000
const WINDOW = 36
/** Script time a bucket takes to cross its own width. */
const MS_PER_BUCKET = 4200
/** Twenty frames a second is smooth for a line moving two pixels a second. */
const FRAME_MS = 50
const HEIGHT = 190
/** Above the highest p99 the example data reaches. */
const AXIS_TOP_MS = 700
const TOKENS = ["--border", "--background", "var(--chart-p50)", "var(--chart-p95)", "var(--chart-p99)"]

/**
 * The percentiles at minute `at`, whole or not: a calm service with a slow patch every 64 minutes.
 * Smooth in `at`, so sampling it a little later moves the line without changing its shape.
 */
const valuesAt = (at: number): Readonly<Record<Percentile, number>> => {
	const slow = exp(Num.divideUnsafe(-(Num.subtract(Num.remainder(at, 64), 40) ** 2), 30))
	const p50 = Num.sum(
		Num.sum(
			Num.sum(24, Num.multiply(3, sin(Num.divideUnsafe(at, 5)))),
			Num.multiply(1.5, sin(Num.increment(Num.divideUnsafe(at, 2.1)))),
		),
		Num.multiply(slow, 9),
	)
	const p95 = Num.sum(
		Num.sum(
			Num.sum(132, Num.multiply(14, sin(Num.increment(Num.divideUnsafe(at, 7))))),
			Num.multiply(8, sin(Num.divideUnsafe(at, 2.6))),
		),
		Num.multiply(slow, 150),
	)
	const p99 = Num.sum(
		Num.sum(Num.multiply(p95, 1.7), Num.multiply(12, sin(Num.sum(Num.divideUnsafe(at, 3.3), 2)))),
		Num.multiply(slow, 110),
	)
	return {
		p50: Num.divideUnsafe(Num.round(Num.multiply(p50, 10), 0), 10),
		p95: Num.divideUnsafe(Num.round(Num.multiply(p95, 10), 0), 10),
		p99: Num.divideUnsafe(Num.round(Num.multiply(p99, 10), 0), 10),
	}
}

/** The window once `minutes` of example time have passed. */
const rowsAt = (minutes: number) =>
	Arr.makeBy(WINDOW, (offset) => ({
		bucket: DateTime.formatIso(
			DateTime.makeUnsafe(Num.sum(START_MS, Num.multiply(Num.sum(minutes, offset), BUCKET_MS))),
		),
		...valuesAt(Num.sum(minutes, offset)),
	}))

/** Half a minute into the newest bucket: it is still filling. */
const nowAt = (minutes: number) =>
	Num.sum(
		Num.sum(START_MS, Num.multiply(Num.decrement(Num.sum(minutes, WINDOW)), BUCKET_MS)),
		Num.divideUnsafe(BUCKET_MS, 2),
	)

const LiveMetricsProps = Schema.Struct({})

const LiveMetricsModel = Schema.Struct({
	/** Minutes of example time that have passed since the frame started. */
	minutes: Schema.Number,
	chart: Chart.Model,
	/** Read off the page once the island runs; the server renders the plain lines. */
	themeColors: Schema.Option(ThemeColors),
	/** The chart has drawn; until then the plain lines hold the box. */
	isChartDrawn: Schema.Boolean,
})
type LiveMetricsModel = typeof LiveMetricsModel.Type

const LiveMetricsMessage = UiSchema.TaggedEnum({
	Ticked: { byMs: Schema.Number },
	ResolvedThemeColors: { colors: ThemeColors },
	GotChartMessage: { message: Chart.Message },
})
type LiveMetricsMessage = typeof LiveMetricsMessage.Type

type H = Html.H<LiveMetricsMessage>

const spec = (minutes: number, colors: ThemeColors): ChartSpec => {
	const data = rowsAt(minutes)
	const tokens = seriesColorTokens(seriesDefinitionsOf(data).definitions)
	return ChartSpec.QueryBuilderArea({
		data,
		colors: Rec.fromEntries(Arr.map([...tokens], ([key, token]) => [key, resolveColor(colors, token)])),
		hidden: [],
		fallbackColor: SERIES_FALLBACK_COLOR,
		chrome: {
			border: resolveColor(colors, "--border"),
			background: resolveColor(colors, "--background"),
		},
		unit: "duration_ms",
		timeZone: "UTC",
		nowMs: nowAt(minutes),
		containerWidth: 640,
		gradientPrefix: "landing-metrics",
		showTooltip: true,
		mark: "line",
		curve: "monotone",
		showPoints: false,
		// The slow patch's peak is always inside the axis, so the scale holds as the patch glides in and out.
		axis: { thresholds: [], logScale: false, softMin: 0, softMax: AXIS_TOP_MS, fitYAxisToData: false },
	})
}

const Preview = (h: H, minutes: number) => {
	const rows = rowsAt(minutes)
	return LinePreview(
		h,
		Arr.map(PERCENTILES, (key) => ({
			values: Arr.map(rows, (row) => row[key]),
			color: `var(--chart-${key})`,
		})),
		"absolute inset-0 h-full w-full pt-2 pb-[26px] pl-12 pr-2",
	)
}

const ChartPlot = (h: H, model: LiveMetricsModel) =>
	Option.match(model.themeColors, {
		onNone: () => [],
		onSome: (colors) => [
			PlotFrame(h, {
				chartId: "landing-metrics",
				host: "area",
				spec: spec(model.minutes, colors),
				ariaLabel: "Request latency percentiles for checkout-api over the last 36 minutes",
				className: "h-full",
				onMessage: (message) => LiveMetricsMessage.GotChartMessage({ message }),
				tooltipBody: BucketTooltipOf(h, model.chart.tooltip),
			}),
		],
	})

/** The newest complete minute, one figure per percentile: they change when a minute closes, not every frame. */
const Figures = (h: H, minutes: number) => {
	const latest = valuesAt(Num.subtract(Num.sum(floor(minutes), WINDOW), 2))
	return h.div.class("mb-3 flex gap-x-5 whitespace-nowrap").children(
		Arr.map(PERCENTILES, (key) =>
			h.div
				.class("flex items-baseline gap-2")
				.key(key)
				.children(
					h.span
						.class("inline-block size-2 self-center rounded-[2px]")
						.attr("style", styleText({ "background-color": `var(--chart-${key})` })),
					h.span.class("text-fg-muted text-xs").children(key),
					h.span
						.class("text-fg text-sm font-medium tabular-nums")
						.children(`${Num.round(latest[key], 0)} ms`),
				),
		),
	)
}

const LiveMetricsRoot = Html.component({
	name: "LiveMetrics",
	props: LiveMetricsProps,
	model: LiveMetricsModel,
	message: LiveMetricsMessage,
}).make({
	init: () => ({ minutes: 0, chart: Chart.init(), themeColors: Option.none(), isChartDrawn: false }),
	update: {
		Ticked: ($, { byMs }) =>
			$.evolve({ minutes: (minutes) => Num.sum(minutes, Num.divideUnsafe(byMs, MS_PER_BUCKET)) }),
		ResolvedThemeColors: ($, { colors }) => $.evolve({ themeColors: Option.some(colors) }),
		GotChartMessage: ($, { message }) =>
			$.evolve({
				chart: Chart.update($.model.chart, message),
				isChartDrawn: (isDrawn) => isDrawn || message._tag === "CompletedMountChart",
			}),
	},
	view: (h, model) =>
		h.div.class("live-frame").children(
			h.div
				.class("live-frame__head")
				.children(
					h.span("metrics · http.server.request.duration"),
					h.span.class("live-frame__live").children(h.span.class("live-frame__live-dot"), "DEMO"),
				),
			h.div
				.class("px-4 pt-3.5 pb-4")
				.onMount(
					RunClock({ everyMs: FRAME_MS, forMs: SCRIPT_MS }).pipe(
						Mount.map((byMs) => LiveMetricsMessage.Ticked({ byMs })),
					),
				)
				.children(
					Figures(h, model.minutes),
					h.div
						.class("relative w-full")
						.attr("style", styleText({ height: `${HEIGHT}px` }))
						.onMount(
							ResolveThemeColors({ tokens: TOKENS }).pipe(
								Mount.map(({ colors }) => LiveMetricsMessage.ResolvedThemeColors({ colors })),
							),
						)
						.children(
							model.isChartDrawn ? null : Preview(h, model.minutes),
							PlotLayer(h, model.isChartDrawn, ChartPlot(h, model)),
						),
				),
			h.div
				.class(
					"border-border bg-bg-elevated text-fg-muted flex justify-between gap-4 border-t px-3.5 py-2.5 text-[10px] uppercase tracking-caption",
				)
				.children(h.span("checkout-api · 1m buckets"), h.span("same spans as the trace view")),
		),
})

export const LiveMetrics = makeIsland({ component: LiveMetricsRoot, Props: LiveMetricsProps })
