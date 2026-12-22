import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatValueByUnit } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option } from "effect"
import { hiddenNamesIn, Message, type Model } from "../../charts/chart"
import { findFirstPartialIndex } from "../../charts/plot/partial-buckets"
import {
	computeSeriesStats,
	isAllZeroStats,
	type SeriesStats,
	type SeriesStatsMap,
	sortZeroSeriesLast,
} from "../../charts/plot/series-stats"
import { bucketSecondsOf, normaliseRows, scaleRates } from "../../charts/timeseries"
import {
	currentLegendFocus,
	type LegendSeries,
	type TimeseriesLegendInputs,
} from "../../charts/timeseries-legend"
import { Icon } from "../Icon"
import { Pressable } from "../Pressable"
import { HStack } from "../Stack"
import { styleText } from "../style-text"
import { Swatch } from "../Swatch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../Table"
import { Typography } from "../Typography"

// The timeseries legend (Effect UI), as `../../charts/timeseries-legend`: the compact legend or
// the Min/Max/Mean/Last table, below or beside the plot. A click hides or shows a series
// (`ToggledLegendSeries`, folded by the chart Model's `update`).

export {
	hiddenChartKeys,
	type LegendSeries,
	type SeriesMark,
	type TimeseriesLegendInputs,
} from "../../charts/timeseries-legend"

type LegendLayout = Readonly<{
	placement: "top" | "bottom" | "right"
	maxHeight: number | null
	clickAction: "hide" | "isolate"
}>

const isOptionKey = (maybeKey: Option.Option<string>, key: string): boolean =>
	Option.isSome(maybeKey) && maybeKey.value === key

const legendClick = (layout: LegendLayout, key: string, keys: ReadonlyArray<string>) =>
	layout.clickAction === "isolate"
		? Message.ClickedLegendItem({ key })
		: Message.ToggledLegendSeries({ key, keys })

/** The legend's own head: its body's size and case, not the kit's column-label style. */
const LEGEND_HEAD = "h-auto text-xs font-normal normal-case tracking-normal"

const maxHeightStyle = (layout: LegendLayout) =>
	layout.maxHeight === null ? undefined : styleText({ "max-height": `${layout.maxHeight}px` })

/** `QueryBuilderLegend variant="compact"`: a row per series, hover isolates, click hides or pins. */
const CompactLegend = <M>(
	h: Html.H<M>,
	series: ReadonlyArray<LegendSeries>,
	hidden: ReadonlyArray<string>,
	focusedSeries: Option.Option<string>,
	pinnedSeries: Option.Option<string>,
	layout: LegendLayout,
	onMessage: (message: Message) => M,
) => {
	const keys = Arr.map(series, (entry) => entry.label)
	const isIsolate = layout.clickAction === "isolate"
	return h.div
		.attrs({
			style: maxHeightStyle(layout),
			class: cn(
				"h-full overflow-auto text-2xs",
				layout.placement === "right"
					? "flex flex-col gap-0.5 pl-3"
					: layout.placement === "top"
						? "flex flex-wrap gap-x-4 gap-y-1 pb-3"
						: "flex flex-wrap gap-x-4 gap-y-1 pt-2.5",
			),
		})
		.children(
			Arr.map(series, (entry) => {
				const isHidden = !isIsolate && hidden.includes(entry.label)
				const isPinned = isIsolate && isOptionKey(pinnedSeries, entry.label)
				const isFocused = isOptionKey(focusedSeries, entry.label)
				const isMuted = isHidden || (Option.isSome(focusedSeries) && !isFocused)
				return Pressable(h, {
					className: cn(
						// Labels sit one step under the card title, like the diverging chart's; hovered reads full strength.
						"-mx-1 flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-sm px-1 py-0.5 text-muted-foreground transition-opacity duration-150 hover:text-foreground active:text-foreground select-none",
						isFocused && "text-foreground",
						isPinned && "bg-foreground/[0.06] text-foreground",
						isMuted && "opacity-40",
					),
				})
					.key(entry.key)
					.attrs({
						title: entry.name ?? entry.label,
						"aria-pressed": (isIsolate ? isPinned : !isHidden) ? "true" : "false",
					})
					.on("click", onMessage(legendClick(layout, entry.label, keys)))
					.on(
						"pointerenter",
						onMessage(Message.ChangedActiveGroup({ maybeGroup: Option.some(entry.label) })),
					)
					.on("pointerleave", onMessage(Message.ChangedActiveGroup({ maybeGroup: Option.none() })))
					.on(
						"focus",
						onMessage(Message.ChangedLegendFocus({ maybeKey: Option.some(entry.label) })),
					)
					.on("blur", onMessage(Message.ChangedLegendFocus({ maybeKey: Option.none() })))
					.children(
						Swatch(h, { color: entry.color, round: true, className: "size-1.5" }),
						entry.mark !== undefined &&
							Icon(h, entry.mark.icon, {
								size: 12,
								className: cn("shrink-0", entry.mark.className),
							}),
						Typography(h, {
							truncate: true,
							className: isHidden ? "line-through" : undefined,
						}).children(entry.name ?? entry.label),
						entry.secondary !== undefined &&
							Typography(h, {
								size: "3xs",
								tone: "muted",
								numeric: true,
								className: "shrink-0 opacity-75",
							}).children(entry.secondary),
					)
			}),
		)
}

const STAT_COLUMNS: ReadonlyArray<{ label: string; field: keyof SeriesStats; className?: string }> = [
	{ label: "Min", field: "min", className: "hidden @lg:table-cell" },
	{ label: "Max", field: "max", className: "hidden @lg:table-cell" },
	{ label: "Mean", field: "mean" },
	{ label: "Last", field: "last" },
]

/** `QueryBuilderLegend variant="stats"`: swatch, label and four figures per series. */
const StatsTable = <M>(
	h: Html.H<M>,
	series: ReadonlyArray<LegendSeries>,
	stats: SeriesStatsMap,
	hidden: ReadonlyArray<string>,
	focusedSeries: Option.Option<string>,
	pinnedSeries: Option.Option<string>,
	unit: string | undefined,
	layout: LegendLayout,
	onMessage: (message: Message) => M,
) => {
	const keys = Arr.map(series, (entry) => entry.label)
	return h.div
		.attrs({
			style: maxHeightStyle(layout),
			class: cn(
				"@container h-full overflow-auto text-xs",
				layout.placement === "right" ? "pl-3" : layout.placement === "top" ? "pb-2" : "pt-2",
			),
		})
		.children(
			// `bare` and no scroll: the kit frame only; `text-xs` keeps the legend's own size.
			Table(h, {
				variant: "bare",
				scroll: false,
				className: "w-full table-fixed border-collapse text-xs",
			}).children(
				TableHeader(h).children(
					TableRow(h, "text-muted-foreground").children(
						TableHead(h, ["Series"], cn(LEGEND_HEAD, "py-0.5 pl-0 pr-3")),
						Arr.map(STAT_COLUMNS, (column) =>
							TableHead(
								h,
								[column.label],
								cn(LEGEND_HEAD, "w-20 px-2 py-0 text-right last:pr-0", column.className),
							),
						),
					),
				),
				TableBody(h).children(
					Arr.map(series, (entry) => {
						const entryStats = stats[entry.key] ?? null
						const allZero = isAllZeroStats(entryStats)
						const isHidden = hidden.includes(entry.label)
						const isIsolate = layout.clickAction === "isolate"
						const isPinned = isIsolate && isOptionKey(pinnedSeries, entry.label)
						const isMuted =
							isHidden ||
							(Option.isSome(focusedSeries) && !isOptionKey(focusedSeries, entry.label))
						const preview = onMessage(
							Message.ChangedActiveGroup({ maybeGroup: Option.some(entry.label) }),
						)
						const clear = onMessage(Message.ChangedActiveGroup({ maybeGroup: Option.none() }))
						return TableRow(
							h,
							cn(
								"cursor-pointer select-none in-data-[variant=bare]:hover:bg-surface-sunken in-data-[variant=bare]:active:bg-surface-sunken",
								isMuted && "opacity-40",
								isPinned && "bg-surface-sunken",
							),
						)
							.key(entry.key)
							.on("pointerenter", preview)
							.on("pointerleave", clear)
							.children(
								TableCell(h, "max-w-0 py-0.5 pl-0 pr-3 leading-4").children(
									Pressable(h, {
										label: entry.name ?? entry.label,
										stretched: true,
										isSelected: isIsolate ? isPinned : !isHidden,
									})
										.on("click", onMessage(legendClick(layout, entry.label, keys)))
										.on(
											"focus",
											onMessage(
												Message.ChangedLegendFocus({
													maybeKey: Option.some(entry.label),
												}),
											),
										)
										.on(
											"blur",
											onMessage(
												Message.ChangedLegendFocus({ maybeKey: Option.none() }),
											),
										),
									HStack(h, { gap: "1.5", shrink: true, as: "span" }).children(
										Swatch(h, { color: entry.color, round: true, className: "size-1.5" }),
										h.span
											.attrs({
												class: cn(
													"truncate",
													allZero && "text-muted-foreground",
													!isIsolate && isHidden && "line-through",
												),
												title: entry.name ?? entry.label,
											})
											.children(entry.name ?? entry.label),
									),
								),
								Arr.map(STAT_COLUMNS, (column) =>
									entryStats === null || allZero
										? TableCell(
												h,
												cn(
													"px-2 py-0 text-right leading-4 tabular-nums text-foreground-subtle last:pr-0",
													column.className,
												),
											).children(
												column.field === "last"
													? entryStats === null
														? EMPTY_VALUE
														: "0"
													: null,
											)
										: TableCell(
												h,
												cn(
													"px-2 py-0 text-right leading-4 tabular-nums last:pr-0",
													column.className,
												),
											).children(formatValueByUnit(entryStats[column.field], unit)),
								),
							)
					}),
				),
			),
		)
}

/**
 * The legend `PlotFrame` gets, or `null` when hidden (the tile header hoists it instead), which
 * `PlotFrame` draws as an empty legend box like the Foldkit legend's `h.empty`.
 */
export const TimeseriesLegend = <M>(
	h: Html.H<M>,
	model: Model,
	inputs: TimeseriesLegendInputs,
	onMessage: (message: Message) => M,
) => {
	const { series } = inputs
	if (
		(inputs.legend !== "visible" && inputs.legend !== "right" && inputs.legend !== "top") ||
		series.length === 0
	)
		return null
	// Stats over the closed buckets only, so all-zero series sink to the bottom.
	const keys = Arr.map(series, (entry) => entry.key)
	const normalised = normaliseRows(inputs.data, inputs.definitions)
	const rows = scaleRates(normalised, keys, inputs.unit, bucketSecondsOf(normalised), inputs.rateBasis)
	const first = findFirstPartialIndex(rows, { now: inputs.nowMs })
	const stats = computeSeriesStats(first <= 0 ? rows : rows.slice(0, first), keys)
	const sorted = sortZeroSeriesLast(series, stats)
	const placement = inputs.legend === "right" ? "right" : inputs.legend === "top" ? "top" : "bottom"
	const layout: LegendLayout = {
		placement,
		maxHeight: placement === "right" && model.containerHeight > 0 ? model.containerHeight : null,
		clickAction: inputs.clickAction ?? "hide",
	}
	const labels = Arr.map(series, (entry) => entry.label)
	const hidden = hiddenNamesIn(model.hiddenKeys, labels)
	const focusedSeries = currentLegendFocus(model, labels, hidden)
	return inputs.seriesStats
		? StatsTable(
				h,
				sorted,
				stats,
				hidden,
				focusedSeries,
				model.highlightedKey,
				inputs.unit,
				layout,
				onMessage,
			)
		: CompactLegend(h, sorted, hidden, focusedSeries, model.highlightedKey, layout, onMessage)
}
