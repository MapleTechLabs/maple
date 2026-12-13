// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ChartSpec } from "@maple/views/charts/chart-spec"
import { BucketTooltipOf } from "@maple/views/kit/charts/BucketTooltip"
import * as Chart from "@maple/views/kit/charts/Chart"
import { ResolveThemeColors, resolveColor, ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { PlotFrame } from "@maple/views/kit/charts/PlotFrame"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, Effect, Option, Schema, Array as Arr, Record as Rec } from "effect"
import { makeIsland } from "../../effect-island/island"
import { formatNumber, stubBuckets, totalCount } from "./live-logs-volume-data"

/**
 * The /logs severity histogram over the stub buckets, drawn by the dashboard's `LogsVolume`
 * definition through the `logs-volume` host, which carries only that definition.
 */

/** Bottom to top. */
const STACK_ORDER = ["DEBUG", "INFO", "WARN", "ERROR"] as const

const SEVERITY_TOKENS = {
	DEBUG: "--severity-debug",
	INFO: "--severity-info",
	WARN: "--severity-warn",
	ERROR: "--severity-error",
} as const satisfies Record<(typeof STACK_ORDER)[number], string>
const THEME_TOKENS = [...Rec.values(SEVERITY_TOKENS), "--border"]

const HEIGHT = 140

const buckets = Arr.map(stubBuckets, ({ bucket, ...counts }) => ({ bucket, counts }))
const total = totalCount(stubBuckets)

const LiveLogsVolumeChartProps = Schema.Struct({})

const LiveLogsVolumeChartModel = Schema.Struct({
	chart: Chart.Model,
	/** Read off the page once the island runs; the server renders the empty plot box. */
	themeColors: Schema.Option(ThemeColors),
	/** The viewer's zone, which the axis ticks and tooltip heading follow. */
	timeZone: Schema.Option(Schema.String),
	/** The chart has drawn; until then the static preview holds the box. */
	isChartDrawn: Schema.Boolean,
})
type LiveLogsVolumeChartModel = typeof LiveLogsVolumeChartModel.Type

const LiveLogsVolumeChartMessage = UiSchema.TaggedEnum({
	ResolvedThemeColors: { colors: ThemeColors },
	CompletedReadViewerTimeZone: { timeZone: Schema.String },
	GotChartMessage: { message: Chart.Message },
})
type LiveLogsVolumeChartMessage = typeof LiveLogsVolumeChartMessage.Type

type H = Html.H<LiveLogsVolumeChartMessage>

/** The browser's time zone, as the old chart's `toLocaleTimeString` ticks used. */
const ReadViewerTimeZone = Mount.make("ReadViewerTimeZone", {}, () =>
	Effect.sync(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
)

const spec = (colors: ThemeColors, timeZone: string): ChartSpec =>
	ChartSpec.LogsVolume({
		buckets,
		seriesKeys: [...STACK_ORDER],
		colors: Rec.fromEntries(
			Arr.map(STACK_ORDER, (key) => [key, resolveColor(colors, SEVERITY_TOKENS[key])]),
		),
		border: resolveColor(colors, "--border"),
		selection: null,
		isSelecting: false,
		timeZone,
	})

const stackedMax = Num.ReducerMax.combineAll([
	1,
	...Arr.map(stubBuckets, (bucket) => Arr.reduce(STACK_ORDER, 0, (sum, key) => Num.sum(sum, bucket[key]))),
])

/**
 * The stub buckets as plain stacked columns, inset like the chart's plot area: what the server
 * renders and what shows until the chart has drawn over it.
 */
const Preview = (h: H) =>
	h.div
		.class("absolute inset-0 flex items-end gap-px pt-1 pb-[22px] pl-10")
		.attr("aria-hidden", "true")
		.children(
			Arr.map(stubBuckets, (bucket) =>
				h.div
					.class("flex h-full min-w-0 flex-1 flex-col-reverse")
					.key(bucket.bucket)
					.children(
						Arr.map(STACK_ORDER, (key) =>
							h.div.attr(
								"style",
								styleText({
									height: `${Num.multiply(Num.divideUnsafe(bucket[key], stackedMax), 100)}%`,
									"background-color": `var(${SEVERITY_TOKENS[key]})`,
								}),
							),
						),
					),
			),
		)

const ChartPlot = (h: H, model: LiveLogsVolumeChartModel) =>
	Option.match(Option.all({ colors: model.themeColors, timeZone: model.timeZone }), {
		onNone: () => [],
		onSome: ({ colors, timeZone }) => [
			PlotFrame(h, {
				chartId: "landing-logs-volume",
				host: "logs-volume",
				spec: spec(colors, timeZone),
				ariaLabel: "Log volume by severity",
				className: "h-full",
				onMessage: (message) => LiveLogsVolumeChartMessage.GotChartMessage({ message }),
				tooltipBody: BucketTooltipOf(h, model.chart.tooltip),
			}),
		],
	})

const ChartBox = (h: H, model: LiveLogsVolumeChartModel) =>
	h.div
		.class("relative w-full")
		.attr("style", styleText({ height: `${HEIGHT}px` }))
		.onMount(
			ResolveThemeColors({ tokens: THEME_TOKENS }).pipe(
				Mount.map(({ colors }) => LiveLogsVolumeChartMessage.ResolvedThemeColors({ colors })),
			),
		)
		.children(model.isChartDrawn ? null : Preview(h), ChartPlot(h, model))

const LiveLogsVolumeChartRoot = Html.component({
	name: "LiveLogsVolumeChart",
	props: LiveLogsVolumeChartProps,
	model: LiveLogsVolumeChartModel,
	message: LiveLogsVolumeChartMessage,
}).make({
	init: () => ({
		chart: Chart.init(),
		themeColors: Option.none(),
		timeZone: Option.none(),
		isChartDrawn: false,
	}),
	update: {
		ResolvedThemeColors: ($, { colors }) => $.evolve({ themeColors: Option.some(colors) }),
		CompletedReadViewerTimeZone: ($, { timeZone }) => $.evolve({ timeZone: Option.some(timeZone) }),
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
					h.span("logs · volume · last 5h"),
					h.span.class("live-frame__live").children(h.span.class("live-frame__live-dot"), "DEMO"),
				),
			h.div
				.class("px-4 pt-3 pb-4")
				.onMount(
					ReadViewerTimeZone().pipe(
						Mount.map((timeZone) =>
							LiveLogsVolumeChartMessage.CompletedReadViewerTimeZone({ timeZone }),
						),
					),
				)
				.children(
					h.div
						.class("mb-2 flex items-baseline gap-2")
						.children(
							h.span
								.class("text-fg text-sm font-medium tabular-nums")
								.children(`${formatNumber(total)} logs`),
							h.span.class("text-fg-muted text-xs").children("in selected range"),
						),
					ChartBox(h, model),
				),
			h.div
				.class(
					"border-border bg-bg-elevated text-fg-muted flex justify-between border-t px-3.5 py-2.5 text-[10px] uppercase tracking-caption",
				)
				.children(
					h.span("4 severities · 60 buckets · 5m each"),
					h.span("warn cluster 11:10–11:40 · error blip 11:50"),
				),
		),
})

export const LiveLogsVolumeChart = makeIsland({
	component: LiveLogsVolumeChartRoot,
	Props: LiveLogsVolumeChartProps,
})
