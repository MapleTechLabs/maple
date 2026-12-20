/**
 * The row table, drawn as `@maple/views/kit/Table` draws it (same tokens, heights and hairlines) but
 * styled once on the `<table>` through descendant selectors, so a 40-row page does not repeat the
 * kit's long per-cell class strings in every cell.
 */
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import type { Child, H } from "./document"

const TABLE_STYLES = cn(
	"w-full text-sm",
	"[&_th]:h-10 [&_th]:whitespace-nowrap [&_th]:px-2.5 [&_th]:text-left [&_th]:align-middle [&_th]:text-2xs [&_th]:font-medium [&_th]:leading-none [&_th]:text-muted-foreground",
	"[&_td]:whitespace-nowrap [&_td]:p-2.5 [&_td]:align-middle [&_td]:leading-none",
	"[&_thead_tr]:border-b [&_thead_tr]:border-border",
	"[&_tbody_tr]:relative [&_tbody_tr]:border-b [&_tbody_tr]:border-border-subtle [&_tbody:last-child_tr:last-child]:border-0",
	"[&_tbody_tr[data-link]:hover]:bg-surface-sunken [&_tbody_tr[data-link]:active]:bg-surface-sunken",
	"[&_th[data-group]]:h-auto [&_th[data-group]]:bg-surface-sunken [&_th[data-group]]:py-1.5 [&_th[data-group]]:font-normal",
)

/** A bordered box that scrolls sideways on a narrow screen, around a `<table>`. */
export const DataTable = (
	h: H,
	/** One `<tbody>` per entry: a grouped table gives each group its own, so its header names only its rows. */
	options: Readonly<{
		label: string
		head: ReadonlyArray<Child>
		bodies: ReadonlyArray<ReadonlyArray<Child>>
	}>,
) =>
	h.div
		.class("overflow-x-auto rounded-md border border-border")
		.children(
			h.table
				.attrs({ class: TABLE_STYLES, "aria-label": options.label })
				.children(
					h.thead.children(h.tr.children(options.head)),
					...Arr.map(options.bodies, (rows) => h.tbody.children(rows)),
				),
		)

export const Head = (h: H, text: string, align: "left" | "right" = "left") =>
	h.th.attrs({ scope: "col", class: align === "right" ? "text-right!" : undefined }).children(text)

/** A row heading the rows under it: one header cell across every column. */
export const GroupRow = (
	h: H,
	options: Readonly<{ colSpan: number; key: string }>,
	children: ReadonlyArray<Child>,
) =>
	h.tr
		.key(options.key)
		.children(
			h.th
				.attrs({ colspan: String(options.colSpan), scope: "rowgroup", "data-group": "" })
				.children(children),
		)

/** A body row; `isLink` gives it the hover wash for its stretched `RowLink`. */
export const Row = (h: H, key: string, cells: ReadonlyArray<Child>, isLink = false) =>
	h.tr
		.key(key)
		.attr("data-link", isLink ? "" : undefined)
		.children(cells)

export const Cell = (h: H, children: ReadonlyArray<Child>, className?: string) =>
	h.td.attrs({ class: className }).children(children)

/** A figure column's cell: right-aligned tabular figures. */
export const NumCell = (h: H, children: ReadonlyArray<Child>, className?: string) =>
	Cell(h, children, cn("text-right tabular-nums", className))

/** Row navigation: a real link stretched over its row, as the kit's `RowLink`. */
export const RowLink = (h: H, href: string, className: string, children: ReadonlyArray<Child>) =>
	h.a
		.attrs({
			href,
			class: cn(
				"after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:ring-1 focus-visible:after:ring-ring focus-visible:after:ring-inset",
				className,
			),
		})
		.children(children)

export const heads = (h: H, columns: ReadonlyArray<readonly [string, "left" | "right"]>) =>
	Arr.map(columns, ([text, align]) => Head(h, text, align))
