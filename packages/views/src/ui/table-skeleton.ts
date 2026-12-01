import { cn } from "@maple/ui/lib/utils"
import {
	tableSkeletonBarStyles,
	tableSkeletonCardStyles,
	tableSkeletonDefaultBarStyles,
	tableSkeletonStyles,
} from "./table-skeleton.styles"
import type { Html, HtmlBuilder } from "foldkit/html"
import { skeleton, skeletonSlowNote } from "./skeleton"
import {
	table,
	tableBody,
	tableCell,
	tableHead,
	tableHeader,
	tableRow,
	type TableSize,
	type TableVariant,
} from "./table"
import { Array as Arr } from "effect"

// The loading placeholder for row tables.

export interface TableSkeletonColumn {
	readonly header?: Html | string | undefined
	readonly headClassName?: string | undefined
	readonly cellClassName?: string | undefined
	/** Bar classes (`h-3.5` unless overridden); `null` leaves the cell empty. */
	readonly skeleton?: string | null | undefined
	readonly width?: string | number | undefined
}

export interface TableSkeletonOptions {
	readonly columns: number | ReadonlyArray<TableSkeletonColumn>
	readonly rows?: number
	readonly showHeader?: boolean
	readonly tableClassName?: string
	readonly className?: string
	readonly rowClassName?: string
	/** The real table's frame and density, so nothing moves when data lands. */
	readonly variant?: TableVariant
	readonly size?: TableSize
}

export const tableSkeleton = <M>(h: HtmlBuilder<M>, options: TableSkeletonOptions): Html => {
	const columns: ReadonlyArray<TableSkeletonColumn> =
		typeof options.columns === "number"
			? Array.from({ length: options.columns }, () => ({}))
			: options.columns
	const header = tableHeader(h, [
		tableRow(
			h,
			Arr.map(columns, (column) =>
				tableHead(
					h,
					column.header === undefined ? [] : [column.header],
					column.headClassName,
					column.width === undefined
						? []
						: [
								h.Style({
									width:
										typeof column.width === "number" ? `${column.width}px` : column.width,
								}),
							],
				),
			),
		),
	])
	const rows = Array.from({ length: options.rows ?? 8 }, () =>
		tableRow(
			h,
			Arr.map(columns, (column) =>
				tableCell(
					h,
					column.skeleton === null
						? []
						: [
								skeleton(
									h,
									cn(
										tableSkeletonBarStyles,
										column.skeleton ?? tableSkeletonDefaultBarStyles,
									),
								),
							],
					column.cellClassName,
				),
			),
			options.rowClassName,
		),
	)
	return h.div(
		[
			h.Class(
				cn(
					options.variant === "card" ? tableSkeletonCardStyles : tableSkeletonStyles,
					options.className,
				),
			),
			h.Role("status"),
			h.AriaBusy(true),
			h.AriaLabel("Loading"),
		],
		[
			// A table that never loads says so after 8s instead of shimmering forever: collapsed until
			// then, on top so a tall skeleton on a short screen still shows it, and outside the table's
			// scroll container so a sideways scroll keeps it in view.
			skeletonSlowNote(h, "skeleton-slow-note-collapse px-3"),
			h.div(
				[h.AriaHidden(true)],
				[
					table(
						h,
						{ variant: options.variant, size: options.size, className: options.tableClassName },
						[...((options.showHeader ?? true) ? [header] : []), tableBody(h, rows)],
					),
				],
			),
		],
	)
}
