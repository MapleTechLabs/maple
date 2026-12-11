// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option } from "effect"
import type { TableSize, TableVariant } from "./table.helpers"
import {
	tableSkeletonBarStyles,
	tableSkeletonCardStyles,
	tableSkeletonDefaultBarStyles,
	tableSkeletonStyles,
} from "./table-skeleton.styles"
import { Skeleton, SkeletonSlowNote } from "./Skeleton"
import { styleText } from "./style-text"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./Table"

// The loading placeholder for row tables (Effect UI), drawn as `../ui/table-skeleton`.

export type TableSkeletonColumn<M> = Readonly<{
	header?: View.Content<M> | string | undefined
	headClassName?: string | undefined
	cellClassName?: string | undefined
	/** Bar classes (`h-3.5` unless overridden); `null` leaves the cell empty. */
	skeleton?: string | null | undefined
	width?: string | number | undefined
}>

export type TableSkeletonOptions<M> = Readonly<{
	columns: number | ReadonlyArray<TableSkeletonColumn<M>>
	rows?: number | undefined
	showHeader?: boolean | undefined
	tableClassName?: string | undefined
	className?: string | undefined
	rowClassName?: string | undefined
	/** The real table's frame and density, so nothing moves when data lands. */
	variant?: TableVariant | undefined
	size?: TableSize | undefined
}>

export const TableSkeleton = <M>(h: Html.H<M>, options: TableSkeletonOptions<M>) => {
	const columns: ReadonlyArray<TableSkeletonColumn<M>> =
		typeof options.columns === "number"
			? Arr.makeBy(options.columns, (): TableSkeletonColumn<M> => ({}))
			: options.columns
	const header = TableHeader(h).children(
		TableRow(h).children(
			Arr.map(columns, (column) =>
				TableHead(h, column.header === undefined ? [] : [column.header], column.headClassName).attr(
					"style",
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(column.width), (width) =>
							styleText({
								width: typeof width === "number" ? `${width}px` : width,
							}),
						),
					),
				),
			),
		),
	)
	const rows = Arr.makeBy(options.rows ?? 8, () =>
		TableRow(h, options.rowClassName).children(
			Arr.map(columns, (column) =>
				TableCell(h, column.cellClassName).children(
					column.skeleton !== null &&
						Skeleton(h, {
							className: cn(
								tableSkeletonBarStyles,
								column.skeleton ?? tableSkeletonDefaultBarStyles,
							),
						}),
				),
			),
		),
	)
	return h.div
		.attrs({
			class: cn(
				options.variant === "card" ? tableSkeletonCardStyles : tableSkeletonStyles,
				options.className,
			),
			role: "status",
			"aria-busy": "true",
			"aria-label": "Loading",
		})
		.children(
			// A table that never loads says so after 8s, outside the table's scroll container.
			SkeletonSlowNote(h, "skeleton-slow-note-collapse px-3"),
			h.div.attr("aria-hidden", "true").children(
				Table(h, {
					variant: options.variant,
					size: options.size,
					className: options.tableClassName,
				}).children((options.showHeader ?? true) && header, TableBody(h).children(rows)),
			),
		)
}
