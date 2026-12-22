/**
 * The volume strip (Effect UI), as `./view-volume`: log counts per bucket and severity over the
 * window, its total and legend, and with `canSelectRange` a drag across the bars that asks the
 * host for that window (`ChoseTimeRange`).
 */
import { Mount, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { SEVERITY_COLORS } from "@maple/ui/lib/severity"
import { buildBucketTimeline, computeBucketSeconds } from "@maple/web-data/warehouse/timeseries-utils"
import { Number as Num, Array as Arr, Option, Record as Rec, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ChartTooltip, type ChartSpec } from "../../charts/chart-spec"
import { resolveColor, ThemeColors } from "../../charts/theme-colors"
import { type LoadFailure, toLoadFailure } from "../../data/load-failure"
import { ChartError, ChartLoading } from "../../kit/ChartState"
import { HStack } from "../../kit/Stack"
import { Swatch } from "../../kit/Swatch"
import { Typography } from "../../kit/Typography"
import { styleText } from "../../kit/style-text"
import type { LogVolumeBucket } from "../log-source"
import { ReadLogVolume, RefreshLogs } from "../queries"
import { brushRange, HISTOGRAM_TARGET_POINTS, volumeSeriesKeys, volumeTotal } from "./derive"
import { ExplorerInput, volumeArgs } from "./input"
import { type LogsWindow, VolumeBrush } from "./model"
import * as Chart from "../../kit/charts/Chart"
import { ResolveThemeColors } from "../../kit/charts/ChartEnv"
import { BucketTooltipBody } from "../../kit/charts/BucketTooltip"
import { PlotFrame } from "../../kit/charts/PlotFrame"

/** The strip is a scrubber above the list, not a chart in its own right. */
export const LOGS_VOLUME_CHART_HEIGHT = 120

const FALLBACK_SEVERITY_TOKEN = "var(--color-muted-foreground)"

/** The custom properties the plot reads: every severity colour plus the chrome border. */
export const VOLUME_THEME_TOKENS = [
	...new Set([...Rec.values(SEVERITY_COLORS), FALLBACK_SEVERITY_TOKEN, "--border"]),
]

const severityToken = (key: string) => SEVERITY_COLORS[Str.toUpperCase(key)] ?? FALLBACK_SEVERITY_TOKEN

export const LogsVolumeProps = Schema.Struct({
	...ExplorerInput.fields,
	/** A drag across the bars asks the host for that window; off where windows are presets. */
	canSelectRange: Schema.Boolean,
})
export type LogsVolumeProps = typeof LogsVolumeProps.Type

export const LogsVolumeModel = Schema.Struct({
	themeColors: Schema.NullOr(ThemeColors),
	/** The bucket under the pointer, as the chart reports it. */
	activeKey: Schema.NullOr(Schema.String),
	tooltip: Schema.Option(ChartTooltip),
	brush: VolumeBrush,
})
export type LogsVolumeModel = typeof LogsVolumeModel.Type

export const LogsVolumeMessage = UiSchema.TaggedEnum({
	ResolvedThemeColors: { colors: ThemeColors },
	/** The chart's reports; the strip keeps its focus (the brush) and its tooltip. */
	GotChart: { message: Chart.Message },
	PressedVolumeChart: {},
	ReleasedVolumeChart: {},
	LeftVolumeChart: {},
	ClickedRetryVolume: {},
})
export type LogsVolumeMessage = typeof LogsVolumeMessage.Type

export const LogsVolumeEvents = UiSchema.TaggedEnum({
	ChoseTimeRange: { startTime: Schema.String, endTime: Schema.String },
})
export type LogsVolumeEvents = typeof LogsVolumeEvents.Type

const NO_BRUSH = { left: null, right: null, isSelecting: false }

const volumeSpec = (
	buckets: ReadonlyArray<LogVolumeBucket>,
	theme: ThemeColors,
	timeZone: string,
	brush: VolumeBrush,
): ChartSpec => {
	const seriesKeys = volumeSeriesKeys(buckets)
	return {
		_tag: "LogsVolume",
		buckets,
		seriesKeys,
		colors: Rec.fromEntries(Arr.map(seriesKeys, (key) => [key, resolveColor(theme, severityToken(key))])),
		border: resolveColor(theme, "--border"),
		selection:
			brush.left !== null && brush.right !== null ? { left: brush.left, right: brush.right } : null,
		isSelecting: brush.isSelecting,
		timeZone,
	}
}

/**
 * A window with no logs still draws the plot: zero buckets across it give the chart its own
 * gutter, zero line and clock ticks. The header's "0 logs" is the message; nothing fakes data.
 */
const emptyBuckets = (window: LogsWindow): ReadonlyArray<LogVolumeBucket> =>
	Arr.map(
		buildBucketTimeline(
			window.startTime,
			window.endTime,
			computeBucketSeconds(window.startTime, window.endTime, HISTOGRAM_TARGET_POINTS),
		),
		(bucket) => ({ bucket, counts: {} }),
	)

/** Each severity's total over the window, in the order the bars stack. */
const severityTotals = (buckets: ReadonlyArray<LogVolumeBucket>) =>
	Arr.map(volumeSeriesKeys(buckets), (severity) => ({
		severity,
		count: Arr.reduce(buckets, 0, (sum, bucket) => Num.sum(sum, bucket.counts[severity] ?? 0)),
	}))

type H = Html.H<LogsVolumeMessage>

/** The header's line box, held while the strip loads or fails so the page does not jump. */
const HeaderPlaceholder = (h: H) => h.div.attrs({ "aria-hidden": "true", class: "mb-2 h-5" })

/** The total, and the legend: each severity's swatch and count, so the colours read without a hover. */
const Header = (h: H, buckets: ReadonlyArray<LogVolumeBucket>, total: number) =>
	HStack(h, {
		gap: "4",
		align: "baseline",
		justify: "between",
		wrap: true,
		className: "mb-2 gap-y-1.5",
	}).children(
		HStack(h, { gap: "2", align: "baseline" }).children(
			Typography(h, { size: "sm", weight: "medium", numeric: true }).children(
				formatNumber(total),
				" logs",
			),
			Typography(h, { size: "xs", tone: "muted" }).children("in this window"),
		),
		HStack(h, { as: "ul", gap: "3", wrap: true, className: "gap-y-1" })
			.attr("aria-label", "Logs by severity")
			.children(
				Arr.map(severityTotals(buckets), ({ severity, count }) =>
					HStack(h, { as: "li", gap: "1.5", align: "center" }).children(
						Swatch(h, {
							color: severityToken(severity),
							ariaHidden: true,
							className: "size-1.5 rounded-dot",
						}),
						Typography(h, { size: "2xs", tone: "muted", className: "uppercase" }).children(
							severity,
						),
						Typography(h, { size: "2xs", numeric: true }).children(formatNumber(count)),
					),
				),
			),
	)

const Plot = (
	h: H,
	model: LogsVolumeModel,
	props: LogsVolumeProps,
	buckets: ReadonlyArray<LogVolumeBucket>,
) => {
	const isEmpty = volumeTotal(buckets) === 0
	const style = styleText({ height: `${LOGS_VOLUME_CHART_HEIGHT}px` })
	if (model.themeColors === null) return h.div.attr("style", style)
	const box = h.div.attrs({
		style,
		class: props.canSelectRange && !isEmpty ? "w-full cursor-crosshair select-none" : "w-full",
	})
	const plot = PlotFrame(h, {
		chartId: "logs-volume",
		spec: volumeSpec(
			isEmpty && props.window !== null ? emptyBuckets(props.window) : buckets,
			model.themeColors,
			props.timeZone,
			model.brush,
		),
		ariaLabel: "Log volume by severity",
		renderer: "canvas",
		className: "h-full w-full",
		onMessage: (message) => LogsVolumeMessage.GotChart({ message }),
		tooltipBody: Option.flatMap(
			model.tooltip,
			(tooltip): Option.Option<View.Content<LogsVolumeMessage>> =>
				tooltip._tag === "Bucket" ? Option.some(BucketTooltipBody(h, tooltip)) : Option.none(),
		),
	})
	return (
		props.canSelectRange && !isEmpty
			? box
					.on("pointerdown", LogsVolumeMessage.PressedVolumeChart())
					.on("pointerup", LogsVolumeMessage.ReleasedVolumeChart())
					.on("pointerleave", LogsVolumeMessage.LeftVolumeChart())
			: box
	).children(plot)
}

export type LogsVolumeQueries = Readonly<{
	volume: AsyncResult.AsyncResult<ReadonlyArray<LogVolumeBucket>, LoadFailure>
}>

const FailedVolume = (h: H, failure: LoadFailure) =>
	h.div.children(
		HeaderPlaceholder(h),
		ChartError(h, {
			failure,
			title: "Couldn't load log volume",
			onRetry: LogsVolumeMessage.ClickedRetryVolume(),
			height: LOGS_VOLUME_CHART_HEIGHT,
		}),
	)

/** The strip for a Model, props and its read: the component's view. */
export const LogsVolumeBody = (
	h: H,
	model: LogsVolumeModel,
	props: LogsVolumeProps,
	queries: LogsVolumeQueries,
) =>
	h.div
		.onMount(
			ResolveThemeColors({ tokens: VOLUME_THEME_TOKENS }).pipe(
				Mount.map(({ colors }) => LogsVolumeMessage.ResolvedThemeColors({ colors })),
			),
		)
		.children(
			AsyncResult.matchWithError(queries.volume, {
				onInitial: () =>
					h.div.children(
						HeaderPlaceholder(h),
						ChartLoading(h, { variant: "bar", height: LOGS_VOLUME_CHART_HEIGHT }),
					),
				onError: (failure) => FailedVolume(h, failure),
				onDefect: (defect) => FailedVolume(h, toLoadFailure(defect)),
				onSuccess: ({ value: buckets, waiting }) => {
					const root = h.div.class(refreshingClass(waiting))
					return (waiting ? root.attr("aria-busy", "true") : root).children(
						Header(h, buckets, volumeTotal(buckets)),
						Plot(h, model, props, buckets),
					)
				},
			}),
		)

export const initialVolumeModel: LogsVolumeModel = {
	themeColors: null,
	activeKey: null,
	tooltip: Option.none(),
	brush: NO_BRUSH,
}

export const LogsVolume = Html.component({
	name: "LogsVolume",
	props: LogsVolumeProps,
	model: LogsVolumeModel,
	message: LogsVolumeMessage,
	events: LogsVolumeEvents,
	queries: { volume: { query: ReadLogVolume, args: ({ props }) => volumeArgs(props) } },
}).make({
	init: () => initialVolumeModel,
	update: {
		ResolvedThemeColors: ($, { colors }) => $.evolve({ themeColors: colors }),
		GotChart: ($, { message }) => {
			if (message._tag === "ChangedChartTooltip") return $.evolve({ tooltip: message.maybeTooltip })
			if (message._tag !== "ChangedChartFocus") return $.model
			const hovered = Option.getOrNull(message.maybeKey)
			return $.evolve({
				activeKey: hovered,
				brush: (brush) =>
					brush.isSelecting && hovered !== null ? { ...brush, right: hovered } : brush,
			})
		},
		PressedVolumeChart: ($) =>
			$.model.activeKey === null
				? $.model
				: $.evolve({ brush: { left: $.model.activeKey, right: null, isSelecting: true } }),
		ReleasedVolumeChart: ($) => {
			const { left, right, isSelecting } = $.model.brush
			const buckets = AsyncResult.isSuccess($.queries.volume) ? $.queries.volume.value : []
			const range = isSelecting && left !== null ? brushRange(left, right ?? left, buckets) : undefined
			const cleared = $.evolve({ brush: NO_BRUSH })
			return range === undefined ? cleared : cleared.emit(LogsVolumeEvents.ChoseTimeRange(range))
		},
		LeftVolumeChart: ($) => ($.model.brush.isSelecting ? $.evolve({ brush: NO_BRUSH }) : $.model),
		ClickedRetryVolume: ($) => $.run(RefreshLogs.make({})),
	},
	view: (h, model) => LogsVolumeBody(h, model, h.props, h.queries),
})
