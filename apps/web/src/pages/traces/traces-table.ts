// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The traces table: its columns, rows, virtualizer, peek clicks, footer and empty states. */
import { Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { parseWarehouseDateTime } from "@maple/query-client/datetime"
import { formatCost } from "@maple/agent-sessions"
import { formatDuration, formatNumber, pluralize } from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import {
	batchedOnChange,
	DOM_OPTIONS,
	type Instance,
	measureRow,
	rowMountObserver,
	sameRows,
	virtualizerStream,
} from "@maple/views/lib/virtualizer.helpers"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ExcludedEmptyHint } from "@maple/views/kit/filters/ExcludedEmptyHint"
import { HttpSpanLabel } from "@maple/views/kit/HttpSpanLabel"
import { ListFooter, LoadingMoreRow } from "@maple/views/kit/ListFooter"
import { rowFocusAttributes } from "@maple/views/kit/RowFocus"
import { HStack, VStack } from "@maple/views/kit/Stack"
import {
	ariaSort,
	LaneTableCell,
	RowLink,
	SortButton,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { TableSkeleton } from "@maple/views/kit/TableSkeleton"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { ServicePills, TraceStatusBadge } from "@maple/views/kit/TraceBadges"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { LatencyValue } from "@maple/views/kit/Values"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Virtualizer } from "@tanstack/virtual-core"
import { Number as Num, Array as Arr, Effect, Queue, Schema, Stream, String as Str, Option } from "effect"
import { ListRelativeTime } from "../../kit/RelativeTime"
import { RowIdLink } from "../../kit/RowIdLink"
import { type TraceGenAi, TraceRow } from "../../queries/traces"
import { TracesSearch } from "../../route/search"
import { canSortByDuration, type Search, SortKey, traceHrefFrom } from "./list-derive"

/** One rendered row of the virtual window. */
export const VirtualRow = Schema.Struct({ index: Schema.Number, start: Schema.Number, end: Schema.Number })
export type VirtualRow = typeof VirtualRow.Type

/** Shared by the table, the skeleton and the header. */
export const COLUMNS = [
	{ id: "traceId", header: "Trace ID", width: 100, skeleton: "w-16" },
	{ id: "rootSpan", header: "Root span", skeleton: "w-40" },
	{
		id: "services",
		header: "Services",
		width: 160,
		skeleton: "w-24",
		responsive: "hidden @min-[680px]/page:table-cell",
	},
	{
		id: "spanCount",
		header: "Spans",
		width: 84,
		skeleton: "w-8",
		responsive: "hidden @min-[560px]/page:table-cell",
	},
	{
		id: "durationMs",
		header: "Duration",
		width: 100,
		skeleton: "w-16",
		responsive: "hidden @min-[480px]/page:table-cell",
	},
	{ id: "status", header: "Status", width: 80, skeleton: "w-12" },
] as const satisfies ReadonlyArray<{
	id: string
	header: string
	skeleton: string
	width?: number
	responsive?: string
}>

/**
 * Model, tokens and cost of a trace's GenAI spans, ahead of Status: the tokens sit under the model,
 * so the root span keeps its room. Drawn only while a loaded row has some, so a list with no GenAI
 * trace keeps the columns it had.
 */
const GENAI_COLUMNS = [
	{
		id: "genAiModel",
		header: "Model",
		width: 150,
		skeleton: "w-20",
		responsive: "hidden @min-[800px]/page:table-cell",
	},
	{
		id: "genAiCost",
		header: "Cost",
		width: 72,
		skeleton: "w-10",
		responsive: "hidden @min-[700px]/page:table-cell",
	},
] as const

type Column = (typeof COLUMNS)[number] | (typeof GENAI_COLUMNS)[number]

const WITH_GENAI: ReadonlyArray<Column> = [
	...Arr.filter(COLUMNS, (column) => column.id !== "status"),
	...GENAI_COLUMNS,
	...Arr.filter(COLUMNS, (column) => column.id === "status"),
]

/** Whether any loaded row holds GenAI spans: what turns the two columns on. */
export const hasGenAiRows = (rows: ReadonlyArray<TraceRow>): boolean =>
	Arr.some(rows, (row) => row.genAi !== null)

const columnsFor = (showGenAi: boolean): ReadonlyArray<Column> => (showGenAi ? WITH_GENAI : COLUMNS)

const responsiveOf = (column: Column): string | undefined =>
	"responsive" in column ? column.responsive : undefined
const widthOf = (column: Column): number | undefined => ("width" in column ? column.width : undefined)

export const LoadingTable = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "4", grow: true, className: "min-h-0" }).children(
		TableSkeleton(h, {
			rows: 10,
			rowClassName: "h-11",
			tableClassName: "w-full table-fixed",
			columns: Arr.map(COLUMNS, (column) => {
				const responsive = responsiveOf(column)
				const width = widthOf(column)
				return {
					header: column.header,
					...Option.match(Option.fromUndefinedOr(responsive), {
						onNone: () => undefined,
						onSome: (responsive) => ({ headClassName: responsive, cellClassName: responsive }),
					}),
					skeleton: column.skeleton,
					...Option.match(Option.fromUndefinedOr(width), {
						onNone: () => undefined,
						onSome: (width) => ({ width }),
					}),
				}
			}),
		}),
	)

export type TableMessages<M> = Readonly<{
	onSort: (key: SortKey) => M
	onPeekRow: (index: number) => M
	onOpenRow: (index: number) => M
	onRetryNextPage: M
	onShowNoise: M
}>

/**
 * The columns a click sorts by. The per-span list has no trace to count, so its Spans stays plain;
 * Duration does while a span count bound or a root filter has the trace index answer the list.
 */
const sortKeyOf = (column: Column, search: Search): SortKey | undefined => {
	if (column.id === "durationMs") return canSortByDuration(search) ? "durationMs" : undefined
	return column.id === "spanCount" && (search.rootOnly ?? true) ? "spanCount" : undefined
}

const Header = <M>(
	h: Html.H<M>,
	search: Search,
	columns: ReadonlyArray<Column>,
	messages: TableMessages<M>,
) => {
	const sortBy = search.sortBy ?? "timestamp"
	const sortDir = search.sortDir ?? "desc"
	return TableHeader(h, { sticky: true, className: "z-20" }).children(
		TableRow(h).children(
			Arr.map(columns, (column) => {
				const width = widthOf(column)
				const sortKey = sortKeyOf(column, search)
				return TableHead(
					h,
					[
						sortKey === undefined
							? column.header
							: SortButton(h, { isActive: sortBy === sortKey, direction: sortDir }, [
									column.header,
								]).on("click", messages.onSort(sortKey)),
					],
					cn("px-2", responsiveOf(column)),
				).attrs({
					...ariaSort(column.id === sortBy, sortDir),
					style: Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(width), (width) => `width: ${width}px`),
					),
				})
			}),
		),
	)
}

const Spacer = <M>(h: Html.H<M>, key: string, height: number) =>
	TableRow(h, "border-0 hover:bg-transparent active:bg-transparent")
		.key(key)
		.attrs({ "aria-hidden": "true", style: `height: ${height}px` })
		.children(TableCell(h, "p-0"))

/** The trace page, keeping the list's search, with the row's own span pre-selected when it is not the root. */
export const traceHref = (search: Search, row: TraceRow): string =>
	traceHrefFrom(search, row.traceId, row.startTime, row.isRootSpan ? undefined : row.spanId)

const displayName = (row: TraceRow): string => {
	const name = row.rootName !== "" ? row.rootName : row.rootSpanName !== "" ? row.rootSpanName : "Unknown"
	const screenName = row.rootAttributes["screen.name"]
	return screenName !== undefined && screenName !== "" && !Str.includes(screenName)(name)
		? `${name} · ${screenName}`
		: name
}

const CELL = "p-2 whitespace-normal leading-normal"

/** What the marker on a trace with no stored root says on hover. */
export const ROOTLESS_HINT =
	"No root span is stored within an hour of the window. This row shows the earliest span that was."

/** A trace's marker when no root span is stored for it, in the look of the kit's other span notes. */
const RootlessMark = <M>(h: Html.H<M>) =>
	Badge(h, { variant: "muted", size: "dense", weight: "normal" })
		.attr("title", ROOTLESS_HINT)
		.children("no root")

const RootSpanCell = <M>(
	h: Html.H<M>,
	row: TraceRow,
	index: number,
	timeZone: string,
	nowMs: number,
	search: Search,
) => {
	const epochMs = parseWarehouseDateTime(row.startTime)
	const stamp = formatTimestampInTimezone(epochMs, { timeZone })
	const duration = formatDuration(row.durationMs)
	return TableCell(h, CELL).children(
		VStack(h, { shrink: true }).children(
			// A plain click peeks (`TrackPeekClicks`); modified, middle and right clicks follow the link.
			RowLink(h, { href: traceHref(search, row), label: `Open trace ${row.traceId}` }).attrs({
				"data-peek-index": String(index),
				tabindex: "-1",
			}),
			row.rootless
				? HStack(h, { gap: "1.5", align: "center", shrink: true }).children(
						h.span.class("min-w-0").children(
							HttpSpanLabel(h, {
								spanName: displayName(row),
								spanAttributes: row.rootAttributes,
								spanKind: row.rootKind,
								textClassName: "text-xs",
							}),
						),
						RootlessMark(h),
					)
				: HttpSpanLabel(h, {
						spanName: displayName(row),
						spanAttributes: row.rootAttributes,
						spanKind: row.rootKind,
						textClassName: "text-xs",
					}),
			TruncatedText(
				h,
				{ text: stamp, tooltip: "none", className: typographyClass({ size: "3xs", tone: "muted" }) },
				[
					h.span
						.class("hidden @min-[480px]/page:inline")
						.children(Timestamp(h, { value: epochMs, timeZone, nowMs }), " "),
					Typography(h, { tone: "subtle" }).children(
						"(",
						ListRelativeTime(h, { value: epochMs, nowMs, timeZone }),
						")",
					),
					h.span.class("@min-[480px]/page:hidden").children(" · ", duration),
				],
			),
		),
	)
}

/** What the Model cell says: the one model, or how many the trace ran on. */
export const genAiModelLabel = (models: ReadonlyArray<string>): string =>
	models.length > 1 ? `${models.length} models` : (models[0] ?? "")

const GENAI_COST_HINT = "As the instrumentation priced the calls"

const wholeNumber = (value: number): string => value.toLocaleString("en-US")

const tokensHint = (genAi: TraceGenAi): string =>
	`${wholeNumber(genAi.inputTokens)} input and ${wholeNumber(genAi.outputTokens)} output tokens, ${wholeNumber(genAi.totalTokens)} with cache and reasoning`

/** The two GenAI cells of a row, empty on a trace with no GenAI span. */
const GenAiCells = <M>(h: Html.H<M>, row: TraceRow) => {
	const genAi = row.genAi
	const models = genAi?.models ?? []
	return [
		TableCell(h, cn(CELL, "hidden @min-[800px]/page:table-cell")).children(
			genAi === null
				? ""
				: VStack(h, { shrink: true }).children(
						models.length > 0 &&
							h.span.attrs({ class: "min-w-0", title: Arr.join(models, ", ") }).children(
								TruncatedText(h, {
									text: genAiModelLabel(models),
									tooltip: "none",
									className: typographyClass({ size: "xs" }),
								}),
							),
						genAi.totalTokens > 0 &&
							h.span.attrs({ class: "min-w-0", title: tokensHint(genAi) }).children(
								TruncatedText(h, {
									text: `${formatNumber(genAi.inputTokens)} → ${formatNumber(genAi.outputTokens)} tok`,
									tooltip: "none",
									className: typographyClass({ size: "3xs", tone: "muted" }),
								}),
							),
					),
		),
		TableCell(h, cn(CELL, "hidden @min-[700px]/page:table-cell")).children(
			genAi === null || genAi.cost === 0
				? ""
				: Typography(h, { size: "xs", tone: "muted" })
						.attr("title", GENAI_COST_HINT)
						.children(formatCost(genAi.cost)),
		),
	]
}

export type RowState = Readonly<{
	search: Search
	isFocused: boolean
	isActive: boolean
	isMobile: boolean
	/** The list draws the GenAI columns: a loaded row has GenAI spans. */
	showGenAi: boolean
}>

/** One trace row; keyed by index so a scrolled-in row is a new node the virtualizer measures. */
export const TraceRowView = <M>(
	h: Html.H<M>,
	row: TraceRow,
	index: number,
	timeZone: string,
	nowMs: number,
	state: RowState,
	messages: Pick<TableMessages<M>, "onPeekRow" | "onOpenRow">,
) =>
	TableRow(
		h,
		cn(
			state.isActive && "bg-surface-strong",
			"hover:bg-surface-sunken active:bg-surface-sunken cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
		),
	)
		.key(`row-${index}`)
		.attrs({ ...rowFocusAttributes(state.isFocused), "data-index": String(index), tabindex: "0" })
		.on(
			"keydown",
			({ key }) =>
				key === "Enter" || key === " "
					? state.isMobile
						? messages.onOpenRow(index)
						: messages.onPeekRow(index)
					: undefined,
			{ preventDefault: true },
		)
		.children(
			LaneTableCell(h, state.isActive, CELL).children(
				RowIdLink(h, traceHref(state.search, row)).children(shortId(row.traceId, "trace")),
			),
			RootSpanCell(h, row, index, timeZone, nowMs, state.search),
			TableCell(h, cn(CELL, "hidden @min-[680px]/page:table-cell")).children(
				ServicePills(h, row.services) ?? "",
			),
			TableCell(h, cn(CELL, "hidden @min-[560px]/page:table-cell")).children(
				Typography(h, { size: "xs", tone: "muted", mono: true }).children(
					formatNumber(row.spanCount),
				),
			),
			TableCell(h, cn(CELL, "hidden @min-[480px]/page:table-cell")).children(
				LatencyValue(h, { ms: row.durationMs, className: "text-xs" }),
			),
			state.showGenAi ? GenAiCells(h, row) : [],
			TableCell(h, CELL).children(
				TraceStatusBadge(h, { hasError: row.hasError, httpStatusCode: row.httpStatusCode }),
			),
		)

/** `TraceRowView` with flat arguments, for `h.lazy` to compare. */
const LazyTraceRow = <M>(
	h: Html.H<M>,
	row: TraceRow,
	index: number,
	timeZone: string,
	nowMs: number,
	search: Search,
	isFocused: boolean,
	isActive: boolean,
	isMobile: boolean,
	showGenAi: boolean,
	messages: Pick<TableMessages<M>, "onPeekRow" | "onOpenRow">,
) =>
	TraceRowView(
		h,
		row,
		index,
		timeZone,
		nowMs,
		{ search, isFocused, isActive, isMobile, showGenAi },
		messages,
	)

/** The hidden-noise tally after the footer count, with the way back. */
const NoiseNote = <M>(h: Html.H<M>, hidden: number, onShow: M) =>
	h.span.children(
		" · ",
		formatNumber(hidden),
		" single-span noise ",
		pluralize(hidden, "trace"),
		" hidden ",
		Button(
			h,
			{
				variant: "link",
				size: "xs",
				className:
					"h-auto p-0 underline decoration-primary-a3 hover:decoration-primary active:decoration-primary",
			},
			["show"],
		).on("click", onShow),
	)

/** The scroller carries the row count, so the Mount sees every new page without re-mounting. */
const COUNT_ATTRIBUTE = "trace-count"
const ROW_HEIGHT = 44
const OVERSCAN = 10

const rowsOf = (scroller: HTMLElement): ReadonlyArray<HTMLElement> =>
	Arr.fromIterable(scroller.querySelectorAll<HTMLElement>("tbody > tr[data-index]"))

const countOf = (scroller: HTMLElement): number =>
	Number(scroller.getAttribute(`data-${COUNT_ATTRIBUTE}`) ?? "0")

export type TracesWindow = Readonly<{ rows: ReadonlyArray<VirtualRow>; totalSize: number }>

type VirtualizerState = {
	count: number
	rows: ReadonlyArray<VirtualRow>
	totalSize: number
	isMeasuring: boolean
}

/**
 * A @tanstack/virtual-core virtualizer over the scroller, measuring every mounted row, as the
 * Foldkit page's `virtualize`. Changes raised while measuring are batched to a microtask.
 */
const virtualize = (scroller: HTMLElement): Stream.Stream<TracesWindow> =>
	virtualizerStream<TracesWindow>((offer) => {
		const state: VirtualizerState = {
			count: countOf(scroller),
			rows: [],
			totalSize: -1,
			isMeasuring: false,
		}
		const emitWindow = (instance: Instance) => {
			const rows = Arr.map(instance.getVirtualItems(), (item) => ({
				index: item.index,
				start: item.start,
				end: item.end,
			}))
			const totalSize = instance.getTotalSize()
			if (totalSize === state.totalSize && sameRows(rows, state.rows)) return
			state.rows = rows
			state.totalSize = totalSize
			offer({ rows, totalSize })
		}
		const onChange = batchedOnChange(state, emitWindow)
		const options = () => ({
			count: state.count,
			getScrollElement: () => scroller,
			estimateSize: () => ROW_HEIGHT,
			overscan: OVERSCAN,
			...DOM_OPTIONS,
			onChange,
		})
		const virtualizer: Instance = new Virtualizer<HTMLElement, HTMLElement>(options())
		const measure = measureRow(state, virtualizer)
		const rowObserver = rowMountObserver(virtualizer, measure)
		const observeBody = () => {
			const body = scroller.querySelector("tbody")
			if (body !== null) rowObserver.observe(body, { childList: true })
		}
		const countObserver = new MutationObserver(() => {
			state.count = countOf(scroller)
			virtualizer.setOptions(options())
			rowObserver.disconnect()
			observeBody()
			virtualizer._willUpdate()
			emitWindow(virtualizer)
		})
		countObserver.observe(scroller, { attributes: true, attributeFilter: [`data-${COUNT_ATTRIBUTE}`] })
		observeBody()
		Arr.forEach(rowsOf(scroller), measure)
		const unmount = virtualizer._didMount()
		virtualizer._willUpdate()
		emitWindow(virtualizer)
		return () => {
			countObserver.disconnect()
			rowObserver.disconnect()
			unmount()
		}
	})

/** On the table's scroller: each new virtual window. */
export const VirtualizeTraces = Mount.makeStream("VirtualizeTraces", {}, (scroller: HTMLElement) =>
	virtualize(scroller),
)

/** Below `md`, as the shell's `MOBILE_QUERY` reads it. */
export const MOBILE_QUERY = "(max-width: 767px)"

/**
 * A plain click on a row's stretched link peeks; a modified, middle or right click still follows
 * it, and below `md` a tap opens the trace page.
 */
export const TrackPeekClicks = Mount.makeStream("TrackTracesPeekClicks", {}, (element: HTMLElement) =>
	Stream.callback<number>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const onClick = (event: MouseEvent) => {
					const isPlain =
						event.button === 0 &&
						!event.metaKey &&
						!event.ctrlKey &&
						!event.shiftKey &&
						!event.altKey
					const link =
						event.target instanceof Element ? event.target.closest("a[data-peek-index]") : null
					const index = Number(link?.getAttribute("data-peek-index") ?? Number.NaN)
					if (!isPlain || window.matchMedia(MOBILE_QUERY).matches || !Number.isInteger(index))
						return
					event.preventDefault()
					Queue.offerUnsafe(queue, index)
				}
				element.addEventListener("click", onClick)
				return onClick
			}),
			(onClick) => Effect.sync(() => element.removeEventListener("click", onClick)),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

export type LoadedTableInput = Readonly<{
	rows: ReadonlyArray<TraceRow>
	virtualRows: ReadonlyArray<VirtualRow>
	totalSize: number
	search: Search
	timeZone: string
	nowMs: number
	focusedIndex: number | null
	/** The peeked row, highlighted while its sheet is open. */
	activeIndex: number | null
	isMobile: boolean
	isWaiting: boolean
	isFetchingMore: boolean
	isNextFailed: boolean
	isCapped: boolean
	hasMore: boolean
	hiddenCount: number
}>

export type LoadedTableEvents<M> = TableMessages<M> &
	Readonly<{
		onWindow: (window: TracesWindow) => M
		onPeekClick: (index: number) => M
	}>

export const LoadedTable = <M>(h: Html.H<M>, input: LoadedTableInput, messages: LoadedTableEvents<M>) => {
	const count = input.rows.length
	const showGenAi = hasGenAiRows(input.rows)
	const columns = columnsFor(showGenAi)
	const tally = {
		shown: count,
		noun: "traces",
		isCapped: input.isCapped,
		hasMore: input.hasMore,
		align: "start",
		className: "p-0",
	} as const
	const first = input.virtualRows[0]
	const last = input.virtualRows[Num.decrement(input.virtualRows.length)]
	return VStack(h, { grow: true, gap: "4", className: cn("min-h-0", refreshingClass(input.isWaiting)) })
		.attrs({ "aria-busy": input.isWaiting ? "true" : undefined })
		.onMount(TrackPeekClicks().pipe(Mount.map(messages.onPeekClick)))
		.children(
			h.div
				.attrs({
					class: "flex-1 min-h-0 overflow-auto rounded-md border",
					[`data-${COUNT_ATTRIBUTE}`]: String(count),
				})
				.onMount(VirtualizeTraces().pipe(Mount.map(messages.onWindow)))
				.children(
					Table(h, { scroll: false, className: "table-fixed", ariaLabel: "Traces" }).children(
						Header(h, input.search, columns, messages),
						TableBody(h).children(
							first !== undefined && Spacer(h, "spacer-before", first.start),
							Arr.flatMap(input.virtualRows, (item) => {
								const row = input.rows[item.index]
								return row === undefined
									? []
									: [
											// Built again only when the row or what it reads changes, so a
											// re-render (a reload's busy state) reuses the window's rows.
											h.lazy(
												LazyTraceRow<M>,
												row,
												item.index,
												input.timeZone,
												input.nowMs,
												input.search,
												input.focusedIndex === item.index,
												input.activeIndex === item.index,
												input.isMobile,
												showGenAi,
												messages,
											),
										]
							}),
							last !== undefined &&
								Spacer(h, "spacer-after", Num.subtract(input.totalSize, last.end)),
							input.isFetchingMore &&
								TableRow(h, "hover:bg-transparent active:bg-transparent")
									.key("loading-more")
									.children(
										TableCell(h, "p-2")
											.attr("colspan", String(columns.length))
											.children(LoadingMoreRow(h, "Loading more traces…")),
									),
						),
					),
				),
			HStack(h, {
				align: "center",
				wrap: true,
				className: "shrink-0 gap-x-1 text-xs text-muted-foreground",
			}).children(
				// A later page that failed is said here, with its retry.
				input.isNextFailed
					? ListFooter(h, {
							...tally,
							isFailed: true,
							onLoadMore: messages.onRetryNextPage,
							children: [h.span.children("Couldn't load more traces")],
						})
					: ListFooter(h, tally),
				input.hiddenCount > 0 && NoiseNote(h, input.hiddenCount, messages.onShowNoise),
			),
		)
}

/** The empty state's exclusions hint. */
export const ExclusionsHint = <M>(h: Html.H<M>, excluded: ReadonlyArray<string>, onClear: M) =>
	ExcludedEmptyHint(h, { excluded, onClear, className: "mx-auto max-w-lg" })

// --- the table component -------------------------------------------------------------------------

/** Rows from the end of the loaded list that ask for the next page. */
export const FETCH_THRESHOLD = 20

/** The window reaches within `FETCH_THRESHOLD` rows of the loaded list's end. */
export const nearsEndOf = (virtualRows: ReadonlyArray<VirtualRow>, count: number): boolean => {
	const last = virtualRows[Num.decrement(virtualRows.length)]
	return last !== undefined && last.index >= Num.subtract(count, FETCH_THRESHOLD)
}

export const TracesTableProps = Schema.Struct({
	rows: Schema.Array(TraceRow),
	search: TracesSearch,
	timeZone: Schema.String,
	nowMs: Schema.Number,
	focusedIndex: Schema.NullOr(Schema.Number),
	activeIndex: Schema.NullOr(Schema.Number),
	isMobile: Schema.Boolean,
	isWaiting: Schema.Boolean,
	isFetchingMore: Schema.Boolean,
	isNextFailed: Schema.Boolean,
	isCapped: Schema.Boolean,
	hasMore: Schema.Boolean,
	hiddenCount: Schema.Number,
	/** The window drawn before the virtualizer reports one (a seed: tests and lab stills). */
	initialWindow: Schema.optional(Schema.Array(VirtualRow)),
})
export type TracesTableProps = typeof TracesTableProps.Type

export const TracesTableModel = Schema.Struct({
	/** The virtualizer's window over the loaded rows, as the scroller's mount reports it. */
	virtualRows: Schema.Array(VirtualRow),
	totalSize: Schema.Number,
})
export type TracesTableModel = typeof TracesTableModel.Type

export const TracesTableMessage = UiSchema.TaggedEnum({
	ChangedWindow: { rows: Schema.Array(VirtualRow), totalSize: Schema.Number },
	ClickedSort: { key: SortKey },
	PickedRow: { index: Schema.Number },
	OpenedRow: { index: Schema.Number },
	ClickedRetryNextPage: {},
	ClickedShowNoise: {},
})
export type TracesTableMessage = typeof TracesTableMessage.Type

export const TracesTableEvents = UiSchema.TaggedEnum({
	ClickedSort: { key: SortKey },
	/** A row was peeked (a click or Enter on a wide screen). */
	PickedRow: { index: Schema.Number },
	/** A row asked for its trace page (Enter below `md`). */
	OpenedRow: { index: Schema.Number },
	ClickedRetryNextPage: {},
	ClickedShowNoise: {},
	/** The window came within `FETCH_THRESHOLD` rows of the end: the page may load the next one. */
	NearedEnd: {},
})
export type TracesTableEvents = typeof TracesTableEvents.Type

/** One object for every render: the rows' memo (`h.lazy`) compares it. */
const TABLE_MESSAGES: LoadedTableEvents<TracesTableMessage> = {
	onSort: (key) => TracesTableMessage.ClickedSort({ key }),
	onPeekRow: (index) => TracesTableMessage.PickedRow({ index }),
	onOpenRow: (index) => TracesTableMessage.OpenedRow({ index }),
	onRetryNextPage: TracesTableMessage.ClickedRetryNextPage(),
	onShowNoise: TracesTableMessage.ClickedShowNoise(),
	onWindow: ({ rows, totalSize }) => TracesTableMessage.ChangedWindow({ rows, totalSize }),
	onPeekClick: (index) => TracesTableMessage.PickedRow({ index }),
}

const TracesTableDef = Html.component({
	name: "TracesTable",
	props: TracesTableProps,
	model: TracesTableModel,
	message: TracesTableMessage,
	events: TracesTableEvents,
})

/**
 * The loaded table, holding its virtual window: a scroll re-renders this, not the page, which
 * hears only `NearedEnd` and the rows' clicks.
 */
export const TracesTable = TracesTableDef.make({
	init: ({ props }) => {
		const seed = props.initialWindow ?? []
		return { virtualRows: seed, totalSize: seed[Num.decrement(seed.length)]?.end ?? 0 }
	},
	update: {
		ChangedWindow: ($, { rows, totalSize }) => {
			const next = $.evolve({ virtualRows: rows, totalSize })
			return nearsEndOf(rows, $.props.rows.length) ? next.emit(TracesTableEvents.NearedEnd()) : next
		},
		ClickedSort: ($, { key }) => $.emit(TracesTableEvents.ClickedSort({ key })),
		PickedRow: ($, { index }) => $.emit(TracesTableEvents.PickedRow({ index })),
		OpenedRow: ($, { index }) => $.emit(TracesTableEvents.OpenedRow({ index })),
		ClickedRetryNextPage: ($) => $.emit(TracesTableEvents.ClickedRetryNextPage()),
		ClickedShowNoise: ($) => $.emit(TracesTableEvents.ClickedShowNoise()),
	},
	view: (h, model) => {
		const { initialWindow: _seed, ...props } = h.props
		return LoadedTable(
			h,
			{ ...props, virtualRows: model.virtualRows, totalSize: model.totalSize },
			TABLE_MESSAGES,
		)
	},
})
