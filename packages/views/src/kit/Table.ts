import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import { rowSelectedClass } from "./list-row.styles"
import type { SortDirection, TableSize, TableVariant } from "./table.helpers"
import {
	tableBodyStyles,
	tableCellStyles,
	tableContainerScrollStyles,
	tableContainerStyles,
	tableGroupCellStyles,
	tableHeadLabelStyles,
	tableHeadStyles,
	tableHeaderStickyStyles,
	tableHeaderSurfaceStyles,
	tableHeaderStyles,
	tableRowLinkStyles,
	tableRowNameLinkStyles,
	tableRowStyles,
	tableSortButtonStyles,
	tableSortIconStyles,
	tableSortIdleIconStyles,
	tableStyles,
	truncatedCellStyles,
	wrappingCellStyles,
} from "./table.styles"
import { WithHint } from "./Eyebrow"
import { Icon } from "./Icon"
import { ROW_LINK_ATTRIBUTE } from "./TooltipTrigger"

// The row table (Effect UI), drawn as `../ui/table`: table, head, body, rows, sortable heads and
// the truncating, wrapping and numeric cells. Each part returns its builder for children.

export {
	clickableRowClass,
	ROW_LINK_LIFT,
	type SortDirection,
	type TableSize,
	type TableVariant,
} from "./table.helpers"

export type TableOptions = Readonly<{
	variant?: TableVariant | undefined
	size?: TableSize | undefined
	scroll?: boolean | undefined
	className?: string | undefined
	ariaLabel?: string | undefined
}>

/** The scroll container and its `<table>`: the children land on the table. */
export const Table = <M>(h: Html.H<M>, options: TableOptions = {}) =>
	h.table
		.attrs({
			"aria-label": options.ariaLabel,
			class: cn(tableStyles, options.className),
			"data-slot": "table",
		})
		.forward((table) =>
			h.div
				.attrs({
					class: cn(tableContainerStyles, (options.scroll ?? true) && tableContainerScrollStyles),
					"data-slot": "table-container",
					"data-variant": options.variant ?? "default",
					"data-size": options.size ?? "default",
				})
				.children(table),
		)

export const TableHeader = <M>(
	h: Html.H<M>,
	options: Readonly<{
		sticky?: boolean | undefined
		/** What a sticky header sits on: the page, or a card. */
		surface?: keyof typeof tableHeaderSurfaceStyles | undefined
		className?: string | undefined
	}> = {},
) =>
	h.thead.attrs({
		class: cn(
			tableHeaderStyles,
			options.sticky === true && tableHeaderStickyStyles,
			options.sticky === true && tableHeaderSurfaceStyles[options.surface ?? "background"],
			options.className,
		),
		"data-slot": "table-header",
	})

export const TableBody = <M>(h: Html.H<M>, className?: string) =>
	h.tbody.attrs({ class: cn(tableBodyStyles, className), "data-slot": "table-body" })

export const TableRow = <M>(h: Html.H<M>, className?: string) =>
	h.tr.attrs({ class: cn(tableRowStyles, className), "data-slot": "table-row" })

/** A row heading the rows under it: one header cell across every column. */
export const TableGroupRow = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: Readonly<{ colSpan: number; key: string; className?: string | undefined }>,
	children: C,
) =>
	TableRow(h, "hover:bg-transparent active:bg-transparent")
		.key(options.key)
		.children(
			h.th
				.attrs({
					class: cn(tableCellStyles, tableGroupCellStyles, options.className),
					"data-slot": "table-group",
					colspan: String(options.colSpan),
				})
				.children(children),
		)

/** A column head; a string child's trailing "(hint)" stays out of the uppercase. */
export const TableHead = <M>(
	h: Html.H<M>,
	children: ReadonlyArray<View.Content<M> | string>,
	className?: string,
	/** `xs`: a compact head for a dense table (the chat's); `4xs`: a thumbnail's (the widget picker's). */
	size?: "xs" | "4xs",
	/** The head of a column pinned to the start while the table scrolls sideways, on the card colour. */
	isStickyStart?: boolean,
) =>
	h.th
		.attrs({
			class: cn(
				tableHeadStyles,
				className,
				isStickyStart === true && "sticky left-0 z-10 bg-card",
				size === "xs" && "text-xs",
				size === "4xs" && "text-4xs",
			),
			"data-slot": "table-head",
		})
		.children(Arr.flatMap(children, (child) => WithHint(h, child)))

export const TableCell = <M>(h: Html.H<M>, className?: string) =>
	h.td.attrs({ class: cn(tableCellStyles, className), "data-slot": "table-cell" })

/** A column head for a div-based table: the table-head label type on a `div`. */
export const DivTableHead = <M>(h: Html.H<M>, options: Readonly<{ className?: string | undefined }> = {}) =>
	h.div.class(cn(tableHeadLabelStyles, options.className))

/** A cell that takes the row's spare width and lets its content truncate. */
export const TruncatedTableCell = <M>(h: Html.H<M>, className?: string) =>
	TableCell(h, cn(truncatedCellStyles, className))

/** A cell whose long value wraps inside its column. */
export const WrappingTableCell = <M>(h: Html.H<M>, className?: string) =>
	TableCell(h, cn(wrappingCellStyles, className))

/** A figure column's cell: right-aligned tabular figures. */
export const NumericTableCell = <M>(h: Html.H<M>, className?: string) =>
	TableCell(h, cn("text-right tabular-nums", className))

/** A selectable row's first cell: it draws `ListRow`'s selection lane. */
export const LaneTableCell = <M>(h: Html.H<M>, isSelected: boolean, className?: string) =>
	TableCell(h, cn(rowSelectedClass(isSelected), className))

export type RowLinkOptions = Readonly<{
	href: string
	/** The overlay's accessible name when it has no children. */
	label?: string | undefined
	className?: string | undefined
}>

/** Row navigation: a real link stretched over its row, never a row click handler. */
export const RowLink = <M>(h: Html.H<M>, options: RowLinkOptions) =>
	h.a.attrs({
		href: options.href,
		class: cn(tableRowLinkStyles, options.className),
		"aria-label": options.label,
		[ROW_LINK_ATTRIBUTE]: "",
	})

/** A row's name as its `RowLink`: one truncating line, its full name as the tooltip. */
export const RowNameLink = <M>(
	h: Html.H<M>,
	options: Readonly<{ href: string; name: string; isMuted?: boolean | undefined }>,
) =>
	RowLink(h, {
		href: options.href,
		className: cn(tableRowNameLinkStyles, options.isMuted === true && "text-muted-foreground"),
	})
		.attr("title", options.name)
		.children(options.name)

/** `aria-sort` for a sortable head as an attrs record; only the active column carries it. */
export const ariaSort = (
	isActive: boolean,
	direction: SortDirection,
): Readonly<Record<string, string | undefined>> => ({
	"aria-sort": isActive ? (direction === "asc" ? "ascending" : "descending") : undefined,
})

export type SortButtonOptions = Readonly<{
	isActive: boolean
	direction: SortDirection
	align?: "left" | "right" | undefined
	className?: string | undefined
}>

/** A sortable column label; chain `.on("click", message)`. The direction icon follows the children. */
export const SortButton = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: SortButtonOptions,
	children: C,
) =>
	h.button
		.attrs({
			type: "button",
			class: cn(tableSortButtonStyles, options.className),
			"data-align": options.align ?? "left",
			"data-active": options.isActive ? "" : undefined,
		})
		.children(
			children,
			options.isActive
				? Icon(h, "ArrowUpIcon", {
						className: cn(tableSortIconStyles, options.direction === "desc" && "rotate-180"),
					})
				: Icon(h, "ArrowUpDownIcon", { className: cn(tableSortIconStyles, tableSortIdleIconStyles) }),
		)
