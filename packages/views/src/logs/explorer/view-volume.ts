import { refreshingClass } from "@maple/ui/lib/refreshing"
import { SEVERITY_COLORS } from "@maple/ui/lib/severity"
import { formatNumber } from "@maple/ui/lib/format"
import { buildBucketTimeline, computeBucketSeconds } from "@maple/web-data/warehouse/timeseries-utils"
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
import type { LogsWindow, Model, VolumeBrush } from "./model"
import { bucketTooltipBody } from "../../charts/bucket-tooltip"
import { typography } from "../../ui/typography"
import { hstack } from "../../ui/stack"
import { swatch } from "../../ui/swatch"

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
		count: Arr.reduce(buckets, 0, (sum, bucket) => sum + (bucket.counts[severity] ?? 0)),
	}))

/** The header's line box, held while the strip loads or fails so the page does not jump. */
const headerPlaceholder = (h: HtmlBuilder<Message>): Html =>
	h.div([h.Class("mb-2 h-5"), h.AriaHidden(true)], [])

/** The total, and the legend: each severity's swatch and count, so the colours read without a hover. */
const header = (h: HtmlBuilder<Message>, buckets: ReadonlyArray<LogVolumeBucket>, total: number): Html =>
	hstack(h, { gap: "4", align: "baseline", justify: "between", wrap: true, className: "mb-2 gap-y-1.5" }, [
		hstack(h, { gap: "2", align: "baseline" }, [
			typography(h, { size: "sm", weight: "medium", numeric: true }, [formatNumber(total), " logs"]),
			typography(h, { size: "xs", tone: "muted" }, ["in this window"]),
		]),
		hstack(
			h,
			{
				as: "ul",
				gap: "3",
				wrap: true,
				className: "gap-y-1",
				attributes: [h.AriaLabel("Logs by severity")],
			},
			Arr.map(severityTotals(buckets), ({ severity, count }) =>
				hstack(h, { as: "li", gap: "1.5", align: "center" }, [
					swatch(h, { color: severityToken(severity), ariaHidden: true }),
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
		onEmpty: () =>
			h.div(
				[],
				[headerPlaceholder(h), chartLoading(h, { variant: "bar", height: LOGS_VOLUME_CHART_HEIGHT })],
			),
		onFailure: (failure) =>
			h.div(
				[],
				[
					headerPlaceholder(h),
					chartError(h, { height: LOGS_VOLUME_CHART_HEIGHT }, [failure.message]),
				],
			),
		onData: (buckets) => {
			const isWaiting = AsyncData.isRefreshing(model.volume.data)
			const total = volumeTotal(buckets)
			const isEmpty = total === 0
			return h.div(
				[h.Class(refreshingClass(isWaiting)), ...(isWaiting ? [h.AriaBusy(true)] : [])],
				[
					header(h, buckets, total),
					model.themeColors === null
						? h.div([h.Style({ height: `${LOGS_VOLUME_CHART_HEIGHT}px` })], [])
						: h.div(
								[
									h.Style({ height: `${LOGS_VOLUME_CHART_HEIGHT}px` }),
									...(canSelectRange && !isEmpty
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
												isEmpty && model.window !== null
													? emptyBuckets(model.window)
													: buckets,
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
