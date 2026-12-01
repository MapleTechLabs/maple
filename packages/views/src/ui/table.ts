import { cn } from "@maple/ui/lib/utils"
import {
	tableBodyStyles,
	tableCellStyles,
	tableContainerScrollStyles,
	tableContainerStyles,
	tableHeadLabelStyles,
	tableHeadStyles,
	tableHeaderStickyStyles,
	tableHeaderStyles,
	tableRowLinkLiftStyles,
	tableGroupCellStyles,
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
import { rowSelectedClass } from "./list-row.styles"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { withHint } from "./eyebrow"
import { icon } from "./icon"
import { Array as Arr } from "effect"

// The row table: table, head, body, rows, sortable heads and the truncating, wrapping and numeric
// cells, plus `divTableHead` for flex-cell tables. Rows and cells set one class attribute (S4).

type Children = ReadonlyArray<Html | string>
export type TableVariant = "default" | "card" | "bare"
export type TableSize = "default" | "sm" | "xs"

export const table = <M>(
	h: HtmlBuilder<M>,
	options: {
		readonly variant?: TableVariant | undefined
		readonly size?: TableSize | undefined
		readonly scroll?: boolean | undefined
		readonly className?: string | undefined
		readonly ariaLabel?: string | undefined
	},
	children: ReadonlyArray<Html>,
): Html =>
	h.div(
		[
			h.Class(cn(tableContainerStyles, (options.scroll ?? true) && tableContainerScrollStyles)),
			h.DataAttribute("slot", "table-container"),
			h.DataAttribute("variant", options.variant ?? "default"),
			h.DataAttribute("size", options.size ?? "default"),
		],
		[
			h.table(
				[
					...(options.ariaLabel === undefined ? [] : [h.AriaLabel(options.ariaLabel)]),
					h.Class(cn(tableStyles, options.className)),
					h.DataAttribute("slot", "table"),
				],
				children,
			),
		],
	)

export const tableHeader = <M>(
	h: HtmlBuilder<M>,
	children: ReadonlyArray<Html>,
	options: { readonly sticky?: boolean; readonly className?: string } = {},
): Html =>
	h.thead(
		[
			h.Class(
				cn(tableHeaderStyles, options.sticky === true && tableHeaderStickyStyles, options.className),
			),
			h.DataAttribute("slot", "table-header"),
		],
		children,
	)

export const tableBody = <M>(
	h: HtmlBuilder<M>,
	children: ReadonlyArray<Html>,
	className?: string,
	attributes: ReadonlyArray<Attribute<M>> = [],
): Html =>
	h.tbody(
		[h.Class(cn(tableBodyStyles, className)), h.DataAttribute("slot", "table-body"), ...attributes],
		children,
	)

export const tableRow = <M>(
	h: HtmlBuilder<M>,
	children: ReadonlyArray<Html>,
	className?: string,
	attributes: ReadonlyArray<Attribute<M>> = [],
): Html =>
	h.tr(
		[
			h.Attribute("class", cn(tableRowStyles, className)),
			h.DataAttribute("slot", "table-row"),
			...attributes,
		],
		children,
	)

/** A row that heads the rows under it (a day in a list grouped by day): one header cell across every column. */
export const tableGroupRow = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ colSpan: number; key: string; className?: string }>,
	children: Children,
): Html =>
	tableRow(
		h,
		[
			h.th(
				[
					h.Attribute("class", cn(tableCellStyles, tableGroupCellStyles, options.className)),
					h.DataAttribute("slot", "table-group"),
					h.Attribute("colspan", String(options.colSpan)),
				],
				children,
			),
		],
		"hover:bg-transparent active:bg-transparent",
		[h.Key(options.key)],
	)

/** A `tableRow` whose whole row opens something: the pointer and the sunken hover, strong while selected. */
export const clickableRowClass = (isSelected = false): string =>
	cn("cursor-pointer hover:bg-surface-sunken active:bg-surface-sunken", isSelected && "bg-surface-strong")

export const tableHead = <M>(
	h: HtmlBuilder<M>,
	children: Children,
	className?: string,
	attributes: ReadonlyArray<Attribute<M>> = [],
): Html =>
	h.th(
		[
			h.Attribute("class", cn(tableHeadStyles, className)),
			h.DataAttribute("slot", "table-head"),
			...attributes,
		],
		Arr.flatMap(children, (child) => withHint(h, child)),
	)

export const tableCell = <M>(
	h: HtmlBuilder<M>,
	children: Children,
	className?: string,
	attributes: ReadonlyArray<Attribute<M>> = [],
): Html =>
	h.td(
		[
			h.Attribute("class", cn(tableCellStyles, className)),
			h.DataAttribute("slot", "table-cell"),
			...attributes,
		],
		children,
	)

/** A column head for a div-based table (the infra grids): the table-head label type on a `div`. */
export const divTableHead = <M>(
	h: HtmlBuilder<M>,
	options: { readonly className?: string; readonly attributes?: ReadonlyArray<Attribute<M>> },
	children: Children,
): Html =>
	h.div([h.Class(cn(tableHeadLabelStyles, options.className)), ...(options.attributes ?? [])], children)

/** A cell that takes the row's spare width and lets its content truncate (`w-full max-w-0`). */
export const truncatedTableCell = <M>(
	h: HtmlBuilder<M>,
	children: Children,
	className?: string,
	attributes: ReadonlyArray<Attribute<M>> = [],
): Html => tableCell(h, children, cn(truncatedCellStyles, className), attributes)

/** A cell whose long value wraps inside its column: a hostname, a key, a record. */
export const wrappingTableCell = <M>(
	h: HtmlBuilder<M>,
	children: Children,
	className?: string,
	attributes: ReadonlyArray<Attribute<M>> = [],
): Html => tableCell(h, children, cn(wrappingCellStyles, className), attributes)

/** A figure column's cell: right-aligned, tabular figures so the digits line up down the column. */
export const numericTableCell = <M>(
	h: HtmlBuilder<M>,
	children: Children,
	className?: string,
	attributes: ReadonlyArray<Attribute<M>> = [],
): Html => tableCell(h, children, cn("text-right tabular-nums", className), attributes)

/** A selectable row's first cell: it draws `listRow`'s selection lane (left bar and tint). */
export const laneTableCell = <M>(
	h: HtmlBuilder<M>,
	isSelected: boolean,
	children: Children,
	className?: string,
	attributes: ReadonlyArray<Attribute<M>> = [],
): Html => tableCell(h, children, cn(rowSelectedClass(isSelected), className), attributes)

/** Lift for a control inside a `rowLink` row: it stays clickable above the overlay. */
export const ROW_LINK_LIFT = tableRowLinkLiftStyles

/** Row navigation: a real link stretched over its row (any positioned ancestor), never a row
 *  onClick. Without children it is an empty overlay and `label` is its accessible name. */
export const rowLink = <M>(
	h: HtmlBuilder<M>,
	options: {
		readonly href: string
		readonly label?: string
		readonly className?: string
		readonly attributes?: ReadonlyArray<Attribute<M>>
	},
	children: Children = [],
): Html =>
	h.a(
		[
			h.Href(options.href),
			h.Attribute("class", cn(tableRowLinkStyles, options.className)),
			...(options.label === undefined ? [] : [h.AriaLabel(options.label)]),
			...(options.attributes ?? []),
		],
		children,
	)

/**
 * A row's name as its `rowLink`: one truncating medium line, muted for a row that is switched off.
 * The full name is its tooltip, so a cut-off name can still be told from its neighbours.
 */
export const rowNameLink = <M>(
	h: HtmlBuilder<M>,
	options: {
		readonly href: string
		readonly name: string
		readonly isMuted?: boolean
		readonly attributes?: ReadonlyArray<Attribute<M>>
	},
): Html =>
	rowLink(
		h,
		{
			href: options.href,
			className: cn(tableRowNameLinkStyles, options.isMuted === true && "text-muted-foreground"),
			attributes: [h.Title(options.name), ...(options.attributes ?? [])],
		},
		[options.name],
	)

export type SortDirection = "asc" | "desc"

/** `aria-sort` for a sortable head; only the active column carries it. */
export const ariaSort = <M>(h: HtmlBuilder<M>, isActive: boolean, direction: SortDirection) =>
	isActive ? [h.AriaSort(direction === "asc" ? "ascending" : "descending")] : []

/** A sortable column label: the active column shows its direction, the others an arrow on hover. */
export const sortButton = <M>(
	h: HtmlBuilder<M>,
	options: {
		readonly isActive: boolean
		readonly direction: SortDirection
		readonly onClick: M
		readonly align?: "left" | "right" | undefined
		readonly className?: string | undefined
		readonly attributes?: ReadonlyArray<Attribute<M>> | undefined
	},
	children: Children,
): Html =>
	h.button(
		[
			h.Type("button"),
			h.Class(cn(tableSortButtonStyles, options.className)),
			h.DataAttribute("align", options.align ?? "left"),
			...(options.isActive ? [h.DataAttribute("active", "")] : []),
			h.OnClick(options.onClick),
			...(options.attributes ?? []),
		],
		[
			...children,
			options.isActive
				? icon(h, "ArrowUpIcon", {
						className: cn(tableSortIconStyles, options.direction === "desc" && "rotate-180"),
					})
				: icon(h, "ArrowUpDownIcon", { className: cn(tableSortIconStyles, tableSortIdleIconStyles) }),
		],
	)
