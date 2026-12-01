import { canWidenTimeRange } from "../../kit/time-controls"
import { peekPosition } from "./peek"
import { MountPeekRows } from "./command"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { AsyncData } from "foldkit"
import { createKeyedLazy, type Html, type HtmlBuilder } from "foldkit/html"
import { errorState } from "@maple/views/ui/error-state"
import { excludedEmptyHint } from "@maple/views/ui/filters/excluded-empty-hint"
import { listFooter, loadingMoreRow } from "@maple/views/ui/list-footer"
import {
	ariaSort,
	sortButton,
	table,
	tableBody,
	tableCell,
	tableHead,
	tableHeader,
	tableRow,
} from "@maple/views/ui/table"
import { tableSkeleton } from "@maple/views/ui/table-skeleton"
import { signalEmptyState } from "../../kit/signal-empty-state"
import { presenceOf } from "@maple/views/data/signal-presence"
import { isFiltered, type TraceFilterChip, traceFilterChips } from "./derive"
import { Message, type SortKey } from "./message"
import type { Model } from "./model"
import { allRows, DEFAULT_PRESET, hasNextPage, hiddenCount, isCapped } from "./update"
import { noiseNote, traceRow } from "./view-row"
import { COUNT_ATTRIBUTE, VirtualizeTraces } from "./virtualize"
import { Array as Arr } from "effect"
import { hstack, vstack } from "@maple/views/ui/stack"

/** Shared by the table, the skeleton and the header. */
const COLUMNS = [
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
		width: 70,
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

const responsiveOf = (column: (typeof COLUMNS)[number]): string | undefined =>
	"responsive" in column ? column.responsive : undefined
const widthOf = (column: (typeof COLUMNS)[number]): number | undefined =>
	"width" in column ? column.width : undefined

const loadingState = (h: HtmlBuilder<Message>): Html =>
	vstack(h, { gap: "4", grow: true, className: "min-h-0" }, [
		tableSkeleton(h, {
			rows: 10,
			rowClassName: "h-11",
			tableClassName: "w-full table-fixed",
			columns: Arr.map(COLUMNS, (column) => {
				const responsive = responsiveOf(column)
				const width = widthOf(column)
				return {
					header: column.header,
					...(responsive !== undefined && { headClassName: responsive, cellClassName: responsive }),
					skeleton: column.skeleton,
					...(width !== undefined && { width }),
				}
			}),
		}),
	])

/** A sortable column header, no hint. */
const sortableHeader = (h: HtmlBuilder<Message>, label: string, sortKey: SortKey, model: Model): Html =>
	sortButton(
		h,
		{
			isActive: (model.search.sortBy ?? "timestamp") === sortKey,
			direction: model.search.sortDir ?? "desc",
			onClick: Message.ClickedSort({ key: sortKey }),
		},
		[label],
	)

const header = (h: HtmlBuilder<Message>, model: Model): Html => {
	const sortBy = model.search.sortBy ?? "timestamp"
	const sortDir = model.search.sortDir ?? "desc"
	return tableHeader(
		h,
		[
			tableRow(
				h,
				Arr.map(COLUMNS, (column) => {
					const width = widthOf(column)
					return tableHead(
						h,
						[
							column.id === "durationMs"
								? sortableHeader(h, column.header, "durationMs", model)
								: column.header,
						],
						cn("px-2", responsiveOf(column)),
						[
							...ariaSort(h, column.id === sortBy, sortDir),
							...(width === undefined ? [] : [h.Style({ width: `${width}px` })]),
						],
					)
				}),
			),
		],
		{ sticky: true, className: "z-20" },
	)
}

const spacer = (h: HtmlBuilder<Message>, key: string, height: number): Html =>
	tableRow(h, [tableCell(h, [], "p-0")], "border-0 hover:bg-transparent active:bg-transparent", [
		h.Key(key),
		h.AriaHidden(true),
		h.Style({ height: `${height}px` }),
	])

/** One trace row from positional args, so the keyed slot below can compare each by reference. */
const rowView = (
	h: HtmlBuilder<Message>,
	row: Parameters<typeof traceRow>[1],
	index: number,
	timeZone: string,
	nowMs: number,
	search: Model["search"],
	isFocused: boolean,
	isActive: boolean,
	isMobile: boolean,
): Html => traceRow(h, row, index, timeZone, nowMs, { search, isFocused, isActive, isMobile })

// Keyed by list position: a scroll step rebuilds only the rows entering the window.
const lazyRow = createKeyedLazy()

/** Spacers around the rendered window, then the loading row. */
const body = (h: HtmlBuilder<Message>, model: Model, timeZone: string, isMobile: boolean): Html => {
	const rows = allRows(model)
	const activeIndex = isMobile ? null : (peekPosition(model)?.index ?? null)
	const first = model.virtualRows[0]
	const last = model.virtualRows.at(-1)
	return tableBody(h, [
		...(first === undefined ? [] : [spacer(h, "spacer-before", first.start)]),
		...Arr.flatMap(model.virtualRows, (item) => {
			const row = rows[item.index]
			return row === undefined
				? []
				: [
						lazyRow(item.index, rowView, [
							h,
							row,
							item.index,
							timeZone,
							model.nowMs,
							model.search,
							model.focusedIndex === item.index,
							activeIndex === item.index,
							isMobile,
						]),
					]
		}),
		...(last === undefined ? [] : [spacer(h, "spacer-after", model.totalSize - last.end)]),
		...(model.pagination.isFetching
			? [
					tableRow(
						h,
						[
							tableCell(h, [loadingMoreRow(h, "Loading more traces…")], "p-2", [
								h.Attribute("colspan", String(COLUMNS.length)),
							]),
						],
						"hover:bg-transparent active:bg-transparent",
						[h.Key("loading-more")],
					),
				]
			: []),
	])
}

const loadedTable = (
	h: HtmlBuilder<Message>,
	model: Model,
	timeZone: string,
	isWaiting: boolean,
	isMobile: boolean,
): Html => {
	const count = allRows(model).length
	const hidden = hiddenCount(model)
	const tally = {
		shown: count,
		noun: "traces",
		isCapped: isCapped(model),
		hasMore: hasNextPage(model),
		align: "start",
		className: "p-0",
	} as const
	return h.div(
		[
			h.Class(cn("flex min-h-0 flex-1 flex-col gap-4", refreshingClass(isWaiting))),
			...(isWaiting ? [h.AriaBusy(true)] : []),
			h.OnMount(MountPeekRows()),
		],
		[
			h.div(
				[
					h.Class("flex-1 min-h-0 overflow-auto rounded-md border"),
					h.DataAttribute(COUNT_ATTRIBUTE, String(count)),
					h.OnMount(VirtualizeTraces()),
				],
				[
					table(h, { scroll: false, className: "table-fixed", ariaLabel: "Traces" }, [
						header(h, model),
						body(h, model, timeZone, isMobile),
					]),
				],
			),
			hstack(
				h,
				{ align: "center", wrap: true, className: "shrink-0 gap-x-1 text-xs text-muted-foreground" },
				[
					// A later page that failed is said here, with its retry.
					model.pagination.isFailed
						? listFooter(h, {
								...tally,
								isFailed: true,
								onLoadMore: Message.ClickedRetryNextPage(),
								children: [h.span([], ["Couldn't load more traces"])],
							})
						: listFooter(h, tally),
					hidden > 0 ? noiseNote(h, hidden) : null,
				],
			),
		],
	)
}

const emptyTable = (h: HtmlBuilder<Message>, model: Model, timeZone: string): Html => {
	const excluded = Arr.flatMap(
		Arr.filter(traceFilterChips(model.search), (chip) => chip.negated),
		(chip: TraceFilterChip) => chip.values,
	)
	return vstack(h, { gap: "4", grow: true, className: "min-h-0" }, [
		h.div(
			[h.Class("rounded-md border")],
			[
				signalEmptyState(h, {
					signal: "traces",
					presence: presenceOf(model.presence, "traces"),
					nowMs: model.nowMs,
					timeZone,
					isFiltered: isFiltered(model.search),
					onClearFilters: Message.ClickedClearFilters(),
					onWidenRange: canWidenTimeRange(model.search, DEFAULT_PRESET)
						? Message.ClickedWidenRange()
						: undefined,
					detail: excludedEmptyHint(h, {
						excluded,
						onClear: Message.ClickedClearExclusions(),
						className: "mx-auto max-w-lg",
					}),
				}),
			],
		),
	])
}

export const tracesTable = (
	h: HtmlBuilder<Message>,
	model: Model,
	timeZone: string,
	isMobile = false,
): Html =>
	AsyncData.matchData(model.firstPage.data, {
		// A workspace that never sent traces gets its setup state without waiting on the list.
		onEmpty: () =>
			presenceOf(model.presence, "traces").status === "absent" && !isFiltered(model.search)
				? emptyTable(h, model, timeZone)
				: loadingState(h),
		onFailure: (failure) =>
			errorState(h, { failure, title: "Couldn't load traces", onRetry: Message.ClickedReload() }),
		onData: () =>
			allRows(model).length === 0
				? emptyTable(h, model, timeZone)
				: loadedTable(h, model, timeZone, AsyncData.isRefreshing(model.firstPage.data), isMobile),
	})
