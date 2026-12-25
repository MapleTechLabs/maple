import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option } from "effect"
import {
	type BaseContributionDay,
	contributionCellClass,
	contributionLayout,
	GAP_PX,
	LEVEL_COLOR,
	WEEKDAYS,
} from "./contribution-calendar.helpers"
import type { HoverCardParts } from "./HoverCard"
import { HStack, VStack } from "./Stack"
import { styleText } from "./style-text"
import { type TriggerAttributes, tooltipTrigger } from "./TooltipTrigger"
import { Typography } from "./Typography"

// `ContributionCalendar` (Effect UI): a year of daily activity as a heatmap grid, one cell per
// day and a column per week, as `../ui/contribution-calendar` draws it.

export { type ContributionLevel, contributionLevel } from "./contribution-calendar.helpers"

export type ContributionDay = BaseContributionDay &
	Readonly<{
		/** The caller's own trigger on the cell (a hover card); the cell then has no native tooltip. */
		attrs?: TriggerAttributes | undefined
	}>

export type ContributionCalendarOptions<M> = Readonly<{
	/** Every day of the range, in order. */
	days: ReadonlyArray<ContributionDay>
	ariaLabel: string
	/** Left of the legend: a summary line. */
	summary?: View.Content<M> | string | undefined
	/** A fixed square size in px for a short range; without it the weeks stretch to the full width. */
	cellSize?: number | undefined
	className?: string | undefined
	/**
	 * Makes each cell a trigger of the caller's hover card (`hoverCard.trigger`), under an id per
	 * day; such a cell has no native tooltip.
	 */
	cellTrigger?: CellTrigger | undefined
}>

type CellTarget = Parameters<HoverCardParts["trigger"]>[0]
export type CellTrigger = <B extends CellTarget>(builder: B, day: string) => B

const at = (column: number, row: number) =>
	styleText({ "grid-column-start": String(Num.sum(column, 2)), "grid-row-start": String(Num.sum(row, 2)) })

/** The calendar: month labels above, weekday labels beside, a Less/More legend below. */
export const ContributionCalendar = <M>(h: Html.H<M>, options: ContributionCalendarOptions<M>) => {
	const { lead, weeks, months } = contributionLayout(options.days)
	const size = options.cellSize
	const cellClass = contributionCellClass(size)
	const cell = (entry: ContributionDay, index: number) => {
		const attributes = {
			"aria-label": entry.label,
			// A caller with its own trigger (a hover card) gets no native tooltip on top.
			...(entry.tooltip !== undefined
				? // Days sit 4px apart: the open tooltip moves from day to day instead of closing.
					tooltipTrigger(entry.tooltip.content, { ...entry.tooltip, isGrouped: true })
				: entry.attrs === undefined && options.cellTrigger === undefined
					? { title: entry.label }
					: {}),
			"data-level": String(entry.level),
			"data-selected": entry.isSelected === true ? "" : undefined,
			class: cn(cellClass, entry.href !== undefined && "block"),
			style: styleText({
				"grid-column-start": String(
					Num.sum(Math.floor(Num.divideUnsafe(Num.sum(lead, index), 7)), 2),
				),
				"grid-row-start": String(Num.sum(Num.remainder(Num.sum(lead, index), 7), 2)),
				"background-color": LEVEL_COLOR[entry.level],
			}),
			...entry.attrs,
		}
		const trigger = options.cellTrigger
		if (entry.href === undefined) {
			const div = h.div.key(entry.day).attr("role", "gridcell")
			return trigger === undefined ? div.attrs(attributes) : trigger(div, entry.day).attrs(attributes)
		}
		const linked = { ...attributes, href: entry.href }
		// The cell holds the link, so the day is announced as one.
		return h.div
			.key(entry.day)
			.attrs({ role: "gridcell", class: "contents" })
			.children(trigger === undefined ? h.a.attrs(linked) : trigger(h.a, entry.day).attrs(linked))
	}
	const [firstWeek, laterDays] = Arr.splitAt(options.days, Num.subtract(7, lead))
	const weekRows = [firstWeek, ...Arr.chunksOf(laterDays, 7)]
	return VStack(h, {
		gap: "3",
		className: cn(size === undefined ? "w-full" : "w-fit max-w-full", options.className),
	}).children(
		// Padded by a day's outline reach (offset 1 + width 2), so the scroller does not clip it.
		h.div.class("-m-1 overflow-x-auto p-1").children(
			// One grid: weekday labels in the first column, a month strip in the first row.
			h.div
				.attrs({
					class: size === undefined ? "grid min-w-[44rem]" : "inline-grid",
					role: "grid",
					"aria-label": options.ariaLabel,
					style: styleText({
						"grid-template-columns": `auto repeat(${weeks}, ${size === undefined ? "minmax(0, 1fr)" : `${size}px`})`,
						...Option.match(Option.fromUndefinedOr(size), {
							onNone: () => undefined,
							onSome: (size) => ({ "grid-template-rows": `auto repeat(7, ${size}px)` }),
						}),
						gap: `${GAP_PX}px`,
					}),
				})
				.children(
					Arr.map(months, (month) =>
						Typography(h, {
							size: "xs",
							tone: "muted",
							className: "whitespace-nowrap pb-1 leading-none",
						})
							.key(`month-${month.key}`)
							.attrs({ "aria-hidden": "true", style: at(month.column, -1) })
							.children(month.label),
					),
					Arr.map(WEEKDAYS, (label, row) =>
						Typography(h, {
							size: "xs",
							tone: "muted",
							className: "self-center pr-2 leading-none",
						})
							.key(`weekday-${row}`)
							.attrs({ "aria-hidden": "true", style: at(-1, row) })
							.children(label),
					),
					// A grid's cells sit in rows; `contents` leaves the layout to the grid above.
					Arr.map(weekRows, (week, row) =>
						h.div
							.key(`week-${row}`)
							.attrs({ role: "row", class: "contents" })
							.children(
								Arr.map(week, (entry, index) =>
									cell(
										entry,
										row === 0
											? index
											: Num.subtract(Num.sum(Num.multiply(row, 7), index), lead),
									),
								),
							),
					),
				),
		),
		HStack(h, { gap: "4", justify: "between", wrap: true }).children(
			options.summary === undefined
				? h.span
				: Typography(h, { size: "xs", tone: "muted" }).children(options.summary),
			HStack(h, { gap: "1" })
				.attr("aria-hidden", "true")
				.children(
					Typography(h, { size: "xs", tone: "muted", className: "mr-1" }).children("Less"),
					Arr.map([0, 1, 2, 3, 4] as const, (level) =>
						h.div.key(`legend-${level}`).attrs({
							class: "size-3 rounded-cell",
							style: styleText({ "background-color": LEVEL_COLOR[level] }),
						}),
					),
					Typography(h, { size: "xs", tone: "muted", className: "ml-1" }).children("More"),
				),
		),
	)
}
