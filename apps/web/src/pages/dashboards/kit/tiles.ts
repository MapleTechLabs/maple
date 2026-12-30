// BOUNDARY-FILE: tiles render whatever their endpoint answered; rows are untyped query results.
import type { DashboardDocument } from "@maple/domain/http"
import { EMPTY_VALUE, formatValueByUnit } from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import { dataSourceTransform, type SharedWidgetDisplayV3 } from "@maple/widgets/dashboard"
import { Number as Num, Formatter, Array as Arr, Record as Rec, String as Str, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import type * as Chart from "@maple/views/charts/chart"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type { VariableValues } from "@maple/query-client"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { AppRoute, hrefOf } from "../../../route"
import type { RequestSlots, WidgetDataState } from "../model/kit/data-state"
import type { WidgetFailure, WidgetGate } from "../model/kit/widget-data"
import { MarkdownNote } from "./MarkdownNote"
import { widgetEmptyState, widgetFrame, widgetShell } from "./tile-shell"
import { chartWidgetTile, CHART_WIDGETS } from "./tiles-chart"
import type { TileOverlays } from "./tile-overlay-view"
import { descriptionOf, frame, timeRangeLabelOf, titleOf } from "./tiles-frame"
import { gaugeDial } from "./gauge-view"
import { statTile, thresholdColor } from "./tiles-stat"
import { isNumericString, SortState, sortRowsByField } from "../../../kit/table-sort"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import {
	SortButton,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
} from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"

export { formatStatValue } from "./tiles-stat"

/** What a tile reads of its widget; a share's redacted widget satisfies it too. */
export type TileWidget = Pick<DashboardDocument["widgets"][number], "id" | "timeRange"> &
	Readonly<{ visualization: string; dataSource: unknown; display: typeof SharedWidgetDisplayV3.Type }>
type Widget = TileWidget
type Row = Readonly<Record<string, unknown>>

/** Per table widget, the active key and direction. */
export const TableSort = SortState
export type TableSort = SortState

/** A column header click: a new column sorts by its natural direction, the same one flips then clears. */
export const nextSort = (current: TableSort, field: string, isText: boolean): TableSort =>
	current.key === field
		? current.dir === "asc"
			? { key: null, dir: current.dir }
			: { key: field, dir: "asc" }
		: { key: field, dir: isText ? "asc" : "desc" }

/** What a tile says when its read died rather than failed. */
export const DEFECT: WidgetFailure = {
	title: null,
	message: "The widget's data could not be read",
	kind: "runtime",
}

/** One query's answer as the request slot the shared `dataStateOf` reads. */
export const slotsOf = (
	gate: WidgetGate | null,
	data: AsyncResult.AsyncResult<unknown, WidgetFailure>,
): RequestSlots => {
	if (gate?._tag !== "Request") return {}
	const key = gate.request.key
	return {
		[key]: {
			key,
			data: AsyncResult.matchWithError(data, {
				onInitial: () => AsyncData.Loading(),
				onError: (error) => AsyncData.Failure({ error }),
				onDefect: () => AsyncData.Failure({ error: DEFECT }),
				onSuccess: ({ value }) => AsyncData.Success({ data: value }),
			}),
		},
	}
}

/** Everything a tile reads besides its widget, and the Messages it sends back. */
export type TileContext<M> = Readonly<{
	h: Html.H<M>
	state: WidgetDataState
	isEdit: boolean
	menu: View.Content<M> | null
	isMenuOpen: boolean
	hasGrip: boolean
	configure: M | null
	chart: Chart.Model
	themeColors: ThemeColors | null
	chartRuntime: ChartRuntime
	nowMs: number | null
	timeZone: string
	/** The window the rows were read over: a link out of one opens on it. */
	readWindow?: Readonly<{ startTime: string; endTime: string }> | undefined
	tableSort: TableSort
	onChart: (message: Chart.Message) => M
	onSort: (field: string, isText: boolean) => M
	/** A stat's trend series (`display.sparkline.dataSource`), or `null` when it has none yet. */
	sparkline?: WidgetDataState | null
	/** The sparkline's own chart slot. */
	sparklineChart?: Chart.Model
	onSparklineChart?: (message: Chart.Message) => M
	/** The board's resolved variables: titles read `$service` as its value (`interpolateDisplayText`). */
	variables?: VariableValues
	/** "Show last 7 days" on a list wider than the cap, when the surface offers narrowing. */
	narrowRange?: M | null
	/** Reads a failed tile again, on surfaces that can. */
	retry?: M | null
	/** Reloads the page when the chart code failed to load, on surfaces that offer it. */
	reloadPage?: M | null
	/** The "Details" popover under a failed tile's message, when the surface renders one. */
	errorDetails?: ((message: string) => View.Content<M>) | null
	/** A background refresh is in flight while the tile keeps showing its previous data. */
	isRefreshing?: boolean | undefined
	/** Join the board's linked hover crosshair and drag-to-zoom group. */
	isLinkedCursor?: boolean | undefined
	/** What the surface reads to draw over this tile's plot (deploy markers, exemplar dots); absent when it reads nothing. */
	overlays?: TileOverlays<M> | undefined
}>

/** A cell as text: primitives as themselves, objects and arrays as JSON-like text. */
const cellText = (value: unknown): string =>
	typeof value === "string"
		? value
		: typeof value === "number" || typeof value === "boolean" || typeof value === "bigint"
			? String(value)
			: Formatter.format(value)

/**
 * A unitless number, readable but exact: float noise trimmed (`0.1 + 0.2` is `0.3`), 10,000 and up
 * grouped. Strings stay raw: ids, versions (`3.10`) and UInt64 counts arrive as strings.
 */
const plainNumber = (value: unknown): string | undefined =>
	typeof value === "number" && Number.isFinite(value)
		? value.toLocaleString("en-US", {
				useGrouping: Math.abs(value) >= 10_000,
				...(Math.abs(value) < 1 && value !== 0
					? { maximumSignificantDigits: 3 }
					: { maximumFractionDigits: 2 }),
			})
		: undefined

/** Units format numbers (a blank string is none); unitless measures are trimmed, other cells stay raw. */
export const formatCell = (value: unknown, unit?: string): string => {
	if (value === null || value === undefined || (typeof value === "string" && Str.trim(value) === ""))
		return EMPTY_VALUE
	const num = Number(value)
	if (Number.isNaN(num) || unit === undefined || unit === "") return plainNumber(value) ?? cellText(value)
	return formatValueByUnit(num, unit)
}

const isNumericCell = (value: unknown): boolean => typeof value === "number" || isNumericString(value)

const COLUMN_VISIBILITY = [
	"",
	"hidden @min-[220px]/widget:table-cell",
	"hidden @min-[320px]/widget:table-cell",
	"hidden @min-[420px]/widget:table-cell",
	"hidden @min-[520px]/widget:table-cell",
	"hidden @min-[620px]/widget:table-cell",
]

const columnVisibilityClass = (index: number): string =>
	COLUMN_VISIBILITY[Num.ReducerMin.combine(index, Num.decrement(COLUMN_VISIBILITY.length))] ?? ""

/** A widget's decoded display column: an unset key may be undefined. */
type Column = Readonly<{
	field: string
	header: string
	unit?: string | undefined
	width?: number | undefined
	align?: "left" | "center" | "right" | undefined
	hidden?: boolean | undefined
	thresholds?: ReadonlyArray<{ readonly value: number; readonly color: string }> | undefined
}>

const rowsOf = (state: WidgetDataState): ReadonlyArray<Row> =>
	state._tag === "Ready" && state.data !== null && state.data._tag === "Rows" ? state.data.rows : []

const columnsOf = (
	widget: Widget,
	rows: ReadonlyArray<Row>,
	keep: (value: unknown) => boolean,
): ReadonlyArray<Column> => {
	const configured: ReadonlyArray<Column> = widget.display.columns ?? []
	const base =
		configured.length > 0
			? configured
			: Arr.map(
					Arr.filter(Rec.keys(rows[0] ?? {}), (key) => keep(rows[0]?.[key])),
					(key): Column => ({ field: key, header: key }),
				)
	return Arr.filter(base, (column) => column.hidden !== true)
}

const sortableHeader = <M>(h: Html.H<M>, ctx: TileContext<M>, column: Column, isText: boolean) => {
	const align = column.align ?? (isText ? "left" : "right")
	return SortButton(
		h,
		{
			isActive: ctx.tableSort.key === column.field,
			direction: ctx.tableSort.dir,
			align: align === "right" ? "right" : "left",
		},
		[Typography(h, { truncate: true }).children(column.header)],
	).on("click", ctx.onSort(column.field, isText))
}

/** A column's alignment and fixed width, as each of its cells' inline style. */
const cellStyle = (
	column: Column,
	defaultAlign: "left" | "right" = "left",
	extra: Readonly<Record<string, string>> = {},
) =>
	column.width === undefined
		? { textAlign: column.align ?? defaultAlign, ...extra }
		: { textAlign: column.align ?? defaultAlign, width: `${column.width}px`, ...extra }

// The outer cells take the tile header's inset, so the first column starts under the title.
const TILE_TABLE = "[&_:is(th,td):first-child]:ps-3 [&_:is(th,td):last-child]:pe-3"

/**
 * A grouped table is saved with one `value` column, but two queries answer with a column each, named
 * after them. Those take its place, unitless: the saved unit is the first query's.
 */
export const tableColumnsOf = (widget: Widget, rows: ReadonlyArray<Row>): ReadonlyArray<Column> => {
	// A group only one query answered lacks the other's key, so every row is asked.
	const keys = Arr.dedupe(Arr.flatMap(rows, (row) => Rec.keys(row)))
	if ((widget.display.columns ?? []).length === 0)
		return Arr.map(keys, (key): Column => ({ field: key, header: key }))
	const columns = columnsOf(widget, rows, () => true)
	if (keys.length === 0 || keys.includes("value")) return columns
	// The hidden ones count as named, or their data would come back as a column.
	const named = [
		...Arr.map(columns, (column) => column.field),
		...Arr.map(widget.display.columns ?? [], (column) => column.field),
	]
	return Arr.flatMap(columns, (column) =>
		column.field === "value"
			? Arr.map(
					Arr.filter(keys, (key) => !named.includes(key)),
					(key): Column => ({ field: key, header: key, align: column.align }),
				)
			: [column],
	)
}

/** Sortable headers, unit-formatted cells, progressive column reveal. */
const tableTile = <M>(h: Html.H<M>, ctx: TileContext<M>, widget: Widget) => {
	const options = frame(ctx, widget, {
		contentClassName: "flex-1 min-h-0 overflow-auto p-0",
		loadingSkeleton: SkeletonList(h, { rows: 3, rowClassName: "h-6", gap: "2", className: "p-3" }),
	})
	const rows = rowsOf(options.state)
	const rowLimit = dataSourceTransform(widget.dataSource)?.limit
	const truncated = rowLimit !== undefined && rows.length >= rowLimit
	return widgetFrame(h, { ...options, footer: truncated ? `Top ${rowLimit} rows` : undefined }, () => {
		if (rows.length === 0) return [widgetEmptyState(h)]
		const columns = tableColumnsOf(widget, rows)
		const sort = ctx.tableSort
		const textFields = Arr.filter(Rec.keys(rows[0] ?? {}), (field) => !isNumericCell(rows[0]?.[field]))
		const sorted = sortRowsByField(rows, sort)
		return [
			Table(h, { scroll: false, className: TILE_TABLE }).children(
				TableHeader(h, { sticky: true, surface: "card" }).children(
					TableRow(h).children(
						Arr.map(columns, (column, index) => {
							const isText = textFields.includes(column.field)
							return TableHead(
								h,
								[sortableHeader(h, ctx, column, isText)],
								cn("text-xs", columnVisibilityClass(index)),
							)
								.attr(
									"aria-sort",
									sort.key === column.field
										? sort.dir === "asc"
											? "ascending"
											: "descending"
										: "none",
								)
								.attr("style", styleText(cellStyle(column, isText ? "left" : "right")))
						}),
					),
				),
				TableBody(h).children(
					Arr.map(sorted, (row) =>
						TableRow(h).children(
							Arr.map(columns, (column, index) => {
								const value = row[column.field]
								const isNumeric = !textFields.includes(column.field)
								const color = thresholdColor(value, column.thresholds)
								return TableCell(
									h,
									cn("text-xs", isNumeric && "tabular-nums", columnVisibilityClass(index)),
								)
									.attr(
										"style",
										styleText(
											cellStyle(
												column,
												isNumeric ? "right" : "left",
												color === undefined ? {} : { color, fontWeight: "500" },
											),
										),
									)
									.children(formatCell(value, column.unit))
							}),
						),
					),
				),
			),
		]
	})
}

/** `resolveFieldPath`: dotted paths, with attribute maps whose keys contain dots. */
const KNOWN_MAP_FIELDS = ["rootSpan.attributes", "logAttributes", "resourceAttributes", "spanAttributes"]

/** One property of an untyped row value, by name. */
const property = (value: unknown, key: string): unknown =>
	value !== null && typeof value === "object"
		? Option.getOrUndefined(
				Option.map(
					Arr.findFirst(Rec.toEntries(value), ([name]) => name === key),
					([, entry]) => entry,
				),
			)
		: undefined

const nested = (value: unknown, parts: ReadonlyArray<string>): unknown =>
	Arr.reduce(parts, value, (current, part) => property(current, part))

const resolveFieldPath = (row: Row, path: string): unknown => {
	return Option.match(
		Arr.findFirst(KNOWN_MAP_FIELDS, (field) => Str.startsWith(`${field}.`)(path)),
		{
			onNone: () => nested(row, Str.split(".")(path)),
			onSome: (mapField) =>
				property(
					nested(row, Str.split(".")(mapField)),
					Str.slice(Num.increment(mapField.length))(path),
				),
		},
	)
}

/** A list column's text: array items joined with their own formatting, anything else as one cell. */
export const listCellText = (value: unknown, unit?: string): string =>
	Arr.isArray(value)
		? Arr.join(
				Arr.map(value, (item) => (item === null || item === undefined ? "" : cellText(item))),
				", ",
			)
		: formatCell(value, unit)

/** A row's own time as an instant; the warehouse sends it as UTC text without a zone. */
const rowTimeOf = (column: Column, value: unknown): Option.Option<number> =>
	(column.field === "timestamp" || column.field === "startTime") && typeof value === "string"
		? Option.liftPredicate((epochMs: number) => Number.isFinite(epochMs))(toEpochMs(value))
		: Option.none()

const listCell = <M>(h: Html.H<M>, ctx: TileContext<M>, column: Column, index: number, row: Row) => {
	const value = resolveFieldPath(row, column.field)
	const time = rowTimeOf(column, value)
	if (Option.isSome(time))
		return TableCell(h, cn("text-xs whitespace-nowrap", columnVisibilityClass(index)))
			.attr("style", styleText(cellStyle(column)))
			.children(
				Timestamp(h, {
					value: time.value,
					timeZone: ctx.timeZone,
					nowMs: ctx.nowMs ?? time.value,
					withMilliseconds: true,
				}),
			)
	const display = listCellText(value, column.unit)
	const className = cn("text-xs", columnVisibilityClass(index))
	const content: View.Content<M> | string =
		column.field === "traceId" && typeof value === "string" && value !== ""
			? (() => {
					const raw = row.timestamp ?? row.startTime
					const t = typeof raw === "string" ? raw : undefined
					return TextLink(h, {
						href: hrefOf(
							AppRoute.Trace({ traceId: value, search: t === undefined ? {} : { t } }),
						),
						isMono: true,
						weight: "normal",
						isUnderlined: true,
					})
						.attr("target", "_blank")
						.children(shortId(value, "trace"))
				})()
			: column.field === "spanName" && typeof value === "string" && value !== ""
				? TextLink(h, {
						href: hrefOf(
							AppRoute.Traces({
								search: { spanNames: [value], rootOnly: false, ...ctx.readWindow },
							}),
						),
						tone: "inherit",
						className: "inline",
					})
						.attr("target", "_blank")
						.children(display)
				: display
	const isLink =
		(column.field === "traceId" || column.field === "spanName") &&
		typeof value === "string" &&
		value !== ""
	return isLink
		? TableCell(h, className)
				.attr("style", styleText(cellStyle(column)))
				.children(content)
		: TruncatedTableCell(h, cn(className, "max-w-72"))
				.attr("style", styleText(cellStyle(column)))
				.children(TruncatedText(h, { text: display }))
}

/** Raw rows, trace ids and span names as links, with truncated cell bodies and sticky headers. */
const listTile = <M>(h: Html.H<M>, ctx: TileContext<M>, widget: Widget) => {
	const options = frame(ctx, widget, {
		contentClassName: "flex-1 min-h-0 overflow-auto p-0",
		loadingSkeleton: SkeletonList(h, { rows: 5, rowClassName: "h-6", gap: "2", className: "p-3" }),
	})
	return widgetFrame(h, options, () => {
		const rows = rowsOf(options.state)
		if (rows.length === 0) return [widgetEmptyState(h)]
		const columns = columnsOf(
			widget,
			rows,
			(value) =>
				value === null || value === undefined || typeof value !== "object" || Arr.isArray(value),
		)
		return [
			Table(h, { scroll: false, className: TILE_TABLE }).children(
				TableHeader(h, { sticky: true, surface: "card" }).children(
					TableRow(h).children(
						Arr.map(columns, (column, index) =>
							TableHead(h, [column.header], cn("text-xs", columnVisibilityClass(index))).attr(
								"style",
								styleText(cellStyle(column)),
							),
						),
					),
				),
				TableBody(h).children(
					Arr.map(rows, (row) =>
						TableRow(h).children(
							Arr.map(columns, (column, index) => listCell(h, ctx, column, index, row)),
						),
					),
				),
			),
		]
	})
}

/** A static note, no data state; empty reads as a prompt to edit. */
const markdownTile = <M>(h: Html.H<M>, ctx: TileContext<M>, widget: Widget) => {
	const content = widget.display.markdown?.content ?? ""
	return widgetShell(
		h,
		{
			widgetId: widget.id,
			title: titleOf(ctx, widget.display.title, "Note"),
			description: descriptionOf(ctx, widget.display.description),
			isEdit: ctx.isEdit,
			hasGrip: ctx.hasGrip,
			menu: ctx.menu,
			isMenuOpen: ctx.isMenuOpen,
			timeRangeLabel: timeRangeLabelOf(ctx, widget),
			contentClassName: "flex-1 min-h-0 overflow-auto px-3 pb-3",
		},
		[
			Str.trim(content) === ""
				? Typography(h, { size: "xs", tone: "muted", as: "div", className: "italic" }).children(
						"Empty note. Edit to add markdown content.",
					)
				: MarkdownNote(h, { key: widget.id, props: { content } }),
		],
	)
}

/** The segmented dial; one `glowId` per tile. */
const gaugeTile = <M>(h: Html.H<M>, ctx: TileContext<M>, widget: Widget) => {
	const options = frame(ctx, widget, {
		contentClassName: "flex-1 min-h-0 flex items-center justify-center p-1 @min-[200px]/widget:p-2",
		loadingSkeleton: ChartSkeleton(h, "gauge"),
	})
	return widgetFrame(h, options, () => {
		const data = options.state._tag === "Ready" ? options.state.data : null
		const value = data === null ? undefined : data._tag === "Value" ? data.value : data.rows
		return [
			gaugeDial(h, `gauge-${widget.id}`, value, {
				min: widget.display.gauge?.min,
				max: widget.display.gauge?.max,
				unit: widget.display.unit,
				prefix: widget.display.prefix,
				suffix: widget.display.suffix,
				thresholds: widget.display.thresholds,
			}),
		]
	})
}

export const widgetTile = <M>(h: Html.H<M>, ctx: TileContext<M>, widget: Widget) => {
	switch (widget.visualization) {
		case "stat":
			return statTile(h, ctx, widget)
		case "gauge":
			return gaugeTile(h, ctx, widget)
		case "table":
			return tableTile(h, ctx, widget)
		case "list":
			return listTile(h, ctx, widget)
		case "markdown":
			return markdownTile(h, ctx, widget)
		case "pie":
		case "histogram":
		case "heatmap":
		case "funnel":
		case "paths":
		case "hbar":
			return chartWidgetTile(h, ctx, widget, CHART_WIDGETS[widget.visualization])
		default:
			return chartWidgetTile(h, ctx, widget, CHART_WIDGETS.chart)
	}
}
