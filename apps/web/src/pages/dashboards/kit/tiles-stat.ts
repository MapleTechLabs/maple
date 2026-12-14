// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { EMPTY_VALUE, formatValueByUnit } from "@maple/ui/lib/format"
import { validateCssColor } from "@maple/ui/lib/sanitizers"
import * as Chart from "@maple/views/charts/chart"
import { isChartRuntimeReady } from "@maple/views/charts/chart-runtime"
import {
	hoveredIndex as sparklineHoveredIndex,
	hoveredPointLabel,
	Sparkline,
} from "@maple/views/kit/charts/Sparkline"
import { resolveColor } from "@maple/views/charts/theme-colors"
import type { WidgetDataState } from "../model/kit/data-state"
import { widgetFrame } from "./tile-shell"
import type { TileContext, TileWidget } from "./tiles"
import { frame } from "./tiles-frame"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Array as Arr, Record as Rec, Option, Order } from "effect"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { RollingNumber } from "@maple/views/kit/RollingNumber"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

type Widget = TileWidget

/** The stat's value, formatted. */
export const formatStatValue = (value: unknown, unit?: string, prefix?: string, suffix?: string): string => {
	if (value === null || value === undefined || typeof value === "object") return EMPTY_VALUE
	const num = typeof value === "number" ? value : Number(value)
	if (Number.isNaN(num)) return typeof value === "string" ? value : EMPTY_VALUE
	return `${prefix ?? ""}${formatValueByUnit(num, unit)}${suffix ?? ""}`
}

/** The highest threshold the value reaches. */
export const thresholdColor = (
	value: unknown,
	thresholds: ReadonlyArray<{ readonly value: number; readonly color: string }> | undefined,
): string | undefined => {
	if (thresholds === undefined || thresholds.length === 0) return undefined
	if (value === null || value === undefined || typeof value === "object") return undefined
	const num = typeof value === "number" ? value : Number(value)
	if (Number.isNaN(num)) return undefined
	const descending = Arr.sort(
		thresholds,
		Order.flip(Order.mapInput(Order.Number, (threshold: (typeof thresholds)[number]) => threshold.value)),
	)
	return Option.getOrUndefined(
		Option.map(
			Arr.findFirst(descending, (threshold) => num >= threshold.value),
			(threshold) => threshold.color,
		),
	)
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Arr.isArray(value)

/** Each sparkline point's `bucket`, for the hovered point's time. */
const sparklineBuckets = (state: WidgetDataState | null | undefined): ReadonlyArray<string> =>
	state?._tag === "Ready" && state.data !== null && state.data._tag === "Rows"
		? Arr.map(state.data.rows, (row) =>
				isRecord(row) && typeof row.bucket === "string" ? row.bucket : "",
			)
		: []

/** The sparkline's values: the first finite numeric column (not `bucket`) of the series rows. */
export const sparklineValues = (state: WidgetDataState | null | undefined): ReadonlyArray<number> => {
	const rows =
		state?._tag === "Ready" && state.data !== null && state.data._tag === "Rows" ? state.data.rows : []
	const valueKey = Arr.map(
		Arr.flatMap(rows, (row) =>
			isRecord(row)
				? Arr.filter(
						Rec.toEntries(row),
						([key, value]) =>
							key !== "bucket" && typeof value === "number" && Number.isFinite(value),
					)
				: [],
		),
		([key]) => key,
	)[0]
	if (valueKey === undefined) return []
	return Arr.map(rows, (row) => {
		const value = isRecord(row) ? row[valueKey] : undefined
		return typeof value === "number" && Number.isFinite(value) ? value : 0
	})
}

/** The trend under the headline; fewer than two points render nothing. */
const sparkline = <M>(h: Html.H<M>, ctx: TileContext<M>, widget: Widget, color: string) => {
	const values = sparklineValues(ctx.sparkline)
	const theme = ctx.themeColors
	if (
		values.length < 2 ||
		theme === null ||
		!isChartRuntimeReady(ctx.chartRuntime) ||
		ctx.onSparklineChart === undefined
	)
		return null
	const stroke = resolveColor(theme, validateCssColor(color) ?? "var(--chart-1)")
	return h.div.class("h-10 w-full shrink-0").children(
		Sparkline(h, {
			chartId: `spark-${widget.id}`,
			values,
			color: stroke,
			className: "h-full w-full",
			revision: values.length,
			curve: "monotone",
			fillOpacity: [0.35, 0],
			onMessage: ctx.onSparklineChart,
		}),
	)
}

const valueText = <M>(h: Html.H<M>, formatted: string, color: string | undefined) =>
	h.span
		.class(
			"min-w-0 max-w-full truncate font-display text-xl font-semibold tracking-tight leading-none tabular-nums @min-[150px]/widget:text-2xl @min-[240px]/widget:text-figure @min-[240px]/widget:tracking-figure @min-[320px]/widget:text-3xl",
		)
		.attr("title", formatted)
		.attrs({
			style: Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(color), (color) => styleText({ color })),
			),
		})
		.children(RollingNumber(h, { text: formatted }))

export const statTile = <M>(h: Html.H<M>, ctx: TileContext<M>, widget: Widget) => {
	const display = widget.display
	const hasSparkline = display.sparkline?.enabled === true && display.sparkline.dataSource !== undefined
	const options = frame(ctx, widget, {
		contentClassName: hasSparkline
			? vstackClass({ grow: true, className: "min-h-0 p-0" })
			: "flex-1 min-h-0 flex items-center justify-start px-3 pb-3",
		loadingSkeleton: hasSparkline
			? VStack(h, { className: "h-full w-full" }).children(
					HStack(h, { align: "center", justify: "start", grow: true, className: "px-3" }).children(
						ChartSkeleton(h, "stat"),
					),
					ChartSkeleton(h, "line", "h-10 shrink-0"),
				)
			: ChartSkeleton(h, "stat"),
	})
	return widgetFrame(h, options, () => {
		const data = options.state._tag === "Ready" ? options.state.data : null
		const value = data === null ? undefined : data._tag === "Value" ? data.value : data.rows
		const color = thresholdColor(value, display.thresholds)
		// Hovering the sparkline shows that point's value in the headline, and when it was below.
		// Only while the trend is drawn (two points or more): a hover left behind by a removed one is stale.
		const hoveredIndex =
			hasSparkline && sparklineValues(ctx.sparkline).length >= 2
				? sparklineHoveredIndex(ctx.sparklineChart ?? Chart.init())
				: Option.none()
		const hovered = Option.flatMap(hoveredIndex, (index) =>
			Arr.get(sparklineValues(ctx.sparkline), index),
		)
		const hoveredTime = Option.flatMap(hoveredIndex, (index) =>
			hoveredPointLabel(sparklineBuckets(ctx.sparkline), index, ctx.timeZone),
		)
		const formatted = formatStatValue(
			Option.getOrElse(hovered, () => value),
			display.unit,
			display.prefix,
			display.suffix,
		)
		return hasSparkline
			? [
					HStack(h, {
						align: "center",
						justify: "start",
						grow: true,
						className: "px-3 pt-1",
					}).children(
						VStack(h, { align: "start", gap: "1", className: "min-w-0 max-w-full" }).children(
							valueText(
								h,
								formatted,
								// A hovered point takes its own threshold colour; the trend keeps the headline's.
								Option.match(hovered, {
									onNone: () => color,
									onSome: (point) => thresholdColor(point, display.thresholds),
								}),
							),
							// Reserve the 1-line timestamp slot so hovering the sparkline never jumps the figure.
							HStack(h, { align: "center", className: "h-4" }).children(
								Option.match(hoveredTime, {
									onNone: () => [],
									onSome: (time) => [
										Typography(h, { size: "2xs", tone: "muted", numeric: true }).children(
											time,
										),
									],
								}),
							),
						),
					),
					h.div
						.class("hidden shrink-0 @min-[140px]/widget:block")
						.children(sparkline(h, ctx, widget, color ?? "var(--chart-1)")),
				]
			: [valueText(h, formatted, color)]
	})
}
