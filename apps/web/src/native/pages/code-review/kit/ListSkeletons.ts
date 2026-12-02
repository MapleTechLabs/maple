// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Code Review list and table loading states (Effect UI), as `page/code-review/kit/skeletons`. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { ListRow } from "@maple/views/kit/ListRow"
import { Panel } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { SkeletonSlowNoteBelow } from "@maple/views/kit/Skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { Array as Arr } from "effect"
import { ChipBar, Line, META_WIDTHS, pick, rows, TITLE_WIDTHS } from "./Skeletons"

const ROWS = 8

/** Busy region with the slow-load note in the gap under it, so it takes no space until it shows. */
export const Busy = <M>(h: Html.H<M>, label: string, body: View.Content<M>) =>
	h.div
		.attrs({ class: "relative", "aria-busy": "true", "aria-label": label })
		.children(body, SkeletonSlowNoteBelow(h))

/** One table column: its header, and what its cells show (two text lines for `lead`, else one bar). */
export type SkeletonColumn = Readonly<{
	label: string
	/** The header reads to screen readers only, like an actions column's. */
	isLabelHidden?: boolean
	head: string
	cell: string
	lead?: boolean
	bar?: string
	align?: "right"
}>

/** A column's cell class when it shows only from `breakpoint` up, with its edge padding. */
export const shownFrom = (breakpoint: "sm" | "md" | "lg" | "xl", edge: "px-3" | "px-4" = "px-3") =>
	`hidden ${edge} ${breakpoint}:table-cell`

const CellBars = <M>(h: Html.H<M>, column: SkeletonColumn, index: number) =>
	column.lead === true
		? [
				Line(h, "h-[21px]", cn("h-3", pick(TITLE_WIDTHS, index))),
				Line(h, "h-[18px]", cn("h-2.5", pick(META_WIDTHS, index)), "mt-0.5"),
			]
		: [Line(h, cn("h-5", column.align === "right" && "justify-end"), column.bar ?? "h-3 w-10")]

export const TableSkeleton = <M>(
	h: Html.H<M>,
	columns: ReadonlyArray<SkeletonColumn>,
	options: Readonly<{ count?: number; first?: View.Content<M> }> = {},
) =>
	Table(h, { size: "sm", className: "table-fixed" }).children(
		TableHeader(h, { className: "bg-surface-sunken" }).children(
			TableRow(h).children(
				Arr.map(columns, (column) =>
					TableHead(
						h,
						[
							column.isLabelHidden === true
								? h.span.class("sr-only").children(column.label)
								: column.label,
						],
						cn(column.head, column.align === "right" && "text-right"),
					),
				),
			),
		),
		TableBody(h).children(
			options.first ?? null,
			...rows(options.count ?? ROWS, (index) =>
				TableRow(h).children(
					Arr.map(columns, (column) =>
						TableCell(h, cn(column.cell, column.align === "right" && "text-right")).children(
							CellBars(h, column, index),
						),
					),
				),
			),
		),
	)

/** The Issues list while its first page loads. */
export const FindingsListSkeleton = <M>(h: Html.H<M>) =>
	Busy(
		h,
		"Loading issues",
		Panel(h).children(
			DividedList(h, { as: "ul", bordered: false }).children(
				rows(ROWS, (index) =>
					ListRow(h, {
						as: "li",
						className: "hover:bg-transparent active:bg-transparent",
						leading: h.span.class("w-16").children(Line(h, "h-4", "h-2.5 w-10")),
						title: Line(h, "h-5", cn("h-3", pick(TITLE_WIDTHS, index))),
						meta: Line(h, "h-4", cn("h-2.5", pick(META_WIDTHS, index))),
						trailing: [
							Line(h, "h-4", "h-2.5 w-16", "hidden sm:flex"),
							ChipBar(h),
							Line(h, "h-4 w-20 justify-end", "h-2.5 w-12", "hidden md:flex"),
						],
					}),
				),
			),
		),
	)

const REVIEW_COLUMNS: ReadonlyArray<SkeletonColumn> = [
	{ label: "Pull request", head: "px-4", cell: "px-4 py-2.5", lead: true },
	{
		label: "Outcome",
		head: "hidden w-40 px-3 md:table-cell",
		cell: "hidden px-3 py-2.5 md:table-cell",
		bar: "h-3 w-20",
	},
	{
		label: "Confidence",
		head: "hidden w-28 px-3 lg:table-cell",
		cell: "hidden px-3 lg:table-cell",
		bar: "h-3 w-9",
		align: "right",
	},
	{
		label: "Quality",
		head: "hidden w-24 px-3 lg:table-cell",
		cell: "hidden px-3 lg:table-cell",
		bar: "h-3 w-11",
		align: "right",
	},
	{ label: "Issues", head: "w-24 px-3", cell: "px-3", bar: "h-3 w-6", align: "right" },
	{
		label: "Reviewed",
		head: "hidden w-28 px-4 sm:table-cell",
		cell: shownFrom("sm", "px-4"),
		bar: "h-3 w-14",
		align: "right",
	},
]

/** The Pull requests table while its first page loads. */
export const ReviewTableSkeleton = <M>(h: Html.H<M>) =>
	Busy(h, "Loading pull requests", Panel(h).children(TableSkeleton(h, REVIEW_COLUMNS)))
