// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Code Review loading states (Effect UI): drawn in the real
 * panels, headers and row geometry, so only the values swap in.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton, SkeletonSlowNoteBelow } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { skeletonMeterClass } from "@maple/views/kit/skeleton.helpers"
import { Number as Num, Array as Arr } from "effect"
import { StatRail, type StatRailColumns, StatRailItem } from "../../../kit/StatRail"
import { AnalyticsPanel } from "./AnalyticsPanel"

/** Per-row widths, cycled so the placeholder reads as varied text rather than a grid of bars. */
export const TITLE_WIDTHS = ["w-[62%]", "w-[48%]", "w-[71%]", "w-[40%]", "w-[56%]", "w-[66%]"]
export const META_WIDTHS = ["w-[34%]", "w-[42%]", "w-[28%]", "w-[38%]", "w-[24%]", "w-[44%]"]

export const pick = (widths: ReadonlyArray<string>, index: number) =>
	widths[Num.remainder(index, widths.length)]

export const rows = <T>(count: number, row: (index: number) => T): ReadonlyArray<T> => Arr.makeBy(count, row)

/** A badge-sized bar: a result or state chip that has not loaded (the class, for a skeleton column). */
export const CHIP_BAR = "h-5 w-16 rounded-md"
export const AvatarBar = <M>(h: Html.H<M>) => Bar(h, "size-4 shrink-0 rounded-full")

export const ChipBar = <M>(h: Html.H<M>) => Bar(h, CHIP_BAR)

export const Bar = <M>(h: Html.H<M>, className: string) =>
	Skeleton(h, { className: cn("block", className), as: "span" })

/** A bar centred in a line box as tall as the text it stands in for. */
export const Line = <M>(h: Html.H<M>, lineClass: string, barClass: string, className?: string) =>
	HStack(h, { as: "span", className: cn(lineClass, className) }).children(Bar(h, barClass))

/** A bar that sits inline in a text slot (a stat value, a subline). */
const InlineBar = <M>(h: Html.H<M>, className: string) => Bar(h, cn("inline-block align-middle", className))

/** A busy page: the slow-load note sits under its first block, where a reader is looking. */
export const BusyPage = <M, R>(
	h: Html.H<M>,
	label: string,
	[first, ...rest]: Arr.NonEmptyReadonlyArray<View.Content<M, R>>,
) =>
	VStack(h, { gap: "6" })
		.attrs({ "aria-busy": "true", "aria-label": label })
		.children(h.div.class("relative").children(first, SkeletonSlowNoteBelow(h)), ...rest)

/** A `StatRail` with its real labels and a bar for each value. */
export const HeadlineSkeleton = <M>(
	h: Html.H<M>,
	labels: ReadonlyArray<string>,
	options: Readonly<{
		columns?: StatRailColumns | undefined
		className?: string | undefined
		size?: "headline" | "secondary" | undefined
	}> = {},
) =>
	StatRail(h, { columns: options.columns, className: options.className }).children(
		Arr.map(labels, (label) =>
			options.size === "secondary"
				? StatRailItem(h, {
						compact: true,
						eyebrow: label,
						value: InlineBar(h, "h-4 w-12"),
						className: "px-4 py-3",
						valueClassName: "text-lg",
					})
				: StatRailItem(h, {
						compact: true,
						eyebrow: label,
						value: InlineBar(h, "h-6 w-16"),
						subline: InlineBar(h, "h-2.5 w-24"),
					}),
		),
	)

export const PanelControl = <M>(h: Html.H<M>) => Bar(h, "h-7 w-32 rounded-md")

/** One table column: its header, and what its cells show (two text lines for `lead`, else one bar). */
export type SkeletonColumn = Readonly<{
	label: string
	/** The header reads to screen readers only, like an actions column's. */
	isLabelHidden?: boolean | undefined
	head: string
	cell: string
	lead?: boolean | undefined
	bar?: string | undefined
	align?: "right" | undefined
}>

const ROWS = 8

const TwoLines = <M>(h: Html.H<M>, index: number) => [
	Line(h, "h-[21px]", cn("h-3", pick(TITLE_WIDTHS, index))),
	Line(h, "h-[18px]", cn("h-2.5", pick(META_WIDTHS, index)), "mt-0.5"),
]

const CellBar = <M>(h: Html.H<M>, column: SkeletonColumn, index: number) =>
	column.lead === true
		? TwoLines(h, index)
		: [Line(h, cn("h-5", column.align === "right" && "justify-end"), column.bar ?? "h-3 w-10")]

/** A list table's real header over rows of bars; `first` leads the body (a median row). */
export const CodeReviewTableSkeleton = <M, R>(
	h: Html.H<M>,
	columns: ReadonlyArray<SkeletonColumn>,
	options: Readonly<{ count?: number | undefined; first?: View.Content<M, R> | undefined }> = {},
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
			...(options.first === undefined ? [] : [options.first]),
			...rows(options.count ?? ROWS, (index) =>
				TableRow(h).children(
					Arr.map(columns, (column) =>
						TableCell(h, cn(column.cell, column.align === "right" && "text-right")).children(
							CellBar(h, column, index),
						),
					),
				),
			),
		),
	)

export const ChartCardSkeleton = <M>(
	h: Html.H<M>,
	title: string,
	variant: "bar" | "line",
	options: Readonly<{ control?: boolean | undefined; footer?: View.Content<M> | undefined }> = {},
) =>
	AnalyticsPanel(
		h,
		{
			title,
			control: options.control === true ? PanelControl(h) : undefined,
			footer: options.footer,
		},
		[h.div.class("h-56 w-full").children(ChartSkeleton(h, variant))],
	)

/** `RepositoryList` under a chart: its real caption and the top five rows. */
const RepositoryRows = <M>(h: Html.H<M>, title: string) =>
	VStack(h, { gap: "2" }).children(
		Typography(h, { size: "xs", tone: "muted" }).children(title),
		VStack(h, { as: "ul" }).children(
			rows(5, (index) =>
				HStack(h, { gap: "2.5", align: "center", as: "li", className: "h-8 py-1.5" }).children(
					AvatarBar(h),
					h.span
						.class("min-w-0 flex-1")
						.children(Bar(h, cn("h-3", pick(TITLE_WIDTHS, Num.increment(index))))),
					Bar(h, "h-3 w-6"),
				),
			),
		),
	)

/** `BarList`: a label and count over a meter, per row. */
const BarListCard = <M>(h: Html.H<M>, title: string) =>
	AnalyticsPanel(h, { title }, [
		VStack(h, { gap: "2.5", as: "ul" }).children(
			rows(4, (index) =>
				VStack(h, { gap: "1", as: "li" }).children(
					HStack(h, {
						gap: "2",
						align: "center",
						justify: "between",
						as: "span",
						className: "h-5",
					}).children(Bar(h, cn("h-3", pick(META_WIDTHS, index))), Bar(h, "h-3 w-6")),
					Bar(h, skeletonMeterClass()),
				),
			),
		),
	])

const AuthorsCardSkeleton = <M>(h: Html.H<M>) =>
	AnalyticsPanel(h, { title: "Top authors" }, [
		Table(h, { size: "sm", variant: "bare" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Author"], "pl-0"),
					TableHead(h, ["PRs"], "text-right"),
					TableHead(h, ["Issues"], "pr-0 text-right"),
				),
			),
			TableBody(h).children(
				rows(4, (index) =>
					TableRow(h).children(
						TableCell(h, "pl-0").children(Line(h, "h-5", cn("h-3", pick(TITLE_WIDTHS, index)))),
						TableCell(h).children(Line(h, "h-5 justify-end", "h-3 w-6")),
						TableCell(h, "pr-0").children(Line(h, "h-5 justify-end", "h-3 w-6")),
					),
				),
			),
		),
	])

/** The analytics tab before its first answer and while the charts load, under the tab's own stat labels. */
export const AnalyticsSkeleton = <M>(
	h: Html.H<M>,
	labels: Readonly<{ headline: ReadonlyArray<string>; secondary: ReadonlyArray<string> }>,
) =>
	BusyPage(h, "Loading review analytics", [
		HeadlineSkeleton(h, labels.headline),
		Grid(h, { lg: 2, gap: "6" }).children(
			ChartCardSkeleton(h, "Pull requests reviewed", "bar", {
				control: true,
				footer: RepositoryRows(h, "Top repositories by reviews"),
			}),
			ChartCardSkeleton(h, "Issues caught", "bar", {
				control: true,
				footer: VStack(h, { gap: "3" }).children(
					RepositoryRows(h, "Repositories with the most issues"),
					HStack(h, {
						gap: "1",
						align: "center",
						inline: true,
						as: "span",
						className: "self-center text-sm text-muted-foreground",
					}).children("See all issues caught", Icon(h, "ArrowRightIcon", { size: 14 })),
				),
			}),
		),
		h.div
			.class("grid gap-6 lg:grid-cols-3")
			.children(
				BarListCard(h, "Issues by category"),
				BarListCard(h, "Review outcomes"),
				AuthorsCardSkeleton(h),
			),
		HeadlineSkeleton(h, labels.secondary, { columns: 4, className: "xl:grid-cols-7", size: "secondary" }),
	])
