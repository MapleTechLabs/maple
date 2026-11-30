import { refreshingClass } from "@maple/ui/lib/refreshing"
import { SEVERITY_COLORS, SEVERITY_ORDER } from "@maple/ui/lib/severity"
import { formatBucketLabel, formatNumber } from "@maple/ui/lib/format"
import { eyebrow } from "../../ui/eyebrow"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { computeBucketSeconds } from "@maple/web-data/warehouse/timeseries-utils"
import { Option, Array as Arr, Record as Rec, String as Str } from "effect"
import { AsyncData, Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import * as Chart from "../../charts/chart"
import type { ChartSpec } from "../../charts/chart-spec"
import { plotFrame } from "../../charts/plot-frame"
import { chartError, chartLoading } from "../../ui/chart-state"
import { ResolveThemeColors, resolveColor, type ThemeColors } from "../../charts/theme-colors"
import type { LogVolumeBucket } from "../log-source"
import { HISTOGRAM_TARGET_POINTS, volumeSeriesKeys, volumeTotal } from "./derive"
import { Message } from "./message"
import type { Model, VolumeBrush } from "./model"
import { bucketTooltipBody } from "../../charts/bucket-tooltip"
import { typography } from "../../ui/typography"
import { hstack, vstack } from "../../ui/stack"

/** The strip is a scrubber above the list, not a chart in its own right. */
export const LOGS_VOLUME_CHART_HEIGHT = 120

const FALLBACK_SEVERITY_TOKEN = "var(--color-muted-foreground)"

/** The custom properties the plot reads: every severity colour plus the chrome border. */
export const VOLUME_THEME_TOKENS = [
	...new Set([...Rec.values(SEVERITY_COLORS), FALLBACK_SEVERITY_TOKEN, "--border"]),
]

const severityToken = (key: string) => SEVERITY_COLORS[Str.toUpperCase(key)] ?? FALLBACK_SEVERITY_TOKEN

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

type PlotInputs = Readonly<{ spec: ChartSpec }>

const volumePlot = Submodel.defineView<Chart.Model, Chart.Message, PlotInputs>((model, inputs, h) =>
	plotFrame(h, {
		chartId: "logs-volume",
		spec: inputs.spec,
		ariaLabel: "Log volume by severity",
		className: "h-full w-full",
		tooltipBody: (portal) =>
			Option.flatMap(model.tooltip, (tooltip) =>
				tooltip._tag === "Bucket"
					? Option.some(bucketTooltipBody(h, tooltip, portal))
					: Option.none(),
			),
	}),
)

const EMPTY_STRIP_TICKS = 5
const EMPTY_STRIP_BARS = 64

/** Ghost bars: a deterministic silhouette of the histogram, split into severity slices bottom-up. */
const EMPTY_STRIP_BARS_STACKED = Array.from({ length: EMPTY_STRIP_BARS }, (_, i) => {
	const t = i / (EMPTY_STRIP_BARS - 1)
	const wave = 0.5 + 0.3 * Math.sin(t * Math.PI * 3.1 + 0.8) + 0.2 * Math.sin(t * Math.PI * 7.3 + 2.1)
	const total = 0.18 + wave * 0.45
	const warn = total * (0.08 + 0.1 * (0.5 + 0.5 * Math.sin(t * Math.PI * 5.7 + 1.3)))
	const errorPulse = Math.max(0, Math.sin(t * Math.PI * 9.4 + 0.4) - 0.55)
	const error = total * errorPulse * 0.5
	return [
		{ severity: "INFO", height: total - warn - error },
		{ severity: "WARN", height: warn },
		{ severity: "ERROR", height: error },
	]
})

/** The strip's height and gutter kept, the window and severities named. */
const emptyStrip = (
	h: HtmlBuilder<Message>,
	window: Readonly<{ startTime: string; endTime: string }>,
	bucketSeconds: number,
	timeZone: string,
	locale: string,
): Html => {
	const startMs = parseWarehouseDateTime(window.startTime)
	const rangeMs = Math.max(0, parseWarehouseDateTime(window.endTime) - startMs)
	const axisContext = { rangeMs, bucketSeconds, timeZone, locale }
	const ticks = Array.from({ length: EMPTY_STRIP_TICKS }, (_, i) => ({
		label: formatBucketLabel(
			formatWarehouseDateTime(startMs + (rangeMs * i) / (EMPTY_STRIP_TICKS - 1)),
			axisContext,
			"tick",
		),
		left: (i / (EMPTY_STRIP_TICKS - 1)) * 100,
	}))
	const dashed = (className: string) =>
		h.div([h.Class(`absolute inset-x-0 ${className} border-t border-dashed border-border-subtle`)])
	return hstack(
		h,
		{
			align: "stretch",
			className: "w-full select-none pt-1 text-muted-foreground",
			attributes: [
				h.Style({ height: `${LOGS_VOLUME_CHART_HEIGHT}px` }),
				h.AriaLabel("Log volume by severity, no logs in this window"),
			],
		},
		[
			vstack(
				h,
				{
					justify: "end",
					className: "w-10 shrink-0 pb-4.5 pr-1 text-right text-3xs leading-none",
				},
				["0"],
			),
			vstack(h, { shrink: true, grow: true, className: "relative" }, [
				h.div(
					[h.Class("relative flex-1")],
					[
						dashed("top-0"),
						dashed("top-1/2"),
						hstack(
							h,
							{
								align: "end",
								className: "absolute inset-0 gap-px opacity-[0.18]",
								attributes: [h.AriaHidden(true)],
							},
							Arr.map(EMPTY_STRIP_BARS_STACKED, (slices) =>
								h.div(
									[h.Class("flex h-full min-w-0 flex-1 flex-col-reverse")],
									Arr.map(slices, (slice) =>
										h.div([
											h.Style({
												height: `${slice.height * 100}%`,
												"background-color": SEVERITY_COLORS[slice.severity] ?? "",
											}),
										]),
									),
								),
							),
						),
						vstack(
							h,
							{ gap: "2", align: "center", justify: "center", className: "absolute inset-0" },
							[
								typography(h, { size: "xs" }, ["No log volume in this window"]),
								eyebrow(
									h,
									{ as: "ul", className: "flex items-center gap-3 opacity-60" },
									Arr.map(
										Arr.filter(SEVERITY_ORDER, (s) => s !== "WARNING"),
										(severity) =>
											hstack(h, { gap: "1.5", as: "li" }, [
												h.span([
													h.Class("size-1.5 rounded-xs"),
													h.Style({
														"background-color": SEVERITY_COLORS[severity] ?? "",
													}),
												]),
												severity,
											]),
									),
								),
							],
						),
					],
				),
				h.div(
					[h.Class("relative h-4.5 border-t border-border")],
					Arr.map(ticks, (tick, i) =>
						h.span(
							[
								h.Class("absolute top-1 whitespace-nowrap text-3xs leading-none"),
								h.Style({
									left: `${tick.left}%`,
									transform:
										i === 0
											? "none"
											: i === ticks.length - 1
												? "translateX(-100%)"
												: "translateX(-50%)",
								}),
							],
							[tick.label],
						),
					),
				),
			]),
		],
	)
}

/** Each severity's total over the window, in the order the bars stack. */
const severityTotals = (buckets: ReadonlyArray<LogVolumeBucket>) =>
	Arr.map(volumeSeriesKeys(buckets), (severity) => ({
		severity,
		count: Arr.reduce(buckets, 0, (sum, bucket) => sum + (bucket.counts[severity] ?? 0)),
	}))

/** The total, and the legend: each severity's swatch and count, so the colours read without a hover. */
const header = (h: HtmlBuilder<Message>, buckets: ReadonlyArray<LogVolumeBucket>, total: number): Html =>
	hstack(h, { gap: "4", align: "baseline", justify: "between", wrap: true, className: "mb-2" }, [
		hstack(h, { gap: "2", align: "baseline" }, [
			typography(h, { size: "sm", weight: "medium", numeric: true }, [formatNumber(total), " logs"]),
			typography(h, { size: "xs", tone: "muted" }, ["in this window"]),
		]),
		hstack(
			h,
			{ as: "ul", gap: "3", wrap: true, attributes: [h.AriaLabel("Logs by severity")] },
			Arr.map(severityTotals(buckets), ({ severity, count }) =>
				hstack(h, { as: "li", gap: "1.5", align: "center" }, [
					h.span(
						[
							h.Class("size-2 shrink-0 rounded-xs"),
							h.Style({ "background-color": severityToken(severity) }),
						],
						[],
					),
					typography(h, { size: "2xs", tone: "muted", className: "uppercase" }, [severity]),
					typography(h, { size: "2xs", numeric: true }, [formatNumber(count)]),
				]),
			),
		),
	])

export type VolumeInputs = Readonly<{
	timeZone: string
	/** A drag across the bars asks the host for that window (`ChoseTimeRange`); off where windows are presets. */
	canSelectRange: boolean
}>

/** The volume strip: counts per bucket and severity. */
export const volumeView = Submodel.defineView<Model, Message, VolumeInputs>(
	(model, { timeZone, canSelectRange }, h) =>
		h.div(
			[h.OnMount(ResolveThemeColors({ tokens: VOLUME_THEME_TOKENS }))],
			[volumeChart(h, model, timeZone, canSelectRange)],
		),
)

const volumeChart = (
	h: HtmlBuilder<Message>,
	model: Model,
	timeZone: string,
	canSelectRange: boolean,
): Html =>
	AsyncData.matchData(model.volume.data, {
		onEmpty: () => chartLoading(h, { variant: "bar", height: LOGS_VOLUME_CHART_HEIGHT }),
		onFailure: (failure) => chartError(h, { height: LOGS_VOLUME_CHART_HEIGHT }, [failure.message]),
		onData: (buckets) => {
			const isWaiting = AsyncData.isRefreshing(model.volume.data)
			const total = volumeTotal(buckets)
			return h.div(
				[h.Class(refreshingClass(isWaiting)), ...(isWaiting ? [h.AriaBusy(true)] : [])],
				[
					header(h, buckets, total),
					total === 0 && model.window !== null
						? emptyStrip(
								h,
								model.window,
								computeBucketSeconds(
									model.window.startTime,
									model.window.endTime,
									HISTOGRAM_TARGET_POINTS,
								),
								timeZone,
								model.locale,
							)
						: model.themeColors === null
							? h.div([h.Style({ height: `${LOGS_VOLUME_CHART_HEIGHT}px` })], [])
							: h.div(
									[
										h.Style({ height: `${LOGS_VOLUME_CHART_HEIGHT}px` }),
										...(canSelectRange
											? [
													h.Class("w-full cursor-crosshair select-none"),
													h.OnPointerDown(() =>
														Option.some(Message.PressedVolumeChart()),
													),
													h.OnPointerUp(() =>
														Option.some(Message.ReleasedVolumeChart()),
													),
													h.OnPointerLeave(() =>
														Option.some(Message.LeftVolumeChart()),
													),
												]
											: [h.Class("w-full")]),
									],
									[
										h.submodel({
											slotId: "logs-volume-plot",
											model: model.volumeChart,
											view: volumePlot,
											viewInputs: {
												spec: volumeSpec(
													buckets,
													model.themeColors,
													timeZone,
													model.volumeBrush,
												),
											},
											toParentMessage: (message) =>
												Message.GotVolumeChartMessage({ message }),
										}),
									],
								),
				],
			)
		},
	})
