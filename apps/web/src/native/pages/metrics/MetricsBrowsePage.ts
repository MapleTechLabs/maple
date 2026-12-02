// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/metrics`: the metric explorer. One instance per org; search changes arrive as props. */
import { Component, Subscription } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import { toQueryBuilderMetricType } from "@maple/query-model"
import { isDialogOpen } from "@maple/ui/lib/keyboard"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { type PresenceState, presenceOf, type SignalPresences } from "@maple/views/data/signal-presence"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { HStack } from "@maple/views/kit/Stack"
import { METRIC_TYPE_COLORS } from "@maple/views/ui/metric-type.helpers"
import { Array as Arr, Option, Schema, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { browseViewsExplorer } from "./saved-views"
import { SPARKLINE_METRIC_TYPES, type MetricRow } from "./shared"
import {
	CATALOG_LIMIT,
	entryKey,
	namesOfType,
	type PreviewEntry,
	TABLE_MAX_LIMIT,
	TABLE_PAGE_SIZE,
	gridPages,
	toEntries,
} from "./browse-derive"
import { listKeyAction, listKeys } from "../../../page/kit/list-keys"
import { AppRoute, hrefOf } from "../../../route"
import { MetricsSearch } from "../../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../app-requests"
import { nativePageProps } from "../../context"
import { DashboardPage } from "../../kit/DashboardPage"
import { ListToolbar } from "../../kit/ListToolbar"
import { SignalEmptyState } from "../../kit/SignalEmptyState"
import { TimeControls } from "../../kit/TimeControls"
import { PRESET_VALUES } from "../../../page/kit/time-range-picker"
import type { PresetValue } from "../../../page/kit/time-controls"
import { TimeRangePicker, TimeRangePickerEvents } from "../../kit/TimeRangePicker"
import { savedViewsLayers, SavedViewsEvents, SavedViewsNoDeps } from "../../kit/SavedViews"
import {
	GetMetricSparklines,
	GetMetricsSummary,
	ListMetrics,
	type ListMetricsArgs,
	ResolveMetricsWindow,
	type SparklinesArgs,
} from "../../queries/metrics"
import { ReadSignalPresence } from "../../queries/users"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import {
	type BrowseView,
	CompleteMetricsReloadSpin,
	DebounceMetricsSearch,
	MetricsBrowseMessage,
	RefreshMetrics,
} from "./browse-messages"
import {
	LoadingGrid,
	LoadingTable,
	MetricsFocusedRow,
	MetricsTable,
	type PageSparklines,
	PreviewGrid,
	typeItem,
} from "./BrowseView"

export const MetricsBrowseProps = nativePageProps({ search: MetricsSearch })
type MetricsBrowseProps = typeof MetricsBrowseProps.Type
type Search = typeof MetricsSearch.Type

export const DEFAULT_PRESET: PresetValue = "24h"
const TYPE_SELECT_ID = "metrics-type-filter"
const DESCRIPTION =
	"The metrics your services and collectors report, with each type and when it was last seen."
const THEME_TOKENS = [...METRIC_TYPE_COLORS.values(), "var(--chart-1)"]

const TYPE_ITEMS = [
	{ value: "all", label: "All types" },
	{ value: "sum", label: "Sum" },
	{ value: "gauge", label: "Gauge" },
	{ value: "histogram", label: "Histogram" },
	{ value: "exponential_histogram", label: "Exp histogram" },
] as const

const TYPE_ENTRIES: ReadonlyArray<SelectEntry> = Arr.map(TYPE_ITEMS, (item) => ({
	_tag: "Item" as const,
	item: { value: item.value, label: item.label },
}))

const MetricsBrowseModel = Schema.Struct({
	/** The toolbar search: what is typed, and the debounce run that may still commit it. */
	searchInput: Schema.String,
	searchGeneration: Schema.Number,
	/** The trimmed query this input last committed, to tell its own echo from an outside change. */
	lastSentQuery: Schema.String,
	/** The URL's search as last read: a new one starts the grid and table over. */
	routeHref: Schema.String,
	/** Grid pages mounted so far. */
	visiblePages: Schema.Number,
	/** The table's `limit` (Load more adds a page). */
	tableLimit: Schema.Number,
	/** The table's keyboard-focused row; none until J or K is pressed. */
	focusedIndex: Schema.NullOr(Schema.Number),
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})
type Model = typeof MetricsBrowseModel.Type

const viewOf = (search: Search): BrowseView => search.view ?? "grid"
const searchHref = (search: Search) => hrefOf(AppRoute.Metrics({ search }))

type ResolvedWindow = Readonly<{ startTime: string; endTime: string }>

/** The metrics list input, in the Foldkit page's key order. */
export const listArgs = (
	orgId: string,
	search: Search,
	window: ResolvedWindow,
	limit: number,
): ListMetricsArgs => ({
	orgId,
	search: search.q === undefined || search.q === "" ? undefined : search.q,
	metricType: search.type,
	limit,
	startTime: window.startTime,
	endTime: window.endTime,
})

/** The grid pages' sparkline reads: one per metric type on each mounted page. */
const sparklineArgs = (
	orgId: string,
	window: ResolvedWindow,
	rows: ReadonlyArray<MetricRow>,
	visiblePages: number,
): ReadonlyArray<SparklinesArgs> =>
	Arr.flatMap(gridPages(toEntries(rows), visiblePages), (entries) =>
		Arr.flatMap(SPARKLINE_METRIC_TYPES, (metricType) => {
			const metricNames = namesOfType(entries, metricType)
			return metricNames.length === 0
				? []
				: [{ orgId, metricType, metricNames, startTime: window.startTime, endTime: window.endTime }]
		}),
	)

const windowOf = (result: AsyncResult.AsyncResult<{ readonly window: ResolvedWindow }>) =>
	AsyncResult.isSuccess(result) ? result.value.window : null

const MetricsBrowseDef = Html.component({
	name: "MetricsBrowsePage",
	props: MetricsBrowseProps,
	model: MetricsBrowseModel,
	message: MetricsBrowseMessage,
	queries: {
		window: {
			query: ResolveMetricsWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		summary: {
			query: GetMetricsSummary,
			args: ({ props, queries }) => {
				const window = windowOf(queries.window)
				return window === null
					? undefined
					: { orgId: props.context.orgId, startTime: window.startTime, endTime: window.endTime }
			},
		},
		catalog: {
			query: ListMetrics,
			args: ({ props, queries }) => {
				const window = windowOf(queries.window)
				return window === null || viewOf(props.search) !== "grid"
					? undefined
					: listArgs(props.context.orgId, props.search, window, CATALOG_LIMIT)
			},
		},
		table: {
			query: ListMetrics,
			args: ({ props, model, queries }) => {
				const window = windowOf(queries.window)
				return window === null || viewOf(props.search) !== "table"
					? undefined
					: listArgs(
							props.context.orgId,
							props.search,
							window,
							Math.min(model.tableLimit + 1, TABLE_MAX_LIMIT),
						)
			},
		},
		sparklines: {
			queryMany: GetMetricSparklines,
			args: ({ props, model, queries }) => {
				const window = windowOf(queries.window)
				return window === null || !AsyncResult.isSuccess(queries.catalog)
					? []
					: sparklineArgs(props.context.orgId, window, queries.catalog.value, model.visiblePages)
			},
		},
		presence: { query: ReadSignalPresence, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// The grid paints once the chart library loaded and the theme's colours are read.
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
	},
})

type Queries = Parameters<Parameters<typeof MetricsBrowseDef.view>[0]>[0]["queries"]

/** A read's result as the Foldkit page's `AsyncData` read it: none yet, failed, or its value. */
const matchRead = <A, B>(
	result: AsyncResult.AsyncResult<A, LoadFailure>,
	cases: Readonly<{ onEmpty: () => B; onFailure: (failure: LoadFailure) => B; onData: (value: A) => B }>,
): B =>
	AsyncResult.matchWithError(result, {
		onInitial: cases.onEmpty,
		onError: cases.onFailure,
		onDefect: (defect) => cases.onFailure(toLoadFailure(defect)),
		onSuccess: ({ value }) => cases.onData(value),
	})

/** Presence as the empty state reads it: loading until the read settles, unknown if it failed. */
const presenceState = (presence: Queries["presence"]): PresenceState =>
	presenceOf(
		matchRead<SignalPresences, AsyncData.AsyncData<SignalPresences, LoadFailure>>(presence, {
			onEmpty: () => AsyncData.Loading(),
			onFailure: (error) => AsyncData.Failure({ error }),
			onData: (data) => AsyncData.Success({ data }),
		}),
		"metrics",
	)

/** One grid page's sparkline reads, folded into points by metric. */
const pageSparklines =
	(queries: Queries, orgId: string, window: ResolvedWindow | null) =>
	(entries: ReadonlyArray<PreviewEntry>): PageSparklines => {
		const types = Arr.filter(SPARKLINE_METRIC_TYPES, (type) => namesOfType(entries, type).length > 0)
		const slots = Arr.map(types, (type) => {
			const entry =
				window === null
					? Option.none()
					: queries.sparklines.get({
							orgId,
							metricType: type,
							metricNames: namesOfType(entries, type),
							startTime: window.startTime,
							endTime: window.endTime,
						})
			return [type, Option.map(entry, (found) => found.result)] as const
		})
		return {
			pointsByMetric: new Map(
				Arr.flatMap(slots, ([type, result]) =>
					Option.match(result, {
						onNone: () => [],
						onSome: (found) =>
							AsyncResult.isSuccess(found)
								? Arr.map(
										found.value,
										(series) =>
											[entryKey(series.metricName, type), series.points] as const,
									)
								: [],
					}),
				),
			),
			isLoading: Arr.some(slots, ([, result]) =>
				Option.match(result, {
					onNone: () => true,
					onSome: (found) =>
						AsyncResult.isInitial(found) || (found.waiting && !AsyncResult.isSuccess(found)),
				}),
			),
			failedTypes: new Set(
				Arr.flatMap(slots, ([type, result]) =>
					Option.isSome(result) && AsyncResult.isFailure(result.value) ? [type] : [],
				),
			),
		}
	}

type H = Html.H<MetricsBrowseMessage>

const isFiltered = (search: Search) => (search.q ?? "") !== "" || search.type !== undefined

const EmptyState = (h: H, search: Search, queries: Queries, nowMs: number, timeZone: string) =>
	h.div.class("contents").children(
		SignalEmptyState(h, {
			signal: "metrics",
			presence: presenceState(queries.presence),
			nowMs,
			timeZone,
			isFiltered: isFiltered(search),
			onClearFilters: MetricsBrowseMessage.ClickedClearFilters(),
		}),
	)

const loadFailed = (h: H, failure: LoadFailure) =>
	ErrorState(h, {
		failure,
		title: "Couldn't load metrics",
		onRetry: MetricsBrowseMessage.ClickedReload(),
	})

/** The metric's page under this page's own time params, with its type. */
const metricHref = (search: Search, metricName: string, metricType: string) =>
	hrefOf(
		AppRoute.Metric({
			metricName,
			search: {
				startTime: search.startTime,
				endTime: search.endTime,
				timePreset: search.timePreset,
				type: toQueryBuilderMetricType(metricType) ?? undefined,
			},
		}),
	)

type BodyState = Readonly<{
	search: Search
	model: Model
	queries: Queries
	orgId: string
	window: ResolvedWindow | null
	nowMs: number
	timeZone: string
}>

const GridArea = (h: H, state: BodyState) =>
	matchRead(state.queries.catalog, {
		onEmpty: () => LoadingGrid(h),
		onFailure: (failure) => loadFailed(h, failure),
		onData: (rows) =>
			toEntries(rows).length === 0
				? EmptyState(h, state.search, state.queries, state.nowMs, state.timeZone)
				: !AsyncResult.isSuccess(state.queries.themeColors) ||
					  !AsyncResult.isSuccess(state.queries.chartRuntime)
					? LoadingGrid(h)
					: PreviewGrid(h, {
							rows,
							visiblePages: state.model.visiblePages,
							theme: state.queries.themeColors.value,
							sparklinesOf: pageSparklines(state.queries, state.orgId, state.window),
							onOpen: (entry) =>
								MetricsBrowseMessage.ClickedMetricCard({
									metricName: entry.metricName,
									metricType: entry.metricType,
								}),
							onLoadMore: MetricsBrowseMessage.ClickedLoadMorePages(),
							onSparkline: MetricsBrowseMessage.HoveredSparkline(),
						}),
	})

const TableArea = (h: H, state: BodyState) =>
	matchRead(state.queries.table, {
		onEmpty: () => LoadingTable(h),
		onFailure: (failure) => loadFailed(h, failure),
		onData: (rows) =>
			rows.length === 0
				? EmptyState(h, state.search, state.queries, state.nowMs, state.timeZone)
				: MetricsTable(h, {
						rows,
						limit: state.model.tableLimit,
						isWaiting: state.queries.table.waiting,
						focusedIndex: state.model.focusedIndex,
						nowMs: state.nowMs,
						timeZone: state.timeZone,
						hrefOf: (metric) => metricHref(state.search, metric.metricName, metric.metricType),
						onLoadMore: MetricsBrowseMessage.ClickedLoadMoreTable(),
					}),
	})

/** The table's rows on screen (none in the grid view): what the list keys step over. */
const tableRows = (search: Search, model: Model, queries: Queries): ReadonlyArray<MetricRow> =>
	viewOf(search) === "table" && AsyncResult.isSuccess(queries.table)
		? Arr.take(queries.table.value, model.tableLimit)
		: []

const toolbarSearch = (h: H, model: Model) =>
	SearchInput(h, {
		id: "metrics-search",
		size: "sm",
		className: "w-full max-w-sm",
		placeholder: "Search metrics…",
		value: model.searchInput,
		onInput: (value) => MetricsBrowseMessage.ChangedSearchInput({ value }),
		onClear: MetricsBrowseMessage.ClickedClearSearch(),
	})

const TypeSelect = (h: H, search: Search, queries: Queries) =>
	Select(h, {
		props: { id: TYPE_SELECT_ID, value: search.type ?? "all", entries: TYPE_ENTRIES },
		onEmit: { ChangedValue: ({ value }) => MetricsBrowseMessage.PickedType({ value }) },
		view: (select) =>
			h.div.class("contents").children(
				SelectView(h, select, {
					entries: TYPE_ENTRIES,
					renderItem: typeItem(
						h,
						AsyncResult.isSuccess(queries.summary)
							? Option.some(queries.summary.value)
							: Option.none(),
					),
					ariaLabel: "Metric type",
					size: "sm",
					className: "w-auto min-w-0",
				}),
			),
	})

const VIEW_OPTIONS = (h: H) =>
	[
		{ value: "grid", label: "", icon: Icon(h, "GridIcon", { size: 14 }), ariaLabel: "Grid view" },
		{ value: "table", label: "", icon: Icon(h, "MenuIcon", { size: 14 }), ariaLabel: "Table view" },
	] as const

/** The header's Views control over the URL's search. */
const ViewsControl = (h: H, search: Search) => {
	const explorer = browseViewsExplorer([search])
	return SavedViewsNoDeps(h, {
		props: {
			id: "metrics-views",
			surface: explorer.surface,
			current: explorer.current,
			hrefOf: explorer.hrefOf,
		},
		onEmit: (event) =>
			SavedViewsEvents.match(event, {
				OpenedView: ({ url, search: viewSearch }) =>
					MetricsBrowseMessage.OpenedSavedView({
						url,
						q: typeof viewSearch["q"] === "string" ? viewSearch["q"] : "",
					}),
				RequestedToast: ({ type, title, description }) =>
					MetricsBrowseMessage.RequestedToast({ type, title, description }),
			}),
	})
}

/** Navigates within `/metrics`; filter and view changes replace the history entry. */
const navigateTo = (search: Search, isReplace = true) => Navigate.make({ url: searchHref(search), isReplace })

export const MetricsBrowsePageNoDeps = MetricsBrowseDef.make({
	init: ($) =>
		$.set({
			searchInput: $.props.search.q ?? "",
			searchGeneration: 0,
			lastSentQuery: $.props.search.q ?? "",
			routeHref: searchHref($.props.search),
			visiblePages: 1,
			tableLimit: TABLE_PAGE_SIZE,
			focusedIndex: null,
			refreshVersion: 0,
			isReloading: false,
		}),
	update: {
		ChangedSearchInput: ($, { value }) => {
			const searchGeneration = $.model.searchGeneration + 1
			return $.evolve({ searchInput: value, searchGeneration }).run(
				DebounceMetricsSearch.make({ generation: searchGeneration }),
			)
		},
		ClickedClearSearch: ($) => {
			const searchGeneration = $.model.searchGeneration + 1
			return $.evolve({ searchInput: "", searchGeneration }).run(
				DebounceMetricsSearch.make({ generation: searchGeneration }),
			)
		},
		CompletedSearchDebounce: ($, { generation }) => {
			if (generation !== $.model.searchGeneration) return $.model
			const trimmed = Str.trim($.model.searchInput)
			return $.evolve({ lastSentQuery: trimmed }).run(
				navigateTo({ ...$.props.search, q: trimmed === "" ? undefined : trimmed }),
			)
		},
		// A new query, type, view or window starts the grid and table over; the search box resyncs
		// on an outside change, never on its own echo.
		ReadRoute: ($, { href, q }) => {
			if (href === $.model.routeHref) return $.model
			const reset = {
				routeHref: href,
				visiblePages: 1,
				tableLimit: TABLE_PAGE_SIZE,
				focusedIndex: null,
			}
			return q === $.model.lastSentQuery
				? $.evolve(reset)
				: $.evolve({ ...reset, searchInput: q, lastSentQuery: q })
		},
		PickedType: ($, { value }) =>
			$.run(navigateTo({ ...$.props.search, type: toQueryBuilderMetricType(value) ?? undefined })),
		ClickedView: ($, { view }) =>
			viewOf($.props.search) === view
				? $.model
				: $.run(navigateTo({ ...$.props.search, view: view === "grid" ? undefined : view })),
		ClickedLoadMorePages: ($) => $.evolve({ visiblePages: $.model.visiblePages + 1 }),
		ClickedLoadMoreTable: ($) => $.evolve({ tableLimit: $.model.tableLimit + TABLE_PAGE_SIZE }),
		ClickedMetricCard: ($, { metricName, metricType }) =>
			$.run(
				Navigate.make({ url: metricHref($.props.search, metricName, metricType), isReplace: false }),
			),
		PressedListKey: ($, { key }) => {
			const rows = tableRows($.props.search, $.model, $.queries)
			const action = listKeyAction(key, $.model.focusedIndex, rows.length)
			if (action._tag === "Focus") {
				const next = $.evolve({ focusedIndex: action.index })
				return action.index === null
					? next
					: next.run(
							HtmlCommand.scrollIntoView(
								MetricsFocusedRow,
								() => MetricsBrowseMessage.CompletedScrollFocusedRow(),
								{ block: "nearest" },
							),
						)
			}
			const row = action._tag === "Open" ? rows[action.index] : undefined
			return row === undefined
				? $.model
				: $.run(
						Navigate.make({
							url: metricHref($.props.search, row.metricName, row.metricType),
							isReplace: false,
						}),
					)
		},
		CompletedScrollFocusedRow: ($) => $.model,
		ClickedClearFilters: ($) => $.run(navigateTo({ ...$.props.search, q: undefined, type: undefined })),
		// The window re-reads up to now; a window that cannot move (a custom range) refetches its reads.
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshMetrics.make({}))
				.run(CompleteMetricsReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(
				navigateTo({
					...$.props.search,
					startTime: undefined,
					endTime: undefined,
					timePreset: DEFAULT_PRESET,
				}),
			),
		// A picked range is a push: Back returns to the range before it.
		PickedTimeRange: ($, { patch }) => $.run(navigateTo({ ...$.props.search, ...patch }, false)),
		HoveredSparkline: ($) => $.model,
		// A picked view replaces the search box's draft, and a debounce still pending from the old
		// draft must not put it back over the view's query.
		OpenedSavedView: ($, { url, q }) =>
			$.evolve({
				searchInput: q,
				lastSentQuery: q,
				searchGeneration: $.model.searchGeneration + 1,
			}).run(Navigate.make({ url, isReplace: false })),
		RequestedToast: ($, { type, title, description }) =>
			$.run(ShowToast.make({ type, title, description })),
		// The Foldkit page dropped a range wider than allowed without a toast.
		RejectedTimeRange: ($) => $.model,
	},
	subscriptions: ($) => {
		const hasRows = tableRows($.props.search, $.model, $.queries).length > 0
		return [
			Subscription.make("metrics-route", searchHref($.props.search), (href) =>
				Stream.make(MetricsBrowseMessage.ReadRoute({ href, q: $.props.search.q ?? "" })),
			),
			// The table view's list keys, from anywhere on the page; an open select keeps its arrows.
			Subscription.make("metrics-list-keys", hasRows, (active) =>
				active
					? listKeys({
							toMessage: (key) => MetricsBrowseMessage.PressedListKey({ key }),
							isBlocked: () =>
								isDialogOpen() || document.querySelector(`#${TYPE_SELECT_ID}-list`) !== null,
						})
					: Stream.empty,
			),
		]
	},
	view: (h, model) => {
		const props = h.props
		const search = props.search
		const queries = h.queries
		const window = windowOf(queries.window)
		const state: BodyState = {
			search,
			model,
			queries,
			orgId: props.context.orgId,
			window,
			nowMs: AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0,
			timeZone: props.context.timeZone,
		}
		return h.div.class("contents").children(
			DashboardPage(
				h,
				{
					title: "Metrics",
					description: DESCRIPTION,
					actions: HStack(h, { gap: "2", wrap: true }).children(
						ViewsControl(h, search),
						SegmentedSelect<BrowseView, MetricsBrowseMessage>(h, {
							size: "sm",
							ariaLabel: "View",
							options: VIEW_OPTIONS(h),
							value: viewOf(search),
							onChange: (view) => MetricsBrowseMessage.ClickedView({ view }),
						}),
						TimeControls(h, {
							search,
							defaultPreset: DEFAULT_PRESET,
							window,
							onReset: MetricsBrowseMessage.ClickedResetTimeRange(),
							onReload: MetricsBrowseMessage.ClickedReload(),
							isReloading: model.isReloading,
							trigger: (label) =>
								TimeRangePicker(h, {
									props: {
										id: "metrics-time-range",
										label,
										selectedPreset:
											search.timePreset ??
											(search.startTime === undefined ? DEFAULT_PRESET : undefined),
										presets: PRESET_VALUES,
									},
									onEmit: (event) =>
										TimeRangePickerEvents.match(event, {
											PickedRange: ({ patch }) =>
												MetricsBrowseMessage.PickedTimeRange({ patch }),
											RejectedRange: () => MetricsBrowseMessage.RejectedTimeRange(),
										}),
								}),
						}),
					),
					// The sticky area pads the page edge, so the toolbar adds no gap under itself.
					sticky: ListToolbar(h, {
						className: "pb-0",
						leading: toolbarSearch(h, model),
						trailing: [TypeSelect(h, search, queries)],
					}),
				},
				[viewOf(search) === "grid" ? GridArea(h, state) : TableArea(h, state)],
			),
		)
	},
})

export const MetricsBrowsePage = MetricsBrowsePageNoDeps.pipe(
	Component.provide([
		ResolveMetricsWindow.layer,
		ListMetrics.layer,
		GetMetricsSummary.layer,
		GetMetricSparklines.layer,
		ReadSignalPresence.layer,
		RefreshMetrics.layer,
		...savedViewsLayers,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		...appRequestsLayer,
	]),
)
