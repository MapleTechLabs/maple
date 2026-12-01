import { computeBucketSeconds } from "@maple/web-data/warehouse/timeseries-utils"
import { Array as Arr, Option, type Result } from "effect"
import { AsyncData, Command, Update } from "foldkit"
import * as Chart from "../../charts/chart"
import { chartEnvHandlers } from "../../charts/chart-env"
import { LoadChartRuntime } from "../../charts/chart-runtime"
import { appendedPage, fetchingNext, freshLaterPages } from "../../data/infinite-pages"
import * as Keyed from "../../data/keyed"
import type { LoadFailure } from "../../data/load-failure"
import { requestKey } from "../../data/request-key"
import { addLogAttributeFilter } from "../../lib/log-attribute-filters"
import { editFacet, excludedValue, onlyValue, toggledValue } from "../../ui/filters/facet-lists"
import * as FilterSections from "../../ui/filters/filter-sections"
import { type LogRecord, type LogRowLinks, logTimeFormat, toLogRowView } from "../../ui/logs/log-row-view"
import * as LogsStream from "../../ui/logs/logs-stream"
import * as Popover from "../../ui/popover"
import * as ToggleGroup from "../../ui/toggle-group"
import * as Tooltip from "../../ui/tooltip"
import * as LogDetail from "../log-sheet"
import type { LogSource, LogsSearchPage } from "../log-source"
import {
	FetchAttributeKeys,
	FetchFacets,
	FetchFirstPage,
	FetchNextPage,
	FetchPatterns,
	FetchVolume,
	ReadPreferences,
	ReadSource,
	SavePreferences,
	WaitSearchDebounce,
} from "./command"
import {
	allLogs,
	brushRange,
	FETCH_THRESHOLD,
	firstPageOf,
	HISTOGRAM_TARGET_POINTS,
	hasNextPage,
	lastCursor,
	PAGE_SIZE,
} from "./derive"
import { patternSearchTerm } from "./log-patterns"
import { Message } from "./message"
import { type LogsWindow, type Model, OutMessage } from "./model"
import {
	chipId,
	type Facet,
	facetFiltersOf,
	listFiltersOf,
	type LogsQuery,
	logFilterChips,
	modeOf,
	paramsOf,
	volumeFiltersOf,
	withoutChips,
	withoutFilters,
	withoutMatchMode,
} from "./query"
import { parseLogSearch } from "./search-query"
import { initSearchHelp } from "./view-search-help"

export type Return = Update.ReturnWithOutMessage<Model, Message, OutMessage, LogSource>
type Cmd = Command.Command<Message, never, LogSource>

/** What the host hands the explorer on every call: its URL's query, the window it resolved, and the app. */
export interface Input {
	readonly query: LogsQuery
	/** `null` until the host resolves the window: nothing is requested before. */
	readonly window: LogsWindow | null
	/** The app-wide namespace pin, applied to every read; `null` in an app without one. */
	readonly pinnedNamespace: string | null
	readonly timeZone: string
	/** Scopes request keys: the org, or Maple Local's single tenant. */
	readonly scope: string
	/** Where a row's trace and log links go. */
	readonly links: LogRowLinks
	/** The sheet shows an Infrastructure tab for this log; absent means it never does. */
	readonly hasInfraTab?: (log: LogRecord) => boolean
}

export type InitOptions = Readonly<{
	id: string
	/** The app's path for one log's page, before its key; without it, no full-page link or permalink. */
	logPagePath?: string
	/** The URL's search, so the box shows it on entry. */
	searchText?: string | undefined
}>

const NO_BRUSH = { left: null, right: null, isSelecting: false }

export const init = (options: InitOptions): Readonly<{ model: Model; commands: ReadonlyArray<Cmd> }> => ({
	model: {
		id: options.id,
		logPagePath: options.logPagePath ?? null,
		hasPatterns: false,
		isSourceRead: false,
		window: null,
		firstPage: Keyed.idle(),
		pagination: freshLaterPages(0),
		facets: Keyed.idle(),
		isFilterRailMounted: false,
		volume: Keyed.idle(),
		attributeKeys: Keyed.idle(),
		patterns: Keyed.idle(),
		volumeChart: Chart.init(),
		volumeBrush: NO_BRUSH,
		stream: LogsStream.init(options.id, []),
		wrap: false,
		density: "compact",
		searchText: options.searchText ?? "",
		searchGeneration: 0,
		locale: "en-US",
		isInspecting: false,
		isScrolledAway: false,
		filterSections: FilterSections.init(),
		toolbarTooltip: Tooltip.init(`${options.id}-toolbar-tooltip`),
		columnsPopover: Popover.init(`${options.id}-columns-popover`, { align: "end" }),
		searchHelp: initSearchHelp(),
		modeToggle: ToggleGroup.init({ label: "Logs view", values: ["list"] }),
		detail: LogDetail.init(`${options.id}-detail`, { logPagePath: options.logPagePath }),
		selectedIndex: null,
		chartRuntime: { _tag: "Loading" },
		themeColors: null,
	},
	commands: [
		ReadSource(),
		ReadPreferences(),
		Command.mapMessage(FilterSections.ReadRemembered(), (message) =>
			Message.GotFilterSectionsMessage({ message }),
		),
		LoadChartRuntime(),
	],
})

const changed = (model: Model, query: LogsQuery, isReplace = false): Return => ({
	model,
	outMessage: OutMessage.ChangedQuery({ query, isReplace }),
})

const rowsOf = (model: Model, input: Input) => {
	const time = logTimeFormat(input.timeZone)
	const pinned = input.query.columns ?? []
	return Arr.map(allLogs(firstPageOf(model), model.pagination), (log) =>
		toLogRowView(log, pinned, time, input.links),
	)
}

const toStream = (message: LogsStream.Message) => Message.GotStreamMessage({ message })

const inspectOf = (out: LogsStream.OutMessage | undefined): Partial<Model> =>
	out?._tag === "ChangedInspecting"
		? { isInspecting: out.isInspecting, isScrolledAway: out.isScrolledAway }
		: {}

/** New data (a reload, a filter): expansion was made on the old rows, so it goes. */
const replaceStreamRows = (model: Model, input: Input): Return => {
	const result = LogsStream.replaceRows(model.stream, rowsOf(model, input))
	return {
		model: { ...model, stream: result.model, selectedIndex: null, ...inspectOf(result.outMessage) },
		commands: Command.mapMessages(result.commands ?? [], toStream),
	}
}

/** More of the same logs (a later page, a pinned column, a new zone): expansion stays. */
const setStreamRows = (model: Model, input: Input): Model => ({
	...model,
	stream: LogsStream.setRows(model.stream, rowsOf(model, input)).model,
})

type Step = Readonly<{ model: Model; commands: ReadonlyArray<Cmd> }>

/** `Some` writes the slot and returns its fetch. */
const keyed = <A, E>(
	step: Step,
	slot: (model: Model) => Keyed.Keyed<A, E>,
	key: string,
	mode: Keyed.RequestMode,
	write: (model: Model, next: Keyed.Keyed<A, E>) => Model,
	fetch: (key: string) => Cmd,
): Step =>
	Option.match(Keyed.request(slot(step.model), key, mode), {
		onNone: () => step,
		onSome: (next) => ({ model: write(step.model, next), commands: [...step.commands, fetch(key)] }),
	})

const isPatternsMode = (model: Model, input: Input) => model.hasPatterns && modeOf(input.query) === "patterns"

/**
 * Every read the explorer shows, keyed by its inputs, for `window`. `mode` refreshes the active
 * mode's main read (the stream or the patterns); the others refetch only when their key moves.
 * `facetsMode` is the rail's own retry.
 */
const requestAll = (
	model: Model,
	input: Input,
	window: LogsWindow,
	mode: Keyed.RequestMode,
	facetsMode: Keyed.RequestMode = "Load",
): Return => {
	const { query, pinnedNamespace: pin, scope } = input
	const filters = listFiltersOf(query, pin)
	const bucketSeconds = computeBucketSeconds(window.startTime, window.endTime, HISTOGRAM_TARGET_POINTS)
	const isPatterns = isPatternsMode(model, input)
	// Which main read a patterns URL wants is unknown until the source answers.
	const isMainReadPending = !model.isSourceRead && modeOf(query) === "patterns"
	const listRequest = { ...window, filters, limit: PAGE_SIZE, cursor: null }
	const facetsRequest = { ...window, filters: facetFiltersOf(query, pin) }
	const volumeRequest = { ...window, filters: volumeFiltersOf(query, pin), bucketSeconds }
	const patternsRequest = { ...window, filters }
	const steps: ReadonlyArray<(step: Step) => Step> = [
		(step) =>
			isPatterns || isMainReadPending
				? step
				: keyed(
						step,
						(m) => m.firstPage,
						requestKey(scope, "logs.searchLogs", listRequest),
						mode,
						(m, firstPage) => ({ ...m, firstPage }),
						(key) => FetchFirstPage({ key, request: listRequest }),
					),
		(step) =>
			!isPatterns
				? step
				: keyed(
						step,
						(m) => m.patterns,
						requestKey(scope, "logs.logPatterns", patternsRequest),
						mode,
						(m, patterns) => ({ ...m, patterns }),
						(key) => FetchPatterns({ key, request: patternsRequest }),
					),
		(step) =>
			!step.model.isFilterRailMounted
				? step
				: keyed(
						step,
						(m) => m.facets,
						requestKey(scope, "logs.logFacets", facetsRequest),
						facetsMode,
						(m, facets) => ({ ...m, facets }),
						(key) => FetchFacets({ key, request: facetsRequest }),
					),
		(step) =>
			keyed(
				step,
				(m) => m.volume,
				requestKey(scope, "logs.logVolume", volumeRequest),
				"Load",
				(m, volume) => ({ ...m, volume }),
				(key) => FetchVolume({ key, request: volumeRequest }),
			),
		(step) =>
			keyed(
				step,
				(m) => m.attributeKeys,
				requestKey(scope, "logs.logAttributeKeys", window),
				"Load",
				(m, attributeKeys) => ({ ...m, attributeKeys }),
				(key) => FetchAttributeKeys({ key, request: window }),
			),
	]
	const done = Arr.reduce<(typeof steps)[number], Step>(
		steps,
		{ model: { ...model, window }, commands: [] },
		(step, next) => next(step),
	)
	const isNewFirstPage = done.model.firstPage.key !== model.firstPage.key
	return {
		model: isNewFirstPage
			? { ...done.model, pagination: freshLaterPages(model.pagination.generation + 1) }
			: done.model,
		commands: done.commands,
	}
}

/**
 * The host's query, window, pin or zone moved: rows are rebuilt (columns, zone) and every read
 * whose key moved goes out. `mode: "Refresh"` is the host's Reload: the main read refetches anyway.
 */
export const load = (model: Model, input: Input, mode: Keyed.RequestMode = "Load"): Return => {
	const rebuilt = setStreamRows(model, input)
	return input.window === null ? { model: rebuilt } : requestAll(rebuilt, input, input.window, mode)
}

/** The host's "Jump to latest": the stream scrolls to the top; the host reloads alongside. */
export const jumpToLatest = (model: Model): Return => {
	const jumped = LogsStream.jumpToLatest(model.stream)
	return {
		model: { ...model, stream: jumped.model, ...inspectOf(jumped.outMessage) },
		commands: Command.mapMessages(jumped.commands ?? [], toStream),
	}
}

/**
 * The URL moved from `previous` to `next` (Back, a link): when that changed the applied search,
 * the box shows the new one. Other moves (a column, a facet) leave the draft as typed.
 */
export const followSearch = (model: Model, previous: LogsQuery, next: LogsQuery): Model =>
	(previous.search ?? "") === (next.search ?? "") ? model : withSearchText(model, next.search ?? "")

/** A search the host set itself (a saved view): the box shows it, and a pending debounce is void. */
export const withSearchText = (model: Model, text: string): Model => ({
	...model,
	searchText: text,
	searchGeneration: model.searchGeneration + 1,
})

/**
 * Asks for the next page, one at a time, never while the first page refreshes; also the retry of
 * a page that failed.
 */
const fetchNext =
	(input: Input) =>
	(result: Return): Return => {
		const { model } = result
		const firstPage = firstPageOf(model)
		const cursor = lastCursor(firstPage, model.pagination)
		if (
			model.window === null ||
			model.firstPage.key === null ||
			model.pagination.isFetching ||
			AsyncData.isRefreshing(model.firstPage.data) ||
			!hasNextPage(firstPage, model.pagination) ||
			cursor === null
		)
			return result
		const request = {
			...model.window,
			filters: listFiltersOf(input.query, input.pinnedNamespace),
			limit: PAGE_SIZE,
			cursor,
		}
		return {
			...result,
			model: { ...model, pagination: fetchingNext(model.pagination) },
			commands: [
				...(result.commands ?? []),
				FetchNextPage({ key: model.firstPage.key, generation: model.pagination.generation, request }),
			],
		}
	}

/**
 * Once the window's last row is within `FETCH_THRESHOLD` of the end, the next page is fetched.
 * A failed page waits for its retry.
 */
const fetchIfNearEnd =
	(input: Input) =>
	(result: Return): Return => {
		const { model } = result
		const lastIndex = model.stream.window.at(-1)?.index ?? -1
		const count = allLogs(firstPageOf(model), model.pagination).length
		return lastIndex < 0 || model.pagination.isFailed || lastIndex < count - FETCH_THRESHOLD
			? result
			: fetchNext(input)(result)
	}

const acceptFirstPage = (
	model: Model,
	key: string,
	result: Result.Result<LogsSearchPage, LoadFailure>,
	input: Input,
): Return => {
	const firstPage = Keyed.accept(model.firstPage, key, result)
	if (firstPage === model.firstPage) return { model }
	// A refreshed first page owns a fresh set of later pages; its rows replace the stream's.
	const next = { ...model, firstPage, pagination: freshLaterPages(model.pagination.generation + 1) }
	return fetchIfNearEnd(input)(replaceStreamRows(next, input))
}

const acceptNextPage = (
	model: Model,
	key: string,
	generation: number,
	result: Result.Result<LogsSearchPage, LoadFailure>,
	input: Input,
): Return => {
	if (key !== model.firstPage.key || generation !== model.pagination.generation) return { model }
	const pagination = appendedPage(model.pagination, result)
	return fetchIfNearEnd(input)({ model: setStreamRows({ ...model, pagination }, input) })
}

const liftChild = <ChildMessage>(
	model: Model,
	commands: ReadonlyArray<Command.Command<ChildMessage, never, LogSource>> | undefined,
	toMessage: (message: ChildMessage) => Message,
): Return => ({ model, commands: Command.mapMessages(commands ?? [], toMessage) })

const toDetail = (message: LogDetail.Message) => Message.GotDetailMessage({ message })

const withAttribute = (
	query: LogsQuery,
	filter: Readonly<{ source: "log" | "resource"; key: string; value: string; negated: boolean }>,
): LogsQuery => ({ ...query, attrs: addLogAttributeFilter(query.attrs, filter) })

const foldStreamOut = (model: Model, out: LogsStream.OutMessage, input: Input): Return =>
	LogsStream.OutMessage.match<Return>(out, {
		OpenedLog: ({ index }) => {
			const row = model.stream.rows[index]
			if (row === undefined) return { model }
			const opened = LogDetail.open(
				model.detail,
				row.log,
				{ orgId: input.scope, pinnedNamespace: input.pinnedNamespace },
				input.hasInfraTab?.(row.log) ?? false,
			)
			return {
				...liftChild(
					{ ...model, detail: opened.model, selectedIndex: index },
					opened.commands,
					toDetail,
				),
				outMessage: OutMessage.OpenedLog({ log: row.log }),
			}
		},
		ChangedInspecting: ({ isInspecting, isScrolledAway }) => ({
			model: { ...model, isInspecting, isScrolledAway },
		}),
		ChoseAttributeFilter: (filter) => changed(model, withAttribute(input.query, filter)),
	})

const foldStream = (model: Model, message: LogsStream.Message, input: Input): Return => {
	const result = LogsStream.update(model.stream, message)
	const streamed = { ...model, stream: result.model }
	const out =
		result.outMessage === undefined
			? { model: streamed }
			: foldStreamOut(streamed, result.outMessage, input)
	const withOut: Return = Update.withOutMessage(
		{
			model: out.model,
			commands: [...Command.mapMessages(result.commands ?? [], toStream), ...(out.commands ?? [])],
		},
		out.outMessage,
	)
	return message._tag === "ChangedVirtualWindow" ? fetchIfNearEnd(input)(withOut) : withOut
}

const foldDetail = (model: Model, message: LogDetail.Message, input: Input): Return => {
	const next = LogDetail.update(model.detail, message)
	const lifted = liftChild({ ...model, detail: next.model }, next.commands, toDetail)
	const out = next.outMessage
	if (out === undefined) return lifted
	return LogDetail.OutMessage.match<Return>(out, {
		Closed: () => ({ ...lifted, model: { ...lifted.model, selectedIndex: null } }),
		Copied: ({ label, isOk }) => ({ ...lifted, outMessage: OutMessage.Copied({ label, isOk }) }),
		ChoseAttributeFilter: (filter) => ({
			...changed(lifted.model, withAttribute(input.query, filter)),
			commands: lifted.commands ?? [],
		}),
		SelectedLog: ({ log }) => {
			const shown = LogDetail.viewLog(lifted.model.detail, log, input.hasInfraTab?.(log) ?? false)
			return {
				model: { ...lifted.model, detail: shown.model },
				commands: [
					...(lifted.commands ?? []),
					...Command.mapMessages(shown.commands ?? [], toDetail),
				],
				outMessage: OutMessage.OpenedLog({ log }),
			}
		},
	})
}

const savePreferences = (model: Model): Return => ({
	model,
	commands: [SavePreferences({ wrap: model.wrap, density: model.density })],
})

/** A sidebar pick is an exact value: a clause's substring mode on that list goes with it. */
const editedFacet = (
	query: LogsQuery,
	facet: Facet,
	edit: Parameters<typeof editFacet>[2],
	isExact: boolean,
): LogsQuery => {
	const next = editFacet(query, paramsOf(facet), edit)
	return isExact ? withoutMatchMode(next, facet) : next
}

export const update = (model: Model, message: Message, input: Input): Return => {
	const { query } = input
	return Message.match<Return>(message, {
		CompletedReadSource: ({ hasPatterns }) => load({ ...model, hasPatterns, isSourceRead: true }, input),
		CompletedFetchFirstPage: ({ key, result }) => acceptFirstPage(model, key, result, input),
		CompletedFetchNextPage: ({ key, generation, result }) =>
			acceptNextPage(model, key, generation, result, input),
		CompletedFetchFacets: ({ key, result }) => ({
			model: { ...model, facets: Keyed.accept(model.facets, key, result) },
		}),
		CompletedFetchVolume: ({ key, result }) => ({
			model: { ...model, volume: Keyed.accept(model.volume, key, result) },
		}),
		CompletedFetchAttributeKeys: ({ key, result }) => ({
			model: { ...model, attributeKeys: Keyed.accept(model.attributeKeys, key, result) },
		}),
		CompletedFetchPatterns: ({ key, result }) => ({
			model: { ...model, patterns: Keyed.accept(model.patterns, key, result) },
		}),
		CompletedReadPreferences: ({ wrap, density, locale }) => ({
			model: { ...model, wrap, density, locale },
		}),
		CompletedSavePreference: () => ({ model }),
		...chartEnvHandlers(model),
		MountedFilterRail: () =>
			model.isFilterRailMounted ? { model } : load({ ...model, isFilterRailMounted: true }, input),
		ClickedRetry: () => load(model, input, "Refresh"),
		ClickedRetryNextPage: () => fetchNext(input)({ model }),
		ClickedRetryFacets: () =>
			model.window === null || model.facets.key === null
				? { model }
				: requestAll(model, input, model.window, "Load", "Refresh"),
		ToggledFacetOption: ({ facet, name }) =>
			changed(
				model,
				editedFacet(query, facet, (lists) => toggledValue(lists, name), true),
			),
		ClickedOnlyFacetOption: ({ facet, name }) =>
			changed(
				model,
				editedFacet(query, facet, () => onlyValue(name), true),
			),
		ClickedExcludeFacetOption: ({ facet, name }) =>
			changed(
				model,
				editedFacet(query, facet, (lists) => excludedValue(lists, name), false),
			),
		ClickedClearAllFilters: () => changed({ ...model, searchText: "" }, withoutFilters(query)),
		RemovedFilterChip: ({ chipId: id }) =>
			changed(
				model,
				withoutChips(
					query,
					Arr.filter(logFilterChips(query), (chip) => chipId(chip) === id),
				),
			),
		ClickedClearFilterChips: () => changed(model, withoutChips(query, logFilterChips(query))),
		ChangedSearchText: ({ text }) => {
			const searchGeneration = model.searchGeneration + 1
			return {
				model: { ...model, searchText: text, searchGeneration },
				commands: [WaitSearchDebounce({ generation: searchGeneration })],
			}
		},
		ElapsedSearchDebounce: ({ generation }) => {
			if (generation !== model.searchGeneration) return { model }
			// A pasted trace id (or traceparent) becomes the trace scope; anything else searches bodies.
			const parsed = parseLogSearch(model.searchText)
			return parsed?.kind === "trace"
				? changed(
						{ ...model, searchText: "" },
						{ ...query, search: undefined, traceId: parsed.traceId },
					)
				: changed(model, { ...query, search: parsed?.text })
		},
		ClickedWrap: () => savePreferences({ ...model, wrap: !model.wrap }),
		ClickedDensity: () =>
			savePreferences({ ...model, density: model.density === "compact" ? "comfortable" : "compact" }),
		ClickedClearNamespacePin: () => ({ model, outMessage: OutMessage.ClickedClearNamespacePin() }),
		// The picked keys go in `columns`; none leaves the URL.
		ToggledColumn: ({ key }) => {
			const pinned = query.columns ?? []
			const next = pinned.includes(key) ? Arr.filter(pinned, (k) => k !== key) : [...pinned, key]
			return changed(model, { ...query, columns: next.length > 0 ? next : undefined })
		},
		// A pattern opens the list, searched by its longest literal run.
		ClickedPattern: ({ pattern }) => {
			const search = patternSearchTerm(pattern.template) || query.search
			return changed({ ...model, searchText: search ?? "" }, { ...query, mode: undefined, search })
		},
		GotStreamMessage: ({ message: inner }) => foldStream(model, inner, input),
		GotDetailMessage: ({ message: inner }) => foldDetail(model, inner, input),
		GotFilterSectionsMessage: ({ message: inner }) => {
			const next = FilterSections.update(model.filterSections, inner)
			return liftChild({ ...model, filterSections: next.model }, next.commands, (m) =>
				Message.GotFilterSectionsMessage({ message: m }),
			)
		},
		GotToolbarTooltipMessage: ({ message: inner }) => {
			const next = Tooltip.update(model.toolbarTooltip, inner)
			return liftChild({ ...model, toolbarTooltip: next.model }, next.commands, (m) =>
				Message.GotToolbarTooltipMessage({ message: m }),
			)
		},
		GotColumnsPopoverMessage: ({ message: inner }) => {
			const next = Popover.update(model.columnsPopover, inner)
			return liftChild({ ...model, columnsPopover: next.model }, next.commands, (m) =>
				Message.GotColumnsPopoverMessage({ message: m }),
			)
		},
		GotSearchHelpMessage: ({ message: inner }) => {
			const next = Popover.update(model.searchHelp, inner)
			return liftChild({ ...model, searchHelp: next.model }, next.commands, (m) =>
				Message.GotSearchHelpMessage({ message: m }),
			)
		},
		GotModeToggleMessage: ({ message: inner }) => {
			const next = ToggleGroup.update(model.modeToggle, inner)
			const lifted = liftChild({ ...model, modeToggle: next.model }, next.commands, (m) =>
				Message.GotModeToggleMessage({ message: m }),
			)
			if (inner._tag !== "ClickedItem" || inner.value === modeOf(query)) return lifted
			return {
				...changed(lifted.model, {
					...query,
					mode: inner.value === "patterns" ? "patterns" : undefined,
				}),
				commands: lifted.commands ?? [],
			}
		},
		GotVolumeChartMessage: ({ message: inner }) => {
			const next = Chart.update(model.volumeChart, inner)
			const hovered = inner._tag === "ChangedChartFocus" ? Option.getOrNull(inner.maybeKey) : null
			const volumeBrush =
				model.volumeBrush.isSelecting && hovered !== null
					? { ...model.volumeBrush, right: hovered }
					: model.volumeBrush
			return liftChild({ ...model, volumeChart: next.model, volumeBrush }, next.commands, (m) =>
				Message.GotVolumeChartMessage({ message: m }),
			)
		},
		PressedVolumeChart: () =>
			Option.match(model.volumeChart.activeKey, {
				onNone: () => ({ model }),
				onSome: (bucket) => ({
					model: { ...model, volumeBrush: { left: bucket, right: null, isSelecting: true } },
				}),
			}),
		ReleasedVolumeChart: () => {
			const { left, right, isSelecting } = model.volumeBrush
			const cleared = { ...model, volumeBrush: NO_BRUSH }
			const buckets = Option.getOrUndefined(AsyncData.getData(model.volume.data)) ?? []
			const range = isSelecting && left !== null ? brushRange(left, right ?? left, buckets) : undefined
			return range === undefined
				? { model: cleared }
				: { model: cleared, outMessage: OutMessage.ChoseTimeRange(range) }
		},
		LeftVolumeChart: () =>
			model.volumeBrush.isSelecting ? { model: { ...model, volumeBrush: NO_BRUSH } } : { model },
	})
}
