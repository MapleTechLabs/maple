import { cn } from "@maple/ui/lib/utils"
import type { ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { hstack, vstack } from "./stack"
import { typography } from "./typography"
import { tooltipTrigger } from "./tooltip-host"
import { Array as Arr } from "effect"
import {
	contributionLayout,
	type BaseContributionDay,
	contributionCellClass,
	WEEKDAYS,
	LEVEL_COLOR,
	GAP_PX,
} from "./contribution-calendar.helpers"
export {
	contributionLevel,
	type ContributionLevel,
	contributionLayout,
	type BaseContributionDay,
	contributionCellClass,
	WEEKDAYS,
	LEVEL_COLOR,
	GAP_PX,
} from "./contribution-calendar.helpers"

export type ContributionDay = BaseContributionDay &
	Readonly<{
		attributes?: ReadonlyArray<ChildAttribute>
	}>

/**
 * A GitHub-style contribution calendar: one square per day in a column per week (Sunday first),
 * stretched to the full width, with month labels above, weekday labels beside and a Less/More
 * legend below; the caller sets each cell's level and attributes (a hover card trigger, a label).
 */
export const contributionCalendar = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		/** Every day of the range, in order. */
		days: ReadonlyArray<ContributionDay>
		ariaLabel: string
		/** Left of the legend: a summary line. */
		summary?: Html | string
		/** A fixed square size in px for a short range; without it the weeks stretch to the full width. */
		cellSize?: number
		className?: string
	}>,
): Html => {
	const { lead, weeks, months } = contributionLayout(options.days)
	const size = options.cellSize
	const at = (column: number, row: number) =>
		h.Style({ "grid-column-start": String(column + 2), "grid-row-start": String(row + 2) })
	const cellClass = contributionCellClass(size)
	return vstack(
		h,
		{ gap: "3", className: cn(size === undefined ? "w-full" : "w-fit max-w-full", options.className) },
		[
			h.div(
				// Padded by a day's outline reach (offset 1 + width 2), so the scroller does not clip it.
				[h.Class("-m-1 overflow-x-auto p-1")],
				[
					// One grid: weekday labels in the first column, a month strip in the first row.
					h.div(
						[
							h.Class(size === undefined ? "grid min-w-[44rem]" : "inline-grid"),
							h.Role("grid"),
							h.AriaLabel(options.ariaLabel),
							h.Style({
								"grid-template-columns": `auto repeat(${weeks}, ${size === undefined ? "minmax(0, 1fr)" : `${size}px`})`,
								...(size !== undefined && {
									"grid-template-rows": `auto repeat(7, ${size}px)`,
								}),
								gap: `${GAP_PX}px`,
							}),
						],
						[
							...Arr.map(months, (month) =>
								typography(
									h,
									{
										size: "xs",
										tone: "muted",
										className: "whitespace-nowrap pb-1 leading-none",
										attributes: [
											h.Key(`month-${month.key}`),
											h.AriaHidden(true),
											at(month.column, -1),
										],
									},
									[month.label],
								),
							),
							...Arr.map(WEEKDAYS, (label, row) =>
								typography(
									h,
									{
										size: "xs",
										tone: "muted",
										className: "self-center pr-2 leading-none",
										attributes: [
											h.Key(`weekday-${row}`),
											h.AriaHidden(true),
											at(-1, row),
										],
									},
									[label],
								),
							),
							...Arr.map(options.days, (entry, index) => {
								const attributes = [
									h.Key(entry.day),
									h.Role("gridcell"),
									h.AriaLabel(entry.label),
									// A caller with its own trigger (a hover card) gets no native tooltip on top.
									...(entry.tooltip !== undefined
										? // Days sit 4px apart: the open tooltip moves from day to day instead of closing.
											tooltipTrigger(h, entry.tooltip.content, {
												...entry.tooltip,
												isGrouped: true,
											})
										: entry.attributes === undefined
											? [h.Title(entry.label)]
											: []),
									h.DataAttribute("level", String(entry.level)),
									...(entry.isSelected === true ? [h.DataAttribute("selected", "")] : []),
									h.Class(cn(cellClass, entry.href !== undefined && "block")),
									h.Style({
										"grid-column-start": String(Math.floor((lead + index) / 7) + 2),
										"grid-row-start": String(((lead + index) % 7) + 2),
										"background-color": LEVEL_COLOR[entry.level],
									}),
									...(entry.attributes ?? []),
								]
								return entry.href === undefined
									? h.div(attributes, [])
									: h.a([...attributes, h.Href(entry.href)], [])
							}),
						],
					),
				],
			),
			hstack(h, { gap: "4", justify: "between", wrap: true }, [
				options.summary === undefined
					? h.span([], [])
					: typography(h, { size: "xs", tone: "muted" }, [options.summary]),
				hstack(h, { gap: "1", attributes: [h.AriaHidden(true)] }, [
					typography(h, { size: "xs", tone: "muted", className: "mr-1" }, ["Less"]),
					...Arr.map([0, 1, 2, 3, 4] as const, (level) =>
						h.div(
							[
								h.Key(`legend-${level}`),
								h.Class("size-3 rounded-cell"),
								h.Style({ "background-color": LEVEL_COLOR[level] }),
							],
							[],
						),
					),
					typography(h, { size: "xs", tone: "muted", className: "ml-1" }, ["More"]),
				]),
			]),
		],
	)
}
