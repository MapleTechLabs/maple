// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The query console's sidebar (tables, examples) and its result table and error. */
import type { Html } from "@effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { FilterSidebarBody, FilterSidebarHeader } from "@maple/views/kit/filters/FilterSidebar"
import { Icon } from "@maple/views/kit/Icon"
import { Pressable } from "@maple/views/kit/Pressable"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack } from "@maple/views/kit/Stack"
import {
	NumericTableCell,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	DISPLAY_ROW_LIMIT,
	EXAMPLE_QUERIES,
	formatCell,
	inferColumns,
	isNumericColumn,
	tablePreviewSql,
	truncateCell,
} from "../../../lib/query-console"
import { FilterRailFrame } from "../../kit/Placeholders"
import { type LocalTable, LocalQueryMessage, type ResultRow } from "./def"

type H = Html.H<LocalQueryMessage>

const SidebarItem = (h: H, title: string, sql: string) =>
	Pressable(h, {
		className: cn(
			hstackClass({ gap: "2" }),
			"w-full rounded-md px-2 py-1 text-left text-xs hover:bg-surface-sunken active:bg-surface-sunken",
		),
	})
		.attr("title", title)
		.on("click", LocalQueryMessage.ClickedPickSql({ sql }))

const TablesList = (h: H, tables: AsyncResult.AsyncResult<ReadonlyArray<LocalTable>, LoadFailure>) => {
	if (AsyncResult.isFailure(tables) && Option.isNone(AsyncResult.value(tables)))
		return Typography(h, { as: "p", size: "xs", className: "break-all text-destructive" }).children(
			Option.match(AsyncResult.error(tables), {
				onNone: () => "",
				onSome: (failure) => failure.message,
			}),
		)
	return Option.match(AsyncResult.value(tables), {
		onNone: () =>
			HStack(h, { align: "center", justify: "center", className: "h-12" }).children(
				Spinner(h, "size-4"),
			),
		onSome: (list) =>
			h.ul.class("space-y-0.5").children(
				Arr.map(list, (table) =>
					h.li.key(table.name).children(
						SidebarItem(
							h,
							`Insert SELECT * FROM ${table.name}`,
							tablePreviewSql(table.name),
						).children(
							Icon(h, "DatabaseIcon", {
								className: "size-3.5 shrink-0 text-muted-foreground",
							}),
							Typography(h, {
								mono: true,
								truncate: true,
								className: "min-w-0 flex-1",
							}).children(table.name),
							table.totalRows !== null &&
								Typography(h, {
									tone: "muted",
									numeric: true,
									className: "shrink-0",
								}).children(formatNumber(table.totalRows)),
						),
					),
				),
			),
	})
}

export const QuerySidebar = (h: H, tables: AsyncResult.AsyncResult<ReadonlyArray<LocalTable>, LoadFailure>) =>
	FilterRailFrame(h, { isWaiting: tables.waiting }).children(
		FilterSidebarHeader(h, { title: "Tables" }),
		...FilterSidebarBody(h, "query-tables", [
			TablesList(h, tables),
			Eyebrow(h, { as: "h3", variant: "label", className: "pt-4 pb-1" }, ["Examples"]),
			h.ul.class("space-y-0.5").children(
				Arr.map(EXAMPLE_QUERIES, (example) =>
					h.li.key(example.label).children(
						SidebarItem(h, example.sql, example.sql).children(
							Icon(h, "CodeIcon", {
								className: "size-3.5 shrink-0 text-muted-foreground",
							}),
							Typography(h, { truncate: true, className: "min-w-0 flex-1" }).children(
								example.label,
							),
						),
					),
				),
			),
		]),
	)

export const QueryError = (h: H, title: string, detail: string) =>
	h.div.class("p-4").children(
		h.div.class("rounded-md border border-destructive-a3 bg-destructive-a1 px-4 py-3").children(
			HStack(h, {
				gap: "2",
				className: cn(typographyClass({ size: "sm", weight: "medium" }), "text-destructive"),
			}).children(Icon(h, "CircleWarningIcon", { className: "size-4 shrink-0" }), title),
			h.pre
				.class(
					cn(
						typographyClass({ size: "xs", tone: "foreground", mono: true }),
						"mt-2 whitespace-pre-wrap break-all",
					),
				)
				.children(detail),
		),
	)

export const QueryResultTable = (h: H, rows: ReadonlyArray<ResultRow>) => {
	const columns = inferColumns(rows)
	const numeric = new Set(Arr.filter(columns, (column) => isNumericColumn(rows, column)))
	const shown = rows.length > DISPLAY_ROW_LIMIT ? Arr.take(rows, DISPLAY_ROW_LIMIT) : rows
	return h.div.children(
		// The page scrolls the table, so the container must not: its sticky header pins to the page.
		Table(h, { size: "sm", scroll: false, className: "w-max min-w-full font-mono" }).children(
			TableHeader(h, { sticky: true }).children(
				TableRow(h).children(
					Arr.map(columns, (column) =>
						TableHead(h, [column], cn("px-3", numeric.has(column) && "text-right")).key(column),
					),
				),
			),
			TableBody(h).children(
				Arr.map(shown, (row, index) =>
					TableRow(h)
						.key(String(index))
						.children(
							Arr.map(columns, (column) => {
								const text = formatCell(row[column])
								const cell = numeric.has(column) ? NumericTableCell : TableCell
								return cell(
									h,
									cn(
										"px-3",
										(row[column] === null || row[column] === undefined) &&
											"text-foreground-subtle",
									),
								)
									.key(column)
									.attr("title", text)
									.children(truncateCell(text))
							}),
						),
				),
			),
		),
		rows.length > DISPLAY_ROW_LIMIT &&
			Typography(h, { as: "p", size: "xs", tone: "muted", className: "px-3 py-2" }).children(
				"Showing the first ",
				formatNumber(DISPLAY_ROW_LIMIT),
				" of ",
				formatNumber(rows.length),
				" rows. Download CSV or JSON for the full result.",
			),
	)
}
