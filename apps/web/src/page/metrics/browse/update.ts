import { pickerStep } from "../../kit/page-time"
import { keyedSlot } from "../../kit/keyed-step"
import { chartEnvHandlers } from "@maple/views/charts/chart-env"
import type { RequestMode } from "@maple/views/data/keyed"
import { toQueryBuilderMetricType } from "@maple/query-model"
import { Option, Array as Arr, Record as Rec, String as Str } from "effect"
import { AsyncData, Command } from "foldkit"
import { LoadChartRuntime } from "@maple/views/charts/chart-runtime"
import * as Keyed from "@maple/views/data/keyed"
import { requestKey } from "@maple/views/data/request-key"
import type { TimeWindow } from "../../../data/time-range"
import { AppRoute, hrefOf } from "../../../route"
import type { MetricsSearch } from "../../../route/search"
import * as Select from "@maple/views/ui/select"
import { type PageContext, PageOutMessage, type PageReturn } from "../../contract"
import { SignalPresenceData } from "@maple/views/data/signal-presence"
import { contextWindowStep, routeWindowStep, snapModeOf } from "../../kit/route-window"
import * as SavedViews from "../../kit/saved-views"
import { browseViewsExplorer } from "../saved-views"
import * as TimeRangePicker from "../../kit/time-range-picker"
import type { PresetValue } from "../../kit/time-controls"
import { type MetricRow, SPARKLINE_METRIC_TYPES } from "../shared"
import { listKeyAction, scrollFocusedRowCommand } from "../../kit/list-keys"
import {
	CompleteReloadSpin,
	DebounceSearch,
	FetchCatalog,
	FetchSparklines,
	FetchSummary,
	FetchTable,
	type ListInput,
	LoadSignalPresence,
	ResolveWindow,
} from "./command"
import {
	CATALOG_LIMIT,
	gridPages,
	namesOfType,
	sparklineRequest,
	TABLE_MAX_LIMIT,
	TABLE_PAGE_SIZE,
	toEntries,
} from "./derive"
import { Message } from "./message"
import type { Model } from "./model"

type Return = PageReturn<Model, Message>
type Search = typeof MetricsSearch.Type

export const DEFAULT_PRESET: PresetValue = "24h"
export const TYPE_SELECT_ID = "metrics-type-filter"

const resolveCommand = (model: Model, context: PageContext, mode: RequestMode) =>
	ResolveWindow({
		mode,
		startTime: model.search.startTime,
		endTime: model.search.endTime,
		preset: model.search.timePreset ?? DEFAULT_PRESET,
		timeZone: context.timeZone,
	})

const listInput = (search: Search, window: TimeWindow, limit: number): ListInput => ({
	search: search.q === undefined || search.q === "" ? undefined : search.q,
	metricType: search.type,
	limit,
	startTime: window.startTime,
	endTime: window.endTime,
})

/** The mounted grid pages' sparkline queries, one per metric type present on the page. */
const requestSparklines = (model: Model, context: PageContext, mode: RequestMode): Return => {
	const catalog = AsyncData.getData(model.catalog.data)
	if (model.window === null || Option.isNone(catalog) || (model.search.view ?? "grid") !== "grid") {
		return { model }
	}
	const { window } = model
	const pages = gridPages(toEntries(catalog.value), model.visiblePages)
	const steps = Arr.flatMap(pages, (entries) =>
		Arr.flatMap(SPARKLINE_METRIC_TYPES, (metricType) => {
			const metricNames = namesOfType(entries, metricType)
			if (metricNames.length === 0) return []
			const { key: slotKey, input } = sparklineRequest(context.orgId, window, metricType, metricNames)
			const step = keyedSlot(Keyed.at(model.sparklines, slotKey), slotKey, mode, (key) =>
				FetchSparklines({ slot: slotKey, key, input }),
			)
			return [{ slotKey, ...step }]
		}),
	)
	return {
		model: {
			...model,
			sparklines: {
				...model.sparklines,
				...Rec.fromEntries(Arr.map(steps, (step) => [step.slotKey, step.slot])),
			},
		},
		commands: Arr.flatMap(steps, (step) => step.commands),
	}
}

/** Every query the page reads for the resolved window. */
const requestAll = (model: Model, context: PageContext, window: TimeWindow, mode: RequestMode): Return => {
	const org = context.orgId
	const summary = keyedSlot(
		model.summary,
		requestKey(org, "getMetricsSummary", { data: window }),
		mode,
		(key) => FetchSummary({ key, window }),
	)
	const isGrid = (model.search.view ?? "grid") === "grid"
	const catalogInput = listInput(model.search, window, CATALOG_LIMIT)
	const tableInput = listInput(model.search, window, Math.min(model.tableLimit + 1, TABLE_MAX_LIMIT))
	const catalog = isGrid
		? keyedSlot(model.catalog, requestKey(org, "listMetrics", { data: catalogInput }), mode, (key) =>
				FetchCatalog({ key, input: catalogInput }),
			)
		: { slot: model.catalog, commands: [] }
	const table = isGrid
		? { slot: model.table, commands: [] }
		: keyedSlot(model.table, requestKey(org, "listMetrics", { data: tableInput }), mode, (key) =>
				FetchTable({ key, input: tableInput }),
			)
	const next = requestSparklines(
		{ ...model, window, summary: summary.slot, catalog: catalog.slot, table: table.slot },
		context,
		mode,
	)
	return {
		model: next.model,
		commands: [...summary.commands, ...catalog.commands, ...table.commands, ...(next.commands ?? [])],
	}
}

/** A new search, type or window remounts the grid or table. */
const remounted = (model: Model, isNewQuery: boolean): Model => {
	const reset = { ...model, visiblePages: 1, tableLimit: TABLE_PAGE_SIZE, focusedIndex: null }
	// A new window keeps the previous rows on screen while it loads.
	return isNewQuery ? { ...reset, catalog: Keyed.idle(), table: Keyed.idle() } : reset
}

/** Filter and view changes replace the history entry. */
const patchSearch = (
	model: Model,
	search: Search,
): Return & { readonly outMessage: NonNullable<Return["outMessage"]> } => ({
	model,
	outMessage: PageOutMessage.RequestedNavigation({
		url: hrefOf(AppRoute.Metrics({ search })),
		isReplace: true,
	}),
})

const searchHref = (search: Search) => hrefOf(AppRoute.Metrics({ search }))

const isSameQuery = (a: Search, b: Search) => (a.q ?? "") === (b.q ?? "") && a.type === b.type

const typeSelectValue = (search: Search) => search.type ?? "all"

const toSavedViews = (message: SavedViews.Message) => Message.GotSavedViewsMessage({ message })

export const init = (route: { readonly search: Search }, context: PageContext): Return => {
	const model: Model = {
		search: route.search,
		window: null,
		windowZone: null,
		nowMs: 0,
		catalog: Keyed.idle(),
		visiblePages: 1,
		sparklines: {},
		table: Keyed.idle(),
		tableLimit: TABLE_PAGE_SIZE,
		focusedIndex: null,
		summary: Keyed.idle(),
		searchInput: route.search.q ?? "",
		searchGeneration: 0,
		lastSentQuery: route.search.q ?? "",
		typeSelect: Select.init(TYPE_SELECT_ID, {
			value: typeSelectValue(route.search),
			selectedIndex: null,
		}),
		presence: SignalPresenceData.Loading(),
		timePicker: TimeRangePicker.init("metrics-time-range"),
		savedViews: SavedViews.init("metrics-views"),
		chartRuntime: { _tag: "Loading" },
		themeColors: null,
		refreshVersion: 0,
		isReloading: false,
	}
	return {
		model,
		commands: [
			LoadSignalPresence({ orgId: context.orgId }),
			resolveCommand(model, context, "Load"),
			LoadChartRuntime(),
			SavedViews.loadCommand(browseViewsExplorer([model.search]), toSavedViews),
		],
	}
}

/** A filter, the view or the window changed: re-request, re-resolving only a moved window. */
const routed = (model: Model, route: { readonly search: Search }, context: PageContext): Return => {
	if (searchHref(model.search) === searchHref(route.search)) return { model }
	const query = route.search.q ?? ""
	// The search box resyncs its input on an outside change, never on its own echo.
	const isOutsideQuery = query !== model.lastSentQuery
	const base: Model = {
		...remounted({ ...model, search: route.search }, !isSameQuery(model.search, route.search)),
		typeSelect: { ...model.typeSelect, value: typeSelectValue(route.search) },
	}
	const next: Model = isOutsideQuery ? { ...base, searchInput: query, lastSentQuery: query } : base
	const resolve = (): Return => ({
		model: next,
		commands: [resolveCommand(next, context, snapModeOf(model.refreshVersion))],
	})
	// A filter or view change reads its new keys under the kept window; only a moved window re-resolves.
	return routeWindowStep(model.search, route.search, {
		resolve,
		requestAll: (mode) =>
			next.window === null ? resolve() : requestAll(next, context, next.window, mode),
	})
}

/** A pin re-requests the same window; a new zone re-resolves it, as "today" moves. */
export const contextChanged = (model: Model, context: PageContext): Return =>
	contextWindowStep(model, context.timeZone, {
		idle: () => ({ model }),
		resolve: (mode) => ({ model, commands: [resolveCommand(model, context, mode)] }),
		requestAll: (window) => requestAll(model, context, window, "Load"),
	})

const metricHref = (model: Model, metricName: string, metricType: string) =>
	hrefOf(
		AppRoute.Metric({
			metricName,
			search: {
				startTime: model.search.startTime,
				endTime: model.search.endTime,
				timePreset: model.search.timePreset,
				type: toQueryBuilderMetricType(metricType) ?? undefined,
			},
		}),
	)

/** The table's row link: the page's own time params plus the metric's type. */
export const metricLink = metricHref

const openedMetric = (model: Model, metricName: string, metricType: string): Return => ({
	model,
	outMessage: PageOutMessage.RequestedNavigation({
		url: metricHref(model, metricName, metricType),
		isReplace: false,
	}),
})

/** The table's rows on screen (none in the grid view): what the list keys step over. */
export const tableRows = (model: Model): ReadonlyArray<MetricRow> =>
	(model.search.view ?? "grid") === "table"
		? Option.getOrElse(AsyncData.getData(model.table.data), () => []).slice(0, model.tableLimit)
		: []

export const ScrollFocusedRow = scrollFocusedRowCommand(
	"ScrollMetricsFocusedRow",
	Message.CompletedScrollFocusedRow,
)

/** Enter follows the focused row's link. */
const pressedListKey = (model: Model, key: string): Return => {
	const rows = tableRows(model)
	const action = listKeyAction(key, model.focusedIndex, rows.length)
	if (action._tag === "Focus")
		return {
			model: { ...model, focusedIndex: action.index },
			commands: action.index === null ? [] : [ScrollFocusedRow()],
		}
	const row = action._tag === "Open" ? rows[action.index] : undefined
	return row === undefined ? { model } : openedMetric(model, row.metricName, row.metricType)
}

const liftTypeSelect = (model: Model, message: Select.Message): Return => {
	const next = Select.update(model.typeSelect, message)
	const lifted: Return = {
		model: { ...model, typeSelect: next.model },
		commands: Command.mapMessages(next.commands, (inner) =>
			Message.GotTypeSelectMessage({ message: inner }),
		),
	}
	if (next.outMessage === undefined) return lifted
	const picked = toQueryBuilderMetricType(next.outMessage.value) ?? undefined
	return { ...lifted, outMessage: patchSearch(lifted.model, { ...model.search, type: picked }).outMessage }
}

const liftTimePicker = (model: Model, message: TimeRangePicker.Message): Return => {
	// A preset: the absolute bounds leave the URL (a push, not a replace).
	return pickerStep(
		model,
		message,
		(picker) => Message.GotTimePickerMessage({ message: picker }),
		(patch) =>
			PageOutMessage.RequestedNavigation({
				url: searchHref({
					...model.search,
					...patch,
				}),
				isReplace: false,
			}),
	)
}

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		CompletedResolveWindow: ({ window, nowMs, mode }) =>
			requestAll({ ...model, nowMs, windowZone: context.timeZone }, context, window, mode),
		CompletedFetchCatalog: ({ key, result }) =>
			requestSparklines(
				{ ...model, catalog: Keyed.accept(model.catalog, key, result) },
				context,
				"Load",
			),
		CompletedFetchTable: ({ key, result }) => ({
			model: { ...model, table: Keyed.accept(model.table, key, result) },
		}),
		CompletedFetchSummary: ({ key, result }) => ({
			model: { ...model, summary: Keyed.accept(model.summary, key, result) },
		}),
		CompletedFetchSparklines: ({ slot, key, result }) => {
			const current = model.sparklines[slot]
			return current === undefined
				? { model }
				: {
						model: {
							...model,
							sparklines: { ...model.sparklines, [slot]: Keyed.accept(current, key, result) },
						},
					}
		},
		ChangedSearchInput: ({ value }) => {
			const searchGeneration = model.searchGeneration + 1
			return {
				model: { ...model, searchInput: value, searchGeneration },
				commands: [DebounceSearch({ generation: searchGeneration })],
			}
		},
		CompletedSearchDebounce: ({ generation }) => {
			if (generation !== model.searchGeneration) return { model }
			const trimmed = Str.trim(model.searchInput)
			return patchSearch(
				{ ...model, lastSentQuery: trimmed },
				{ ...model.search, q: trimmed === "" ? undefined : trimmed },
			)
		},
		ClickedClearSearch: () => {
			const searchGeneration = model.searchGeneration + 1
			return {
				model: { ...model, searchInput: "", searchGeneration },
				commands: [DebounceSearch({ generation: searchGeneration })],
			}
		},
		ClickedView: ({ view }) =>
			(model.search.view ?? "grid") === view
				? { model }
				: patchSearch(model, { ...model.search, view: view === "grid" ? undefined : view }),
		ClickedLoadMorePages: () =>
			requestSparklines({ ...model, visiblePages: model.visiblePages + 1 }, context, "Load"),
		ClickedLoadMoreTable: () => {
			const next = { ...model, tableLimit: model.tableLimit + TABLE_PAGE_SIZE }
			return next.window === null ? { model: next } : requestAll(next, context, next.window, "Load")
		},
		ClickedMetricCard: ({ metricName, metricType }) => openedMetric(model, metricName, metricType),
		PressedListKey: ({ key }) => pressedListKey(model, key),
		CompletedScrollFocusedRow: () => ({ model }),
		ClickedClearFilters: () => patchSearch(model, { ...model.search, q: undefined, type: undefined }),
		CompletedLoadSignalPresence: ({ result }) => ({
			model: { ...model, presence: AsyncData.settle(model.presence, result) },
		}),
		...chartEnvHandlers(model),
		ClickedReload: () => {
			const reloaded = { ...model, refreshVersion: model.refreshVersion + 1, isReloading: true }
			return {
				model: reloaded,
				commands: [
					resolveCommand(reloaded, context, "Refresh"),
					CompleteReloadSpin({ version: reloaded.refreshVersion }),
				],
			}
		},
		CompletedReloadSpin: ({ version }) =>
			version === model.refreshVersion ? { model: { ...model, isReloading: false } } : { model },
		ClickedResetTimeRange: () =>
			patchSearch(model, {
				...model.search,
				startTime: undefined,
				endTime: undefined,
				timePreset: DEFAULT_PRESET,
			}),
		GotTypeSelectMessage: ({ message: inner }) => liftTypeSelect(model, inner),
		GotTimePickerMessage: ({ message: inner }) => liftTimePicker(model, inner),
		GotSavedViewsMessage: ({ message: inner }) =>
			SavedViews.pageStep(
				model,
				inner,
				browseViewsExplorer([model.search]),
				toSavedViews,
				draftFromView,
			),
		GotSparklineMessage: () => ({ model }),
	})

// A picked view replaces the search box's draft, and a debounce still pending from the old
// draft must not put it back over the view's query.
const draftFromView = (model: Model, search: SavedViews.ViewSearch): Model => {
	const query = typeof search["q"] === "string" ? search["q"] : ""
	return {
		...model,
		searchInput: query,
		lastSentQuery: query,
		searchGeneration: model.searchGeneration + 1,
	}
}

/** The view the old URL was stays the page's view as the URL moves on. */
const withRememberedView = (model: Model): Model => {
	const savedViews = SavedViews.remembered(model.savedViews, browseViewsExplorer([model.search]))
	return savedViews === model.savedViews ? model : { ...model, savedViews }
}

export const routeChanged = (
	model: Model,
	route: { readonly search: Search },
	context: PageContext,
): Return => routed(withRememberedView(model), route, context)
