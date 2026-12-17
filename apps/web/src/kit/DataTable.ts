// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { InfoHint } from "@maple/views/kit/InfoHint"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { ariaSort, DivTableHead, SortButton } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { styleText } from "@maple/views/kit/style-text"
import { Array as Arr, Option } from "effect"
import { ROW_LINK_CLASS } from "./data-table"
import type { SortDir } from "./table-sort"

// A sortable data table (Effect UI), as `page/kit/data-table`: its column heads, the frame, and
// its empty and skeleton rows.

export { headSort, NUMERIC_CELL, ROW_LINK_CLASS } from "./data-table"

/** A linked data row with the same spacing and focus treatment as the surrounding table. */
export const DataTableRowLink = <M>(h: Html.H<M>, href: string, className?: string) =>
	h.a.attrs({ href, class: cn(ROW_LINK_CLASS, className) })

export type ColumnHeadOptions<M> = Readonly<{
	label: string
	width: string
	/** Present on sortable heads: the head is a button (inert in a skeleton, `onSort` absent). */
	sort?: Readonly<{ isActive: boolean; dir: SortDir; onSort?: M | undefined }> | undefined
	align?: "left" | "right" | undefined
	hidden?: string | undefined
	/** What the column means: a question mark beside the label that explains it on hover. */
	tooltip?: string | undefined
	className?: string | undefined
	/** A head of a `DataTable` marked `isTable`: a column header that announces its sort. */
	isTable?: boolean | undefined
}>

/** A column head in the kit's table-head type; a sortable one is the kit `SortButton`. */
export const ColumnHead = <M>(h: Html.H<M>, options: ColumnHeadOptions<M>) => {
	const sort = options.sort
	const onSort = sort?.onSort
	return DivTableHead(h, {
		className: cn(
			"flex items-center",
			options.align === "right" && "justify-end",
			options.width,
			options.hidden,
			options.className,
		),
	})
		.attrs(
			options.isTable === true
				? { role: "columnheader", ...ariaSort(sort?.isActive === true, sort?.dir ?? "desc") }
				: {},
		)
		.children(
			onSort === undefined || sort === undefined
				? options.tooltip === undefined
					? h.span.children(options.label)
					: HStack(h, { gap: "1", as: "span" }).children(
							h.span.children(options.label),
							InfoHint(h, options.tooltip),
						)
				: SortButton(h, { isActive: sort.isActive, direction: sort.dir, align: options.align }, [
						options.label,
					]).on("click", onSort),
		)
}

export type DataTableOptions = Readonly<{
	ariaLabel: string
	isWaiting?: boolean | undefined
	/** Caps the row area and pins the head (`maxHeight`). */
	maxHeight?: string | undefined
	stickySurfaceClass?: string | undefined
	className?: string | undefined
	/** Exposes the frame as a table to assistive tech; the caller marks heads, rows and cells. */
	isTable?: boolean | undefined
}>

/** The head row, then rows (or `DataTableEmpty`). */
export const DataTable = <M>(
	h: Html.H<M>,
	options: DataTableOptions,
	head: ReadonlyArray<View.Content<M>>,
	rows: ReadonlyArray<View.Content<M>>,
) => {
	const isWaiting = options.isWaiting === true
	const scrolls = options.maxHeight !== undefined
	const headClass = cn(
		"flex items-center gap-4 border-b border-border-subtle px-4 py-2",
		scrolls && `sticky top-0 z-10 ${options.stickySurfaceClass ?? "bg-background"}`,
	)
	return h.div
		.attrs({
			class: cn("border-y border-border-subtle", refreshingClass(isWaiting), options.className),
			"aria-label": options.ariaLabel,
			role: options.isTable === true ? "table" : undefined,
			"aria-busy": isWaiting ? "true" : undefined,
		})
		.children(
			h.div
				.class(cn("overflow-x-auto", scrolls && "overflow-y-auto overscroll-contain"))
				.attr(
					"style",
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(options.maxHeight), (maxHeight) =>
							styleText({ maxHeight }),
						),
					),
				)
				.children(
					h.div.class("min-w-fit").children(
						h.div
							.attrs({
								class: headClass,
								role: options.isTable === true ? "row" : undefined,
							})
							.children(...head),
						...rows,
					),
				),
		)
}

/** The line in place of a table's rows; `description` adds a sentence, `onClear` the way out. */
export const DataTableEmpty = <M>(
	h: Html.H<M>,
	children: ReadonlyArray<View.Content<M> | string>,
	options: Readonly<{
		description?: string | undefined
		onClear?: M | undefined
		clearLabel?: string | undefined
	}> = {},
) => {
	const onClear = options.onClear
	return onClear === undefined && options.description === undefined
		? EmptyMessage(h, { className: "py-12" }).children(...children)
		: EmptyMessage(h, { className: "py-12" }).children(
				VStack(h, { gap: "3", align: "center" }).children(
					VStack(h, { gap: "1", align: "center" }).children(
						Typography(h, { tone: "soft", as: "p" }).children(...children),
						options.description !== undefined && h.p.children(options.description),
					),
					onClear !== undefined &&
						Button(h, { variant: "outline", size: "sm" }, [
							options.clearLabel ?? "Clear filters",
						]).on("click", onClear),
				),
			)
}

/** `count` identical placeholder rows. */
export const SkeletonRows = <M>(h: Html.H<M>, count: number, cells: () => ReadonlyArray<View.Content<M>>) =>
	Arr.makeBy(count, () =>
		HStack(h, {
			gap: "4",
			align: "center",
			className: "border-b border-border-subtle px-4 py-3 last:border-0",
		}).children(...cells()),
	)
