import { pickerStep } from "../../kit/page-time"
import type { RequestMode } from "@maple/views/data/keyed"
import { MAX_TRACES_LIST_OFFSET } from "@maple/domain/query-engine"
import { Array as Arr, Option, Result } from "effect"
import { AsyncData, Command } from "foldkit"
import * as Keyed from "@maple/views/data/keyed"
import { encodeJson, requestKey } from "@maple/views/data/request-key"
import { resolveWindow, type TimeWindow } from "../../../data/time-range"
import type { Resources } from "../../../platform/resources"
import { AppRoute, hrefOf } from "../../../route"
import * as FilterSections from "@maple/views/ui/filters/filter-sections"
import { type PageContext, PageOutMessage, type PageReturn, pickCommands } from "../../contract"
import { SignalPresenceData } from "@maple/views/data/signal-presence"
import { contextWindowStep, routeWindowStep, snapModeOf } from "../../kit/route-window"
import * as SavedViews from "../../kit/saved-views"
import * as TimeRangePicker from "../../kit/time-range-picker"
import {
	CompleteReloadSpin,
	FetchFacets,
	FetchFirstPage,
	FetchNextPage,
	listInput,
	LoadSignalPresence,
	PAGE_SIZE,
	ResolveWindow,
} from "./command"
import type { Search } from "./derive"
import { sidebarHandlers, tableHandlers } from "./handlers"
import * as Dialog from "@maple/views/ui/dialog"
import { advancedDialogStep, advancedHandlers, openedAdvanced } from "./advanced"
import { initAdvanced } from "./advanced-model"
import {
	openPeekedTrace,
	peekDialogStep,
	peekRow,
	peekStep,
	steppedPeek,
	syncPeek,
	traceHrefFrom,
} from "./peek"
import { Message } from "./message"
import type { Model, Pagination, TraceRow } from "./model"
import { viewsExplorer } from "./saved-views"
import { durationDraftOf, spanSearchTextOf } from "./search-edits"
import { appendedPage, fetchingNext, freshLaterPages, pagedRows } from "@maple/views/data/infinite-pages"
import { listStepOf, steppedFocus } from "../../kit/list-keys"

type Return = PageReturn<Model, Message>
type Cmd = Command.Command<Message, never, Resources>

export const DEFAULT_PRESET = "12h"
/** Rows kept across pages, and rows from the end that ask for the next page. */
export const MAX_RETAINED_TRACES = 2_000
const FETCH_THRESHOLD = 20

/** The first page then every later one, capped. */
export const allRows = (model: Model): ReadonlyArray<TraceRow> => {
	const first = AsyncData.getData(model.firstPage.data)
	return Option.isNone(first)
		? []
		: pagedRows(first.value.rows, model.pagination.pages, (page) => page.rows, MAX_RETAINED_TRACES)
}

export const hiddenCount = (model: Model): number =>
	Option.match(AsyncData.getData(model.firstPage.data), {
		onNone: () => 0,
		onSome: (first) =>
			first.hiddenCount + Arr.reduce(model.pagination.pages, 0, (sum, page) => sum + page.hiddenCount),
	})

/** The warehouse rows the pages so far consumed: the next page starts there. */
const nextOffset = (pagination: Pagination): number => (pagination.pages.length + 1) * PAGE_SIZE

/** The last warehouse page came back full before the noise filter, so more rows may follow. */
const isLastPageFull = (model: Model): boolean => {
	const first = AsyncData.getData(model.firstPage.data)
	if (Option.isNone(first) || AsyncData.isFailure(model.firstPage.data)) return false
	const last = Arr.last(model.pagination.pages)
	return (
		Option.getOrElse(
			Option.map(last, (page) => page.scannedCount),
			() => first.value.scannedCount,
		) === PAGE_SIZE
	)
}

/**
 * The list hit a limit rather than its end: the rows it keeps, or the deepest offset the API reads
 * (hidden noise traces keep the shown rows under the first while the offset passes the second).
 */
export const isCapped = (model: Model): boolean =>
	allRows(model).length >= MAX_RETAINED_TRACES ||
	(nextOffset(model.pagination) > MAX_TRACES_LIST_OFFSET && isLastPageFull(model))

/** More pages exist when the last page came back full and no cap stops the list. */
export const hasNextPage = (model: Model): boolean =>
	!model.pagination.isStopped && !isCapped(model) && isLastPageFull(model)

const resolveCommand = (model: Model, context: PageContext, mode: RequestMode): Cmd =>
	ResolveWindow({
		mode,
		startTime: model.search.startTime,
		endTime: model.search.endTime,
		preset: model.search.timePreset ?? DEFAULT_PRESET,
		timeZone: context.timeZone,
	})

const firstPageKey = (model: Model, context: PageContext, window: TimeWindow) =>
	requestKey(context.orgId, "listTraces", {
		data: listInput(model.search, window, context.pinnedNamespace, 0),
	})

const freshPagination = (key: string | null, generation: number): Pagination => ({
	key,
	...freshLaterPages(generation),
})

const requestAll = (model: Model, context: PageContext, window: TimeWindow, mode: RequestMode): Return => {
	const facetsKey = requestKey(context.orgId, "getTracesFacets", { data: window })
	const listKey = firstPageKey(model, context, window)
	// Reload refreshes the table; the facets are not refreshed.
	const facets = Keyed.request(model.facets, facetsKey, "Load")
	const cached =
		mode === "Load" && model.firstPage.key !== listKey ? model.firstPageCache[listKey] : undefined
	const firstPage =
		cached === undefined
			? Keyed.request(model.firstPage, listKey, mode)
			: Option.none<Model["firstPage"]>()
	const commands: ReadonlyArray<Cmd> = [
		...(Option.isSome(facets) ? [FetchFacets({ key: facetsKey, window })] : []),
		...(Option.isSome(firstPage)
			? [
					FetchFirstPage({
						key: listKey,
						search: model.search,
						window,
						pinnedNamespace: context.pinnedNamespace,
					}),
				]
			: []),
	]
	return {
		model: {
			...model,
			window,
			facets: Option.getOrElse(facets, () => model.facets),
			firstPage:
				cached === undefined
					? Option.getOrElse(firstPage, () => model.firstPage)
					: { key: listKey, data: AsyncData.Success({ data: cached }) },
			// A reload of the same list keeps its pages and lets a failed one be asked again.
			pagination:
				model.pagination.key === listKey
					? mode === "Refresh"
						? { ...model.pagination, isFailed: false }
						: model.pagination
					: freshPagination(listKey, model.pagination.generation + 1),
		},
		commands,
	}
}

/** Asks for the next page, one at a time; also the retry of a page that failed. */
const fetchNext = (model: Model, context: PageContext): Return => {
	const { window, pagination } = model
	if (window === null || pagination.key === null || pagination.isFetching || !hasNextPage(model))
		return { model }
	return {
		model: { ...model, pagination: fetchingNext(pagination) },
		commands: [
			FetchNextPage({
				key: pagination.key,
				search: model.search,
				window,
				pinnedNamespace: context.pinnedNamespace,
				offset: nextOffset(pagination),
				generation: pagination.generation,
			}),
		],
	}
}

/** The rendered window nears the end of the loaded rows. A failed page waits for its retry. */
const reachEnd = (model: Model, context: PageContext): Return => {
	const lastIndex = Option.getOrElse(
		Option.map(Arr.last(model.virtualRows), (row) => row.index),
		() => -1,
	)
	if (lastIndex < 0 || model.pagination.isFailed || lastIndex < allRows(model).length - FETCH_THRESHOLD)
		return { model }
	return fetchNext(model, context)
}

const navigate = (model: Model, search: Search, isReplace = false): Return => ({
	model,
	outMessage: PageOutMessage.RequestedNavigation({ url: hrefOf(AppRoute.Traces({ search })), isReplace }),
})

const toSavedViews = (message: SavedViews.Message) => Message.GotSavedViewsMessage({ message })

export const init = (route: { readonly search: Search }, context: PageContext): Return => {
	const model: Model = {
		search: route.search,
		window: null,
		windowZone: null,
		nowMs: 0,
		facets: Keyed.idle(),
		firstPage: Keyed.idle(),
		pagination: freshPagination(null, 0),
		firstPageCache: {},
		virtualRows: [],
		totalSize: 0,
		presence: SignalPresenceData.Loading(),
		filterSections: FilterSections.init(),
		timePicker: TimeRangePicker.init("traces-time-range"),
		savedViews: SavedViews.init("traces-views"),
		durationDraft: durationDraftOf(route.search),
		durationDraftVersion: 0,
		spanSearch: {
			text: spanSearchTextOf(route.search),
			sentHref: null,
			version: 0,
		},
		refreshVersion: 0,
		isReloading: false,
		focusedIndex: null,
		peekDialog: Dialog.init("traces-peek", "sheet"),
		peek: null,
		advanced: initAdvanced(),
	}
	const peeked = syncPeek(model, context)
	return {
		...peeked,
		commands: [
			LoadSignalPresence({ orgId: context.orgId }),
			resolveCommand(model, context, "Load"),
			Command.mapMessage(FilterSections.ReadRemembered(), (message) =>
				Message.GotFilterSectionsMessage({ message }),
			),
			...(peeked.commands ?? []),
			SavedViews.loadCommand(viewsExplorer([model.search]), toSavedViews),
		],
	}
}

/** The search without the peek params: only these re-query the list. */
const listSearchOf = (search: Search): Search => ({
	...search,
	peek: undefined,
	peekRow: undefined,
	peekT: undefined,
	peekSpan: undefined,
})

const searchHref = (search: Search) => hrefOf(AppRoute.Traces({ search }))

/** The route loader warms only the facet sidebar for the snapped window. */
export const preload = (route: { readonly search: Search }, context: PageContext, nowMs: number) => {
	const { model } = init(route, context)
	const window = resolveWindow(
		{
			startTime: model.search.startTime,
			endTime: model.search.endTime,
			preset: model.search.timePreset ?? DEFAULT_PRESET,
			snap: true,
			timeZone: context.timeZone,
		},
		nowMs,
	)
	return pickCommands(requestAll(model, context, window, "Load"), [FetchFacets.name])
}

const spanFilterOf = (search: Search) =>
	encodeJson([search.spanNames ?? [], search.spanNameMatchMode ?? null])

/**
 * A route change that leaves the root span filter alone keeps the box, and its pending pause then
 * applies over the new search. The box's own URL arriving keeps text typed since. Anything else
 * (a rail pick, a removed chip, a saved view) shows the URL's text and cancels the pause.
 */
const syncedSpanSearch = (
	current: Model["spanSearch"],
	previous: Search,
	route: Search,
): Model["spanSearch"] => {
	const href = searchHref(route)
	if (current.sentHref === href) return { ...current, sentHref: null }
	if (spanFilterOf(route) === spanFilterOf(previous)) return current
	return { text: spanSearchTextOf(route), version: current.version + 1, sentHref: null }
}

const routed = (model: Model, route: { readonly search: Search }, context: PageContext): Return => {
	if (searchHref(model.search) === searchHref(route.search)) return { model }
	if (searchHref(listSearchOf(model.search)) === searchHref(listSearchOf(route.search)))
		return syncPeek({ ...model, search: route.search }, context)
	const isSameDuration =
		route.search.minDurationMs === model.search.minDurationMs &&
		route.search.maxDurationMs === model.search.maxDurationMs
	const next: Model = {
		...model,
		search: route.search,
		durationDraft: isSameDuration ? model.durationDraft : durationDraftOf(route.search),
		spanSearch: syncedSpanSearch(model.spanSearch, model.search, route.search),
	}
	const resolve = (): Return => ({
		model: next,
		commands: [resolveCommand(next, context, snapModeOf(model.refreshVersion))],
	})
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

const lift = <A>(
	model: Model,
	commands: ReadonlyArray<Command.Command<A, never, Resources>> | undefined,
	wrap: (inner: A) => Message,
	patch: Partial<Model>,
): Return => ({
	model: { ...model, ...patch },
	commands: Command.mapMessages(commands ?? [], wrap),
})

/** A settled first page or later page, then the reach-end check again. */
const settled = (model: Model, context: PageContext): Return => reachEnd(model, context)

/** Below `md`: the row's trace page, keeping the list's search. */
const openRow = (model: Model, index: number): Return => {
	const row = allRows(model)[index]
	return row === undefined
		? { model }
		: {
				model,
				outMessage: PageOutMessage.RequestedNavigation({
					url: traceHrefFrom(
						model.search,
						row.traceId,
						row.startTime,
						row.isRootSpan ? undefined : row.spanId,
					),
					isReplace: false,
				}),
			}
}

/** List navigation over the rows, and the peek's own keys while it is open. */
const pressedListKey = (model: Model, key: string, isMobile: boolean, context: PageContext): Return => {
	const step = listStepOf(key)
	if (model.search.peek !== undefined && !isMobile) {
		if (step !== null) return steppedPeek(model, step)
		return key === "Enter" ? openPeekedTrace(model) : { model }
	}
	const count = allRows(model).length
	if (step !== null && count > 0)
		return { model: { ...model, focusedIndex: steppedFocus(model.focusedIndex, step, count) } }
	if (key === "Enter" && model.focusedIndex !== null)
		return isMobile ? openRow(model, model.focusedIndex) : peekRow(model, model.focusedIndex)
	if (key === "Escape") return { model: { ...model, focusedIndex: null } }
	if (key === "f" || key === "F") return openedAdvanced(model, context)
	return { model }
}

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		CompletedResolveWindow: ({ window, nowMs, mode, timeZone }) =>
			requestAll({ ...model, nowMs, windowZone: timeZone }, context, window, mode),
		CompletedFetchFacets: ({ key, result }) => ({
			model: { ...model, facets: Keyed.accept(model.facets, key, result) },
		}),
		CompletedFetchFirstPage: ({ key, result }) => {
			const firstPage = Keyed.accept(model.firstPage, key, result)
			const firstPageCache = Result.match(result, {
				onSuccess: (page) =>
					firstPage === model.firstPage
						? model.firstPageCache
						: { ...model.firstPageCache, [key]: page },
				onFailure: () => model.firstPageCache,
			})
			const done = settled({ ...model, firstPage, firstPageCache }, context)
			// A peek whose row just loaded gains the row's time.
			const peeked = syncPeek(done.model, context)
			return { ...peeked, commands: [...(done.commands ?? []), ...(peeked.commands ?? [])] }
		},
		// Accepted only for the exact request it answers: the key, its set of pages and the offset.
		CompletedFetchNextPage: ({ key, generation, offset, result }) => {
			const { pagination: current } = model
			if (
				key !== current.key ||
				generation !== current.generation ||
				!current.isFetching ||
				offset !== nextOffset(current)
			)
				return { model }
			// A failed page pauses pagination: the footer says so and offers the retry.
			return settled({ ...model, pagination: appendedPage(current, result) }, context)
		},
		ChangedVirtualWindow: ({ rows, totalSize }) =>
			reachEnd({ ...model, virtualRows: rows, totalSize }, context),
		ClickedRetryNextPage: () => fetchNext(model, context),
		CompletedLoadSignalPresence: ({ result }) => ({
			model: { ...model, presence: AsyncData.settle(model.presence, result) },
		}),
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
			navigate(model, {
				...model.search,
				startTime: undefined,
				endTime: undefined,
				timePreset: DEFAULT_PRESET,
			}),
		ClickedClearNamespacePin: () => ({
			model,
			outMessage: PageOutMessage.RequestedNamespacePin({ maybeNamespace: Option.none() }),
		}),
		...sidebarHandlers(model),
		...tableHandlers(model),
		ClickedPeekRow: ({ index }) => peekRow(model, index),
		ClickedAdvancedFilter: () => openedAdvanced(model, context),
		GotAdvancedDialogMessage: ({ message: inner }) => advancedDialogStep(model, inner),
		...advancedHandlers(model),
		ClickedPeekStep: ({ step }) => steppedPeek(model, step),
		ClickedOpenTrace: () => openPeekedTrace(model),
		PressedListKey: ({ key, isMobile }) => pressedListKey(model, key, isMobile, context),
		PressedOpenRow: ({ index }) => openRow(model, index),
		GotPeekMessage: ({ message: inner }) => peekStep(model, inner, context),
		GotPeekDialogMessage: ({ message: inner }) => peekDialogStep(model, inner),
		GotFilterSectionsMessage: ({ message: inner }) => {
			const next = FilterSections.update(model.filterSections, inner)
			return lift(model, next.commands, (m) => Message.GotFilterSectionsMessage({ message: m }), {
				filterSections: next.model,
			})
		},
		GotSavedViewsMessage: ({ message: inner }) =>
			SavedViews.pageStep(model, inner, viewsExplorer([model.search]), toSavedViews, draftFromView),
		GotTimePickerMessage: ({ message: inner }) => {
			return pickerStep(
				model,
				inner,
				(picker) => Message.GotTimePickerMessage({ message: picker }),
				(patch) =>
					navigate(model, {
						...model.search,
						...patch,
					}).outMessage,
			)
		},
	})

const durationOf = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined)

// A picked view replaces the duration draft, and a commit still pending from the old draft
// must not put it back over the view's bounds.
const draftFromView = (model: Model, search: SavedViews.ViewSearch): Model => ({
	...model,
	durationDraft: durationDraftOf({
		minDurationMs: durationOf(search["minDurationMs"]),
		maxDurationMs: durationOf(search["maxDurationMs"]),
	}),
	durationDraftVersion: model.durationDraftVersion + 1,
})

/** The view the old URL was stays the page's view as the URL moves on. */
const withRememberedView = (model: Model): Model => {
	const savedViews = SavedViews.remembered(model.savedViews, viewsExplorer([model.search]))
	return savedViews === model.savedViews ? model : { ...model, savedViews }
}

export const routeChanged = (
	model: Model,
	route: { readonly search: Search },
	context: PageContext,
): Return => routed(withRememberedView(model), route, context)
