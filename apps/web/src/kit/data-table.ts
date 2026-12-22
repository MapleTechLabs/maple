import type { SortDir } from "./table-sort"
import { typographyClass } from "@maple/views/kit/typography.helpers"

// A sortable data table: its column heads, numeric cells, row links, and empty and skeleton rows.

/** A numeric cell's figure: xs tabular, right-aligned; the call site adds width and tone. */
export const NUMERIC_CELL = typographyClass({
	size: "xs",
	numeric: true,
	className: "text-right",
})

export const ROW_LINK_CLASS =
	"group flex items-center gap-4 border-b border-border-subtle px-4 py-3 last:border-0 hover:bg-surface-sunken active:bg-surface-sunken outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"

/** A sortable head's state: `null` sort is the skeleton's inert head (no current key). */
export const headSort = <M, K extends string>(
	sort: Readonly<{ key: string | null; dir: SortDir }> | null,
	key: K,
	onSort: (key: K) => M,
) =>
	sort === null
		? { isActive: false, dir: "desc" as const }
		: { isActive: sort.key === key, dir: sort.dir, onSort: onSort(key) }
