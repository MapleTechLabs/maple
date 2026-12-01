import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { emptyMessage } from "@maple/views/ui/empty"
import { ariaSort, divTableHead, sortButton } from "@maple/views/ui/table"
import type { SortDir } from "./table-sort"
import { hstack, vstack } from "@maple/views/ui/stack"
import { button } from "@maple/views/ui/button"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { infoHint } from "@maple/views/ui/info-hint"

// A sortable data table: its column heads, numeric cells, row links, and empty and skeleton rows.

/** A numeric cell's figure: xs tabular, right-aligned; the call site adds width and tone. */
export const NUMERIC_CELL = typographyClass({
	size: "xs",
	numeric: true,
	className: "text-right",
})

export const ROW_LINK_CLASS =
	"group flex items-center gap-4 border-b border-border-subtle px-4 py-3 last:border-0 hover:bg-surface-sunken active:bg-surface-sunken focus-visible:bg-surface-sunken focus-visible:outline-none"

/** A sortable head's state: `null` sort is the skeleton's inert head (no current key). */
export const headSort = <M, K extends string>(
	sort: Readonly<{ key: string | null; dir: SortDir }> | null,
	key: K,
	onSort: (key: K) => M,
) =>
	sort === null
		? { isActive: false, dir: "desc" as const }
		: { isActive: sort.key === key, dir: sort.dir, onSort: onSort(key) }

export type ColumnHeadOptions<M> = Readonly<{
	label: string
	width: string
	/** Present on sortable heads: the head is a button (inert in a skeleton, `onSort` absent). */
	sort?: Readonly<{ isActive: boolean; dir: SortDir; onSort?: M | undefined }> | undefined
	align?: "left" | "right" | undefined
	hidden?: string | undefined
	/** What the column means: a question mark beside the label that explains it on hover (`infoHint`). */
	tooltip?: string | undefined
	className?: string | undefined
	/** A head of a `dataTable` marked `isTable`: a column header that announces its sort. */
	isTable?: boolean | undefined
}>

/** A column head in the kit's table-head type; a sortable one is the kit `sortButton`. */
export const columnHead = <M>(h: HtmlBuilder<M>, options: ColumnHeadOptions<M>): Html => {
	const sort = options.sort
	return divTableHead(
		h,
		{
			className: cn(
				"flex items-center",
				options.align === "right" && "justify-end",
				options.width,
				options.hidden,
				options.className,
			),
			attributes:
				options.isTable === true
					? [h.Role("columnheader"), ...ariaSort(h, sort?.isActive === true, sort?.dir ?? "desc")]
					: [],
		},
		[
			sort?.onSort === undefined
				? options.tooltip === undefined
					? h.span([], [options.label])
					: hstack(h, { gap: "1", as: "span" }, [
							h.span([], [options.label]),
							infoHint(h, options.tooltip),
						])
				: sortButton(
						h,
						{
							isActive: sort.isActive,
							direction: sort.dir,
							onClick: sort.onSort,
							align: options.align,
						},
						[options.label],
					),
		],
	)
}

export type DataTableOptions = Readonly<{
	ariaLabel: string
	isWaiting?: boolean
	/** Caps the row area and pins the head (`maxHeight`). */
	maxHeight?: string
	stickySurfaceClass?: string
	className?: string
	/**
	 * Exposes the frame as a table to assistive tech. The caller then marks its heads `isTable`,
	 * its rows `role="row"` and their cells `role="cell"`.
	 */
	isTable?: boolean
}>

/** The head row, then rows (or `dataTableEmpty`). */
export const dataTable = <M>(
	h: HtmlBuilder<M>,
	options: DataTableOptions,
	head: ReadonlyArray<Html>,
	rows: ReadonlyArray<Html>,
): Html => {
	const isWaiting = options.isWaiting === true
	const scrolls = options.maxHeight !== undefined
	const headClass = cn(
		"flex items-center gap-4 border-b border-border-subtle px-4 py-2",
		scrolls && `sticky top-0 z-10 ${options.stickySurfaceClass ?? "bg-background"}`,
	)
	return h.div(
		[
			h.Class(cn("border-y border-border-subtle", refreshingClass(isWaiting), options.className)),
			h.AriaLabel(options.ariaLabel),
			...(options.isTable === true ? [h.Role("table")] : []),
			...(isWaiting ? [h.AriaBusy(true)] : []),
		],
		[
			h.div(
				[
					h.Class(cn("overflow-x-auto", scrolls && "overflow-y-auto overscroll-contain")),
					...(options.maxHeight === undefined
						? []
						: [h.Style({ "max-height": options.maxHeight })]),
				],
				[
					h.div(
						[h.Class("min-w-fit")],
						[
							h.div(
								[h.Class(headClass), ...(options.isTable === true ? [h.Role("row")] : [])],
								head,
							),
							...rows,
						],
					),
				],
			),
		],
	)
}

/** The line in place of a table's rows; `description` adds a second sentence, `onClear` the way out of a filtered empty. */
export const dataTableEmpty = <M>(
	h: HtmlBuilder<M>,
	children: ReadonlyArray<Html | string>,
	options: Readonly<{
		description?: string | undefined
		onClear?: M | undefined
		clearLabel?: string | undefined
	}> = {},
): Html =>
	options.onClear === undefined && options.description === undefined
		? emptyMessage(h, { className: "py-12" }, children)
		: emptyMessage(h, { className: "py-12" }, [
				vstack(h, { gap: "3", align: "center" }, [
					vstack(h, { gap: "1", align: "center" }, [
						typography(h, { tone: "soft", as: "p" }, children),
						...(options.description === undefined ? [] : [h.p([], [options.description])]),
					]),
					...(options.onClear === undefined
						? []
						: [
								button(
									h,
									{
										variant: "outline",
										size: "sm",
										attributes: [h.OnClick(options.onClear)],
									},
									[options.clearLabel ?? "Clear filters"],
								),
							]),
				]),
			])

/** `count` identical placeholder rows. */
export const skeletonRows = <M>(
	h: HtmlBuilder<M>,
	count: number,
	cells: () => ReadonlyArray<Html>,
): ReadonlyArray<Html> =>
	Array.from({ length: count }, () =>
		hstack(
			h,
			{ gap: "4", align: "center", className: "border-b border-border-subtle px-4 py-3 last:border-0" },
			cells(),
		),
	)
