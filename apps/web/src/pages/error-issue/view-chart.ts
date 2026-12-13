// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { ceil, floor } from "@maple/math"
import type { IssueSeverity } from "@maple/domain/http"
import { formatNumber } from "@maple/ui/lib/format"
import { densifySpark, surgeRatio } from "../errors/model/kit/error-signal"
import { Number as Num, DateTime, Array as Arr, Record as Rec } from "effect"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { BucketTooltipOf } from "@maple/views/kit/charts/BucketTooltip"
import { PlotFrame } from "@maple/views/kit/charts/PlotFrame"
import * as Chart from "@maple/views/charts/chart"
import { ChartSpec } from "@maple/views/charts/chart-spec"
import { sortedOccurrences } from "@maple/views/charts/definitions/occurrences"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { SEVERITY_TOKEN } from "../../kit/issue-severity"
import type { ChartWindow } from "./issue-data"
import { IssueMessage } from "./messages"
import type { ChartEventMarker, MarkerColors } from "@maple/views/charts/event-marker-spec"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { ChartEmpty } from "@maple/views/kit/ChartState"
import { PanelChartBody } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<IssueMessage>
type Point = Readonly<{ bucket: string; count: number }>

/** The tokens the chart reads off the theme: each severity's colour, and primary for unset. */
export const OCCURRENCE_TOKENS = [...Rec.values(SEVERITY_TOKEN), "--primary", "--muted-foreground"]

/** A bucket width as a short label: "15m", "1h". */
export const formatBucket = (bucketMs: number): string => {
	const seconds = Num.round(Num.divideUnsafe(bucketMs, 1000), 0)
	if (seconds < 60) return `${seconds}s`
	if (seconds < 3600) return `${Num.round(Num.divideUnsafe(seconds, 60), 0)}m`
	if (seconds < 86_400) return `${Num.round(Num.divideUnsafe(seconds, 3600), 0)}h`
	return `${Num.round(Num.divideUnsafe(seconds, 86_400), 0)}d`
}

export type ChartInputs = Readonly<{
	points: ReadonlyArray<Point>
	color: string
	timeZone: string
	markers: ReadonlyArray<ChartEventMarker>
	markerColors: MarkerColors
}>

/** The bars, or the chart empty when the window saw nothing. */
const ChartView = (h: H, chart: Chart.Model, inputs: ChartInputs) =>
	sortedOccurrences(inputs.points).length === 0
		? ChartEmpty(h, { height: 176 }, ["No activity in this window"])
		: PlotFrame(h, {
				chartId: "issue-occurrences",
				className: "h-44 w-full",
				ariaLabel: "Occurrences over time",
				spec: ChartSpec.Occurrences({
					points: inputs.points,
					color: inputs.color,
					timeZone: inputs.timeZone,
					markers: inputs.markers,
					markerColors: inputs.markerColors,
				}),
				onMessage: (message) => IssueMessage.GotChartMessage({ message }),
				tooltipBody: BucketTooltipOf(h, chart.tooltip),
			})

/** Longest grid the chart fills; past it the sparse rows are drawn as they are. */
const MAX_FILLED_BUCKETS = 2000

/**
 * The window's buckets on the warehouse's grid, quiet ones as zero, so the axis and its markers
 * span the whole window rather than only the buckets that had errors.
 */
export const occurrencePointsOf = (
	points: ReadonlyArray<Point>,
	window: ChartWindow,
): ReadonlyArray<Point> => {
	if (window.bucketMs <= 0 || window.endMs <= window.startMs) return points
	const first = Num.multiply(floor(Num.divideUnsafe(window.startMs, window.bucketMs)), window.bucketMs)
	const length = ceil(Num.divideUnsafe(Num.subtract(window.endMs, first), window.bucketMs))
	if (length > MAX_FILLED_BUCKETS) return points
	const counts = Arr.reduce(points, new Map<number, number>(), (sum, point) => {
		const ms = toEpochMs(point.bucket)
		return sum.set(ms, Num.sum(sum.get(ms) ?? 0, point.count))
	})
	const grid = Arr.makeBy(length, (index) => Num.sum(first, Num.multiply(index, window.bucketMs)))
	const onGrid = new Set(grid)
	return [
		...Arr.map(grid, (ms) => ({
			bucket: DateTime.formatIso(DateTime.makeUnsafe(ms)),
			count: counts.get(ms) ?? 0,
		})),
		...Arr.filter(points, (point) => !onGrid.has(toEpochMs(point.bucket))),
	]
}

/** The window's buckets, zero-filled, and how its tail compares with its own average. */
export const signalOf = (points: ReadonlyArray<Point>, window: ChartWindow) => {
	const dense = densifySpark(points, window)
	return { dense, surge: surgeRatio(dense) }
}

/** The chart's caption: what a bar counts, the tallest one, and that a bar zooms in when one can. */
export const chartCaption = (
	h: H,
	peak: View.Content<IssueMessage> | string,
	bucketMs: number | null,
	canZoom: boolean,
) =>
	HStack(h, { gap: "3", justify: "between", className: "mb-2" }).children(
		Typography(h, { size: "2xs", tone: "muted", weight: "medium" }).children(
			bucketMs === null ? "Occurrences" : `Occurrences per ${formatBucket(bucketMs)}`,
		),
		Typography(h, { size: "2xs", tone: "muted", numeric: true }).children(
			"Peak ",
			peak,
			canZoom ? [" · click a bar to zoom in"] : [],
		),
	)

export type OccurrenceChartInputs = Readonly<{
	points: ReadonlyArray<Point>
	severity: IssueSeverity | null
	window: ChartWindow
	markers: ReadonlyArray<ChartEventMarker>
	theme: ThemeColors
	timeZone: string
}>

/** The occurrences chart under its caption: the body of the occurrences panel, below its stats. */
export const occurrenceChart = (h: H, chart: Chart.Model, inputs: OccurrenceChartInputs) => {
	const { points, theme } = inputs
	const peak = Arr.reduce(points, 0, (max, point) => Num.ReducerMax.combine(max, point.count))
	const plot = ChartView(h, chart, {
		points,
		color: resolveColor(theme, inputs.severity === null ? "--primary" : SEVERITY_TOKEN[inputs.severity]),
		timeZone: inputs.timeZone,
		markers: inputs.markers,
		markerColors: {
			neutral: resolveColor(theme, "--muted-foreground"),
			warn: resolveColor(theme, "--severity-warn"),
			crit: resolveColor(theme, "--severity-error"),
			label: resolveColor(theme, "--muted-foreground"),
		},
	})

	return PanelChartBody(h).children(
		chartCaption(h, formatNumber(peak), inputs.window.bucketMs, peak > 0),
		peak === 0
			? plot
			: Pressable(h, {
					label: "Zoom into the hovered bar's time range",
					className: "block w-full cursor-zoom-in rounded-sm text-left",
				})
					.attr("tabindex", String(-1))
					.on("click", IssueMessage.ClickedOccurrenceBar())
					.children(plot),
	)
}
