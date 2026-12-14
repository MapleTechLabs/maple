// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option } from "effect"
import { Message } from "../../charts/chart"
import {
	axisLabelAnchor,
	axisLabelEvery,
	columnAfterKey,
	columnBarWidth,
	columnCenter,
	columnDown,
	columnUp,
	type DivergingColumn,
	type DivergingScale,
	type DivergingSeries,
	divergingScale,
	valueHeight,
	valueTop,
} from "../../charts/diverging-bars"
import { typographyClass } from "../typography.helpers"
import { ChartNoData } from "../ChartFrame"
import { Separator } from "../Display"
import { HStack, VStack } from "../Stack"
import { styleText } from "../style-text"
import { Swatch } from "../Swatch"
import { Typography } from "../Typography"
import type { ChartViewOptions } from "./Chart"
import { MeasureChartContainer } from "./ChartMounts"

// `DivergingBarChart` (Effect UI): one column per bucket, a stack rising from the zero line and
// one hanging under it, on a shared scale, with a legend above and a hover card. The hovered
// column is the chart Model's `activeKey`. The plot is one tab stop: the arrows, Home and End move
// the card from column to column, and a table beside it holds every number for a screen reader.

export type { DivergingColumn, DivergingSeries } from "../../charts/diverging-bars"

export type DivergingBarChartInputs = Readonly<{
	ariaLabel: string
	columns: ReadonlyArray<DivergingColumn>
	/** The stack above zero, from the zero line outward. */
	up: ReadonlyArray<DivergingSeries>
	/** The stack under zero, from the zero line outward. */
	down: ReadonlyArray<DivergingSeries>
	/** Lines under the hover card's series (a total, a net change). */
	summary?:
		| ((column: DivergingColumn) => ReadonlyArray<Readonly<{ label: string; value: string }>>)
		| undefined
	className?: string | undefined
}>

const TIP_WIDTH = 216
/** Room the y axis takes beside the plot, in px. */
const AXIS_WIDTH = 40
/** Gap from the zero line to the first pill and between segments in a stack, in px. */
const SEGMENT_GAP_PX = 2
/** Floor height for any non-zero segment so a single user reads as a crisp pill dot. */
const MIN_SEGMENT_PX = 3
const PARTIAL_OPACITY = "0.55"
const HOVERED_PARTIAL_OPACITY = "0.85"
const DIMMED_COLUMN_OPACITY = "0.4"
const DIMMED_PARTIAL_OPACITY = "0.28"
const DIMMED_SERIES_OPACITY = "0.18"
const DOTTED_GRID_IMAGE =
	"repeating-linear-gradient(to right, color-mix(in oklch, var(--foreground) 15%, transparent) 0 2px, transparent 2px 6px)"

const isKey = (maybeKey: Option.Option<string>, key: string): boolean =>
	Option.isSome(maybeKey) && maybeKey.value === key

const Legend = <M>(
	h: Html.H<M>,
	series: ReadonlyArray<DivergingSeries>,
	focusedSeries: Option.Option<string>,
	pinnedSeries: Option.Option<string>,
	onMessage: (message: Message) => M,
) =>
	HStack(h, { wrap: true, className: "shrink-0 gap-x-4 gap-y-1 pb-4" }).children(
		Arr.map(series, (entry) => {
			const isPinned = isKey(pinnedSeries, entry.key)
			const isFocused = isKey(focusedSeries, entry.key)
			const isMuted = Option.isSome(focusedSeries) && !isFocused
			return h.button
				.key(entry.key)
				.attrs({
					type: "button",
					"aria-pressed": isPinned ? "true" : "false",
					class: cn(
						"-mx-1 inline-flex cursor-pointer items-center gap-1.5 rounded-sm px-1 py-0.5 text-muted-foreground transition-opacity duration-150 hover:text-foreground active:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
						isFocused && "text-foreground",
						isMuted && "opacity-40",
					),
				})
				.on("click", onMessage(Message.ClickedLegendItem({ key: entry.key })))
				.on(
					"pointerenter",
					onMessage(Message.ChangedActiveGroup({ maybeGroup: Option.some(entry.key) })),
				)
				.on("pointerleave", onMessage(Message.ChangedActiveGroup({ maybeGroup: Option.none() })))
				.on("focus", onMessage(Message.ChangedActiveGroup({ maybeGroup: Option.some(entry.key) })))
				.on("blur", onMessage(Message.ChangedActiveGroup({ maybeGroup: Option.none() })))
				.children(
					Swatch(h, { color: entry.color, round: true, ariaHidden: true, className: "size-1.5" }),
					Typography(h, { size: "2xs", tone: isFocused ? "foreground" : "muted" }).children(
						entry.name,
					),
				)
		}),
	)

const YAxis = <M>(h: Html.H<M>, scale: DivergingScale) =>
	h.div
		.attrs({
			class: "relative shrink-0",
			style: styleText({ width: `${AXIS_WIDTH}px` }),
			"aria-hidden": "true",
		})
		.children(
			Arr.map(scale.ticks, (tick) =>
				h.span
					.key(String(tick))
					.attrs({
						class: cn(
							typographyClass({ size: "2xs", tone: "muted", numeric: true }),
							"absolute right-3 -translate-y-1/2 leading-none",
						),
						style: styleText({ top: `${valueTop(scale, tick)}%` }),
					})
					.children(formatNumber(tick)),
			),
		)

const Gridlines = <M>(h: Html.H<M>, scale: DivergingScale) =>
	Arr.map(scale.ticks, (tick) =>
		h.div.key(`grid-${tick}`).attrs({
			class: cn(
				"pointer-events-none absolute inset-x-0 h-px -translate-y-1/2",
				tick === 0 && "z-10 bg-foreground/65",
			),
			style: styleText({
				top: `${valueTop(scale, tick)}%`,
				...(tick === 0 ? undefined : { "background-image": DOTTED_GRID_IMAGE }),
			}),
		}),
	)

const stackOpacity = (isPartial: boolean, hasHovered: boolean, isHovered: boolean): string | undefined => {
	if (hasHovered) {
		if (isHovered) return isPartial ? HOVERED_PARTIAL_OPACITY : undefined
		return isPartial ? DIMMED_PARTIAL_OPACITY : DIMMED_COLUMN_OPACITY
	}
	return isPartial ? PARTIAL_OPACITY : undefined
}

/** One side's stack: rounded pill segments separated by 2px gaps, growing away from the zero line. */
const Stack = <M>(
	h: Html.H<M>,
	side: "up" | "down",
	series: ReadonlyArray<DivergingSeries>,
	values: ReadonlyArray<number>,
	position: Readonly<Record<string, string>>,
	barWidth: string,
	opacity: string | undefined,
	focusedSeries: Option.Option<string>,
) =>
	h.div
		.attrs({
			class: cn(
				"absolute left-1/2 flex -translate-x-1/2 gap-0.5 transition-opacity duration-150",
				side === "up" ? "flex-col-reverse" : "flex-col",
			),
			style: styleText({
				...position,
				width: barWidth,
				...Option.match(Option.fromUndefinedOr(opacity), {
					onNone: () => undefined,
					onSome: (opacity) => ({ opacity }),
				}),
			}),
		})
		.children(
			Arr.flatMap(series, (entry, index) => {
				const value = Num.ReducerMax.combine(0, values[index] ?? 0)
				if (value <= 0) return []
				const isDimmed = Option.isSome(focusedSeries) && focusedSeries.value !== entry.key
				return [
					h.div.key(entry.key).attrs({
						"data-series": entry.key,
						class: cn(
							"w-full rounded-sm transition-opacity duration-150",
							side === "up" ? "first:rounded-b-2xs" : "first:rounded-t-2xs",
						),
						style: styleText({
							"flex-grow": String(value),
							"flex-basis": "0",
							"min-height": `${MIN_SEGMENT_PX}px`,
							"--series-color": entry.color,
							"background-color": "var(--series-color)",
							...(isDimmed ? { opacity: DIMMED_SERIES_OPACITY } : undefined),
						}),
					}),
				]
			}),
		)

const minStackHeightPx = (seriesCount: number, values: ReadonlyArray<number>): number => {
	const visible = Arr.reduce(values.slice(0, seriesCount), 0, (count, value) =>
		Num.sum(count, value > 0 ? 1 : 0),
	)
	return visible <= 0
		? 0
		: Num.sum(Num.multiply(visible, MIN_SEGMENT_PX), Num.multiply(Num.decrement(visible), SEGMENT_GAP_PX))
}

const Column = <M>(
	h: Html.H<M>,
	options: ChartViewOptions<M> & DivergingBarChartInputs,
	scale: DivergingScale,
	column: DivergingColumn,
	barWidth: string,
	hasHovered: boolean,
	isHovered: boolean,
	focusedSeries: Option.Option<string>,
) => {
	const zero = valueTop(scale, 0)
	const upTotal = columnUp(column)
	const downTotal = columnDown(column)
	const upMinPx = minStackHeightPx(options.up.length, column.up)
	const downMinPx = minStackHeightPx(options.down.length, column.down)
	const opacity = stackOpacity(column.isPartial === true, hasHovered, isHovered)
	return h.div
		.key(column.key)
		.attrs({
			class: cn("relative h-full min-w-0", isHovered && "rounded-sm bg-foreground/[0.045]"),
			"data-slot": "diverging-column",
			"data-column": column.key,
		})
		.on("pointerenter", options.onMessage(Message.EnteredLegendItem({ key: column.key })))
		.children(
			upTotal > 0 &&
				upMinPx > 0 &&
				Stack(
					h,
					"up",
					options.up,
					column.up,
					{
						bottom: `calc(${Num.subtract(100, zero)}% + ${SEGMENT_GAP_PX}px)`,
						height: `max(${upMinPx}px, calc(${valueHeight(scale, upTotal)}% - ${SEGMENT_GAP_PX}px))`,
					},
					barWidth,
					opacity,
					focusedSeries,
				),
			downTotal > 0 &&
				downMinPx > 0 &&
				Stack(
					h,
					"down",
					options.down,
					column.down,
					{
						top: `calc(${zero}% + ${SEGMENT_GAP_PX}px)`,
						height: `max(${downMinPx}px, calc(${valueHeight(scale, downTotal)}% - ${SEGMENT_GAP_PX}px))`,
					},
					barWidth,
					opacity,
					focusedSeries,
				),
		)
}

const TipRow = <M>(
	h: Html.H<M>,
	mark: View.Content<M> | false,
	label: string,
	value: string,
	isQuiet = false,
) =>
	HStack(h, { gap: "3", justify: "between", className: "py-0.5" }).children(
		HStack(h, { gap: "1.5", as: "span", shrink: true }).children(
			mark,
			Typography(h, { tone: "muted", truncate: true }).children(label),
		),
		Typography(h, {
			tone: isQuiet ? "muted" : "foreground",
			weight: isQuiet ? "normal" : "medium",
			numeric: true,
		}).children(value),
	)

const seriesRows = <M>(
	h: Html.H<M>,
	series: ReadonlyArray<DivergingSeries>,
	values: ReadonlyArray<number>,
	sign: "" | "-",
) => {
	const rows = Arr.map(series, (entry, index) => {
		const value = Num.ReducerMax.combine(0, values[index] ?? 0)
		return TipRow(
			h,
			Swatch(h, { color: entry.color, round: true, ariaHidden: true, className: "size-1.5" }),
			entry.name,
			`${value > 0 ? sign : ""}${formatNumber(value)}`,
			value === 0,
		).key(entry.key)
	})
	// Top to bottom as the column is drawn: the upper stack from its far end, the lower from the line.
	return sign === "" ? Arr.reverse(rows) : rows
}

/**
 * The card's offset from the plot's edge on the column's side: a gap past the column, held inside
 * the plot. A plot too narrow for both keeps the card whole and lets it cover the column.
 */
const besideColumn = (share: number): string =>
	`max(0px, min(calc(${share}% + 16px), calc(100% - ${TIP_WIDTH}px)))`

const Tooltip = <M>(
	h: Html.H<M>,
	options: DivergingBarChartInputs,
	column: DivergingColumn,
	index: number,
) => {
	const center = columnCenter(index, options.columns.length)
	const summary = options.summary?.(column) ?? []
	// Beside the column, on the side with more room, so the card never covers the bar it reads.
	const isRight = center < 50
	return h.div
		.attrs({
			// Announced as the arrows move it, so a keyboard reads each column as it is reached.
			role: "status",
			"aria-live": "polite",
			class: "pointer-events-none absolute top-1/2 z-20 -translate-y-1/2 rounded-lg border bg-popover px-3 py-2.5 text-2xs shadow-popup",
			style: styleText({
				width: `min(${TIP_WIDTH}px, 100%)`,
				...(isRight
					? { left: besideColumn(center) }
					: { right: besideColumn(Num.subtract(100, center)) }),
			}),
			"data-slot": "diverging-tooltip",
		})
		.children(
			HStack(h, { gap: "2", justify: "between", className: "mb-1.5" }).children(
				Typography(h, { tone: "foreground", weight: "medium", truncate: true }).children(
					column.label,
				),
				column.isPartial === true && Typography(h, { tone: "muted" }).children("so far"),
			),
			seriesRows(h, options.up, column.up, ""),
			options.down.length > 0 &&
				Separator(h, "horizontal", "-mx-3 my-1.5 data-[orientation=horizontal]:w-auto"),
			seriesRows(h, options.down, column.down, "-"),
			summary.length > 0 &&
				Separator(h, "horizontal", "-mx-3 my-1.5 data-[orientation=horizontal]:w-auto"),
			Arr.map(summary, (line) => TipRow(h, false, line.label, line.value).key(line.label)),
		)
}

const XAxis = <M>(h: Html.H<M>, columns: ReadonlyArray<DivergingColumn>, plotWidth: number) => {
	const every = axisLabelEvery(columns.length, plotWidth)
	return h.div.attrs({ class: "relative h-6 shrink-0", "aria-hidden": "true" }).children(
		Arr.flatMap(columns, (column, index) => {
			if (Num.remainder(index, every) !== 0) return []
			const center = columnCenter(index, columns.length)
			const anchor = axisLabelAnchor(center, columns.length)
			const left = anchor === "start" ? "0%" : anchor === "end" ? "100%" : `${center}%`
			return [
				h.span
					.key(column.key)
					.attrs({
						class: cn(
							typographyClass({ size: "2xs", tone: "muted", numeric: true }),
							"absolute top-2.5 leading-none whitespace-nowrap",
							anchor === "center" && "-translate-x-1/2",
							anchor === "end" && "-translate-x-full",
						),
						style: styleText({ left }),
					})
					.children(column.axisLabel),
			]
		}),
	)
}

/** Every column's numbers as a table, off screen: what the bars say, for a screen reader. */
const DataTable = <M>(h: Html.H<M>, options: DivergingBarChartInputs) => {
	const series = [...Arr.reverse(options.up), ...options.down]
	return h.table.class("sr-only").children(
		h.caption.children(options.ariaLabel),
		h.thead.children(
			h.tr.children(
				h.th.attr("scope", "col").children("Period"),
				Arr.map(series, (entry) => h.th.key(entry.key).attr("scope", "col").children(entry.name)),
			),
		),
		h.tbody.children(
			Arr.map(options.columns, (column) =>
				h.tr.key(column.key).children(
					h.th
						.attr("scope", "row")
						.children(column.isPartial === true ? `${column.label} (so far)` : column.label),
					Arr.map([...Arr.reverse(column.up), ...column.down], (value, index) =>
						h.td
							.key(series[index]?.key ?? String(index))
							.children(formatNumber(Num.ReducerMax.combine(0, value))),
					),
				),
			),
		),
	)
}

export const DivergingBarChart = <M>(
	h: Html.H<M>,
	options: ChartViewOptions<M> & DivergingBarChartInputs,
) => {
	const { model, onMessage, columns } = options
	if (
		columns.length === 0 ||
		Arr.every(columns, (column) => Num.sum(columnUp(column), columnDown(column)) <= 0)
	)
		return ChartNoData(h, { className: options.className })
	const scale = divergingScale(columns)
	const barWidth = columnBarWidth(columns.length)
	const hoveredIndex = Option.flatMap(model.activeKey, (key) =>
		Arr.findFirstIndex(columns, (column) => column.key === key),
	)
	const hovered = Option.flatMap(hoveredIndex, (index) =>
		Option.map(Arr.get(columns, index), (column) => ({ column, index })),
	)
	const hasHovered = Option.isSome(hovered)
	const focusedSeries = Option.orElse(model.activeGroup, () => model.highlightedKey)
	return VStack(h, { className: cn("h-full w-full min-w-0 select-none", options.className) })
		.attr("data-slot", "diverging-bars")
		.onMount(MeasureChartContainer().pipe(Mount.map(onMessage)))
		.on("pointerleave", onMessage(Message.LeftChart()))
		.children(
			Legend(
				h,
				[...Arr.reverse(options.up), ...options.down],
				focusedSeries,
				model.highlightedKey,
				onMessage,
			),
			HStack(h, { align: "stretch", className: "min-h-0 flex-1 py-1.5" }).children(
				YAxis(h, scale),
				h.div
					.attrs({
						class: "relative min-w-0 flex-1 rounded-sm outline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
						role: "group",
						tabindex: "0",
						"aria-label": `${options.ariaLabel}. Use the arrow keys to read each period.`,
					})
					.on(
						"keydown",
						({ key }) => {
							if (key === "Escape") return onMessage(Message.LeftChart())
							const next = columnAfterKey(key, Option.getOrNull(hoveredIndex), columns.length)
							const column = next === null ? undefined : columns[next]
							return Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(column), (column) =>
									onMessage(Message.EnteredLegendItem({ key: column.key })),
								),
							)
						},
						{ preventDefault: true },
					)
					.on("blur", onMessage(Message.LeftChart()))
					.on("pointerleave", onMessage(Message.LeftLegend()))
					.children(
						Gridlines(h, scale),
						h.div
							.attrs({
								class: "absolute inset-0 grid",
								style: styleText({
									"grid-template-columns": `repeat(${columns.length}, minmax(0, 1fr))`,
								}),
							})
							.children(
								Arr.map(columns, (column) =>
									Column(
										h,
										options,
										scale,
										column,
										barWidth,
										hasHovered,
										Option.exists(hovered, (entry) => entry.column.key === column.key),
										focusedSeries,
									),
								),
							),
						Option.match(hovered, {
							onNone: () => false,
							onSome: ({ column, index }) => Tooltip(h, options, column, index),
						}),
					),
			),
			h.div
				.attrs({ style: styleText({ "padding-left": `${AXIS_WIDTH}px` }) })
				.children(XAxis(h, columns, Num.subtract(model.containerWidth, AXIS_WIDTH))),
			DataTable(h, options),
		)
}
