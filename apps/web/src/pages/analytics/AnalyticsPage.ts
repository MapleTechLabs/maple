/** `/analytics`: web analytics (overview, AI traffic, Search). One instance per org; the URL arrives as props. */
import { Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { SignalPresences } from "@maple/views/data/signal-presence"
import {
	FilterSectionsModel,
	initFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { Number as Num, Array as Arr, Duration, Schema, Stream, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { toggleFilterValue, toggleTraffic } from "./model/filters"
import { nextSort } from "../../kit/table-sort"
import { pollTicks } from "../../data/poll"
import { encodeJson } from "@maple/views/data/request-key"
import { AppRoute, hrefOf } from "../../route"
import { AnalyticsSearch } from "../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate } from "../../app-requests"
import { reportRails } from "../../chrome"
import { railSheetsOf } from "../../kit/DashboardPage"
import { FILTER_RAIL } from "../../outbox"
import { nativePageProps } from "../../context"
import {
	ANALYTICS_READ_LAYERS,
	type AnalyticsSlot,
	GetAnalyticsAiCrawlers,
	GetAnalyticsAiReferrals,
	GetAnalyticsBreakdowns,
	GetAnalyticsLive,
	GetAnalyticsMix,
	GetAnalyticsPageviews,
	GetAnalyticsPreviousAiReferrals,
	GetAnalyticsPreviousPageviews,
	GetAnalyticsPreviousSummary,
	GetAnalyticsSummary,
	GetAnalyticsTimeseries,
	GetSearchConsoleOverview,
	GetSearchConsoleStatus,
	GetSearchConsoleTimeseries,
	ListAnalyticsEvents,
	ListAnalyticsPages,
	ListAnalyticsTraceSamples,
	ListSearchConsoleLanding,
	ListSearchConsoleQueries,
	ResolveAnalyticsWindow,
} from "../../queries/analytics"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import { ReadSignalPresence } from "../../queries/users"
import {
	AnalyticsMessage,
	CompleteReloadSpin,
	type FilterKey,
	ReadAnalyticsFilterSections,
	RefetchAnalytics,
	RefreshAnalytics,
} from "./messages"
import { DEFAULT_PRESET, PageView } from "./PageView"
import { type Model as ViewModel, panelOf, SEARCH_DATA_SLOTS } from "./Parts"
import { filtersOf, readsOf, type Search, searchSiteOf, searchSortOf, tabOf } from "./reads"
import { PanelState, SearchSort, type SearchSortKey } from "./rows"
import { TRAFFIC_TOKENS } from "./TrafficChart"
import { SearchConsoleSortKey } from "@maple/domain/http"

export const AnalyticsProps = nativePageProps({ search: AnalyticsSearch })
type AnalyticsProps = typeof AnalyticsProps.Type

const AnalyticsModel = Schema.Struct({
	/** The Search tab's table sorts; a metric sort is part of its read's request. */
	searchSorts: Schema.Record(Schema.String, SearchSort),
	/** The Search tab's picked tile; `null` until someone picks. */
	searchMetric: Schema.NullOr(SearchConsoleSortKey),
	panels: Schema.Record(Schema.String, PanelState),
	/** The card whose table is open in the expand dialog. */
	expandedPanel: Schema.NullOr(Schema.String),
	failedFavicons: Schema.Array(Schema.String),
	/** The page and site one row click added to the filters: its second click takes both out again. */
	rowPick: Schema.NullOr(Schema.Struct({ pagePath: Schema.String, host: Schema.String })),
	filterSections: FilterSectionsModel,
	chart: Chart.Model,
	/** The tab the card state belongs to: a tab change drops it. */
	tab: Schema.String,
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})
type Model = typeof AnalyticsModel.Type

/** A read as the Foldkit page's Keyed slot held it: none yet, refreshing, failed, or answered. */
const asData = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): AsyncData.AsyncData<A, LoadFailure> =>
	AsyncResult.matchWithError(result, {
		onInitial: (initial) => (initial.waiting ? AsyncData.Loading() : AsyncData.Idle()),
		onError: (error, failure) => (failure.waiting ? AsyncData.Loading() : AsyncData.Failure({ error })),
		onDefect: (defect) => AsyncData.Failure({ error: toLoadFailure(defect) }),
		onSuccess: (success) =>
			success.waiting
				? AsyncData.Refreshing({ data: success.value })
				: AsyncData.Success({ data: success.value }),
	})

const successOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | undefined =>
	AsyncResult.isSuccess(result) ? result.value : undefined

type QueryResults = Readonly<{
	window: AsyncResult.AsyncResult<typeof ResolveAnalyticsWindow.success.Type>
	presence: AsyncResult.AsyncResult<SignalPresences, LoadFailure>
	/** Absent for the status read itself. */
	searchStatus?:
		| AsyncResult.AsyncResult<typeof GetSearchConsoleStatus.success.Type, LoadFailure>
		| undefined
}>

/** The reads once the window resolved; none before. */
const readsFor = (props: AnalyticsProps, model: Model, queries: QueryResults) => {
	const window = successOf(queries.window)
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(window), (window) =>
			readsOf({
				search: props.search,
				window,
				orgId: props.context.orgId,
				presence: asData(queries.presence),
				status: Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(queries.searchStatus), successOf),
				),
				searchSorts: model.searchSorts,
			}),
		),
	)
}

const AnalyticsDef = Html.component({
	name: "AnalyticsPage",
	props: AnalyticsProps,
	model: AnalyticsModel,
	message: AnalyticsMessage,
	queries: {
		window: {
			query: ResolveAnalyticsWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		presence: { query: ReadSignalPresence, args: ({ props }) => ({ orgId: props.context.orgId }) },
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: TRAFFIC_TOKENS }) },
		breakdowns: {
			query: GetAnalyticsBreakdowns,
			args: ({ props, model, queries }) =>
				readsFor(props, model, { window: queries.window, presence: queries.presence })?.breakdowns,
			// Each card's first sort is read once, as the breakdowns land.
			onChange: (result) =>
				AsyncResult.isSuccess(result) && !result.waiting
					? AnalyticsMessage.SettledBreakdowns()
					: undefined,
		},
		events: {
			query: ListAnalyticsEvents,
			args: ({ props, model, queries }) =>
				readsFor(props, model, { window: queries.window, presence: queries.presence })?.events,
		},
		live: {
			query: GetAnalyticsLive,
			args: ({ props, model, queries }) =>
				readsFor(props, model, { window: queries.window, presence: queries.presence })?.live,
		},
		summary: {
			query: GetAnalyticsSummary,
			args: ({ props, model, queries }) =>
				readsFor(props, model, { window: queries.window, presence: queries.presence })?.summary,
		},
		mix: {
			query: GetAnalyticsMix,
			// Under `traffic: all` the mix is the summary itself: one read, not two.
			args: ({ props, model, queries }) =>
				filtersOf(props.search).traffic === "all"
					? undefined
					: readsFor(props, model, { window: queries.window, presence: queries.presence })?.mix,
		},
		timeseries: {
			query: GetAnalyticsTimeseries,
			args: ({ props, model, queries }) =>
				readsFor(props, model, { window: queries.window, presence: queries.presence })?.timeseries,
		},
		pageviews: {
			query: GetAnalyticsPageviews,
			args: ({ props, model, queries }) =>
				readsFor(props, model, { window: queries.window, presence: queries.presence })?.pageviews,
		},
		pages: {
			query: ListAnalyticsPages,
			args: ({ props, model, queries }) =>
				readsFor(props, model, { window: queries.window, presence: queries.presence })?.pages,
		},
		previousSummary: {
			query: GetAnalyticsPreviousSummary,
			args: ({ props, model, queries }) =>
				readsFor(props, model, { window: queries.window, presence: queries.presence })
					?.previousSummary,
		},
		previousPageviews: {
			query: GetAnalyticsPreviousPageviews,
			args: ({ props, model, queries }) =>
				readsFor(props, model, { window: queries.window, presence: queries.presence })
					?.previousPageviews,
		},
		traceSamples: {
			query: ListAnalyticsTraceSamples,
			args: ({ props, model, queries }) =>
				readsFor(props, model, { window: queries.window, presence: queries.presence })?.traceSamples,
		},
		aiReferrals: {
			query: GetAnalyticsAiReferrals,
			args: ({ props, model, queries }) =>
				readsFor(props, model, { window: queries.window, presence: queries.presence })?.aiReferrals,
		},
		previousAiReferrals: {
			query: GetAnalyticsPreviousAiReferrals,
			args: ({ props, model, queries }) =>
				readsFor(props, model, { window: queries.window, presence: queries.presence })
					?.previousAiReferrals,
		},
		aiCrawlers: {
			query: GetAnalyticsAiCrawlers,
			args: ({ props, model, queries }) =>
				readsFor(props, model, { window: queries.window, presence: queries.presence })?.aiCrawlers,
		},
		searchStatus: {
			query: GetSearchConsoleStatus,
			args: ({ props, model, queries }) =>
				readsFor(props, model, { window: queries.window, presence: queries.presence })?.searchStatus,
		},
		searchOverview: {
			query: GetSearchConsoleOverview,
			args: ({ props, model, queries }) => readsFor(props, model, queries)?.searchOverview,
		},
		searchTimeseries: {
			query: GetSearchConsoleTimeseries,
			args: ({ props, model, queries }) => readsFor(props, model, queries)?.searchTimeseries,
		},
		searchQueries: {
			query: ListSearchConsoleQueries,
			args: ({ props, model, queries }) => readsFor(props, model, queries)?.searchQueries,
		},
		searchLanding: {
			query: ListSearchConsoleLanding,
			args: ({ props, model, queries }) => readsFor(props, model, queries)?.searchLanding,
		},
	},
})

type Queries = Parameters<Parameters<typeof AnalyticsDef.view>[0]>[0]["queries"]

const slot = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>) => ({ key: null, data: asData(result) })

/** What the views read: the page's state beside each read as a Keyed slot. */
const viewModelOf = (props: AnalyticsProps, model: Model, queries: Queries): ViewModel => {
	const window = successOf(queries.window) ?? null
	const mixIsSummary = filtersOf(props.search).traffic === "all"
	return {
		...model,
		search: props.search,
		window,
		nowMs: window?.nowMs ?? 0,
		breakdowns: slot(queries.breakdowns),
		events: slot(queries.events),
		live: slot(queries.live),
		summary: slot(queries.summary),
		mix: mixIsSummary ? slot(queries.summary) : slot(queries.mix),
		mixIsSummary,
		timeseries: slot(queries.timeseries),
		pageviews: slot(queries.pageviews),
		pages: slot(queries.pages),
		previousSummary: slot(queries.previousSummary),
		previousPageviews: slot(queries.previousPageviews),
		aiReferrals: slot(queries.aiReferrals),
		previousAiReferrals: slot(queries.previousAiReferrals),
		aiCrawlers: slot(queries.aiCrawlers),
		traceSamples: slot(queries.traceSamples),
		searchStatus: slot(queries.searchStatus),
		searchOverview: slot(queries.searchOverview),
		searchTimeseries: slot(queries.searchTimeseries),
		searchQueries: slot(queries.searchQueries),
		searchLanding: slot(queries.searchLanding),
		presence: asData(queries.presence),
		themeColors: successOf(queries.themeColors) ?? null,
	}
}

const searchHref = (search: Search) => hrefOf(AppRoute.Analytics({ search }))
const navigate = (search: Search) => Navigate.make({ url: searchHref(search), isReplace: false })

/** An empty value drops out of the URL. */
const withFilter = (search: Search, key: FilterKey, value: string | undefined): Search => ({
	...search,
	[key]: value === "" ? undefined : value,
})

type RowPick = { readonly pagePath: string; readonly host: string }

/** Whether the filters are still the page and site that row click added. */
const isPicked = (pick: RowPick | null, search: Search): boolean => {
	const filters = filtersOf(search)
	return pick !== null && filters.pagePath === pick.pagePath && filters.host === pick.host
}

/** A row's filter, toggled. The same path on two sites is two pages, so a site's row sets its host too. */
export const withRowFilter = (
	search: Search,
	key: FilterKey,
	value: string,
	host: string | undefined,
	rowPick: RowPick | null,
): Search => {
	const filters = filtersOf(search)
	if (host === undefined) {
		const next = withFilter(search, key, toggleFilterValue(filters[key], value))
		// Filtered to one site, the rows no longer name it.
		const isUndone = key === "pagePath" && filters[key] === value && isPicked(rowPick, search)
		return isUndone ? withFilter(next, "host", undefined) : next
	}
	const isSet = filters[key] === value && filters.host === host
	return withFilter(withFilter(search, key, isSet ? undefined : value), "host", isSet ? undefined : host)
}

/** A row click: where it goes, and the page and site it added to the filters. */
const rowClick = (
	{ props, model }: { readonly props: AnalyticsProps; readonly model: Model },
	{ key, value, host }: { readonly key: FilterKey; readonly value: string; readonly host?: string },
) => {
	const search = withRowFilter(props.search, key, value, host, model.rowPick)
	const isAdded =
		host !== undefined && filtersOf(props.search).host !== host && filtersOf(search).host === host
	return {
		request: navigate(search),
		rowPick: isAdded ? { pagePath: value, host } : model.rowPick,
	}
}

/** The window, the tab, the property and the charted metric stay; the filters go. */
const clearedFilters = (search: Search): Search => ({
	startTime: search.startTime,
	endTime: search.endTime,
	timePreset: search.timePreset,
	tab: search.tab,
	site: search.site,
	metric: search.metric,
})

const withPanel = (model: Model, panel: string, patch: Partial<PanelState>): Partial<Model> => ({
	panels: { ...model.panels, [panel]: { ...panelOf(model, panel), ...patch } },
})

const hasRows = <A>(result: AsyncResult.AsyncResult<ReadonlyArray<A>, LoadFailure>): boolean =>
	(successOf(result)?.length ?? 0) > 0

/** Of `slots`, the ones whose read failed: a Try again asks again for those alone. */
const failedOf = (queries: Queries, slots: ReadonlyArray<AnalyticsSlot>): ReadonlyArray<AnalyticsSlot> =>
	Arr.filter(slots, (name) => isFailed(queries[name]))

const isFailed = (result: AsyncResult.AsyncResult<unknown, unknown>): boolean => AsyncResult.isFailure(result)

const SEARCH_SLOTS: ReadonlyArray<AnalyticsSlot> = ["searchStatus", ...SEARCH_DATA_SLOTS]

/** The live badge's poll: twice inside the server's 15s cache TTL. */
const POLL_SECONDS = 15
/** The Search tab's status re-read while the first import runs. */
const SEARCH_IMPORT_POLL_SECONDS = 60

export const AnalyticsPageNoDeps = AnalyticsDef.make({
	init: ($) =>
		$.set({
			searchSorts: {},
			searchMetric: null,
			panels: {},
			expandedPanel: null,
			failedFavicons: [],
			rowPick: null,
			filterSections: initFilterSections(),
			chart: Chart.init(),
			tab: tabOf($.props.search),
			refreshVersion: 0,
			isReloading: false,
		}).run(ReadAnalyticsFilterSections()),
	update: {
		// A tab switch unmounts the other tab's cards, and with them their tab, search, sort and dialog.
		// Other filters, from the rail or the history, are the viewer's own: no row click added them.
		ReadRoute: ($, { search }) => {
			const rowPick = isPicked($.model.rowPick, search) ? $.model.rowPick : null
			return tabOf(search) === $.model.tab
				? $.evolve({ rowPick })
				: $.evolve({ rowPick, tab: tabOf(search), panels: {}, expandedPanel: null })
		},
		// The Pages card sorts by views only if its rows were in as the breakdowns landed.
		SettledBreakdowns: ($) =>
			$.model.panels["content"] !== undefined || !hasRows($.queries.pages)
				? $.model
				: $.evolve(withPanel($.model, "content", { sortKey: "views" })),
		TickedLivePoll: ($) => $.run(RefetchAnalytics.make({ slots: ["live"] })),
		TickedSearchImportPoll: ($) => $.run(RefetchAnalytics.make({ slots: ["searchStatus"] })),
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshAnalytics.make({}))
				.run(CompleteReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(
				navigate({
					...$.props.search,
					startTime: undefined,
					endTime: undefined,
					timePreset: DEFAULT_PRESET,
				}),
			),
		ClickedRetrySummary: ($) => $.run(RefetchAnalytics.make({ slots: ["summary"] })),
		ClickedRetryTrend: ($) =>
			$.run(RefetchAnalytics.make({ slots: failedOf($.queries, ["timeseries", "pageviews"]) })),
		ClickedRetryPages: ($) => $.run(RefetchAnalytics.make({ slots: ["pages"] })),
		ClickedRetryBreakdowns: ($) => $.run(RefetchAnalytics.make({ slots: ["breakdowns"] })),
		ClickedRetrySummaryAndBreakdowns: ($) =>
			$.run(RefetchAnalytics.make({ slots: ["summary", "breakdowns"] })),
		ClickedRetryAiReferrals: ($) =>
			$.run(
				RefetchAnalytics.make({ slots: failedOf($.queries, ["aiReferrals", "previousAiReferrals"]) }),
			),
		ClickedRetryAiCrawlers: ($) => $.run(RefetchAnalytics.make({ slots: ["aiCrawlers"] })),
		ClickedRetryTraceSamples: ($) => $.run(RefetchAnalytics.make({ slots: ["traceSamples"] })),
		ClickedRetryEvents: ($) => $.run(RefetchAnalytics.make({ slots: ["events"] })),
		ClickedRetrySearch: ($) => $.run(RefetchAnalytics.make({ slots: failedOf($.queries, SEARCH_SLOTS) })),
		PickedSearchSite: ($, { siteUrl }) => $.run(navigate({ ...$.props.search, site: siteUrl })),
		ClickedWidenSearchRange: ($) =>
			$.run(
				navigate({ ...$.props.search, startTime: undefined, endTime: undefined, timePreset: "1mo" }),
			),
		// The sort is part of the read's args: a new order asks again.
		ClickedSearchSort: ($, { table, key }) => {
			// Names and position start ascending: lower position is better.
			const next = nextSort<SearchSortKey>(searchSortOf($.model.searchSorts, table), key, {
				stringKeys: ["name", "position"],
			})
			const sort: SearchSort = { key: next.key ?? "clicks", dir: next.dir }
			return $.evolve({ searchSorts: { ...$.model.searchSorts, [table]: sort } })
		},
		PickedSearchMetric: ($, { metric }) => $.evolve({ searchMetric: metric }),
		ToggledFilter: ($, row) => {
			const { request, rowPick } = rowClick($, row)
			return $.evolve({ rowPick }).run(request)
		},
		ChangedFilter: ($, { key, value }) => $.run(navigate(withFilter($.props.search, key, value))),
		ToggledTraffic: ($, { which, isOn }) =>
			$.run(
				navigate(
					withFilter(
						$.props.search,
						"traffic",
						toggleTraffic(filtersOf($.props.search).traffic, which, isOn),
					),
				),
			),
		ClickedClearFilters: ($) => $.run(navigate(clearedFilters($.props.search))),
		// Another way to look at the same page: Back leaves it instead of stepping through the tiles.
		PickedMetric: ($, { metric }) =>
			$.run(Navigate.make({ url: searchHref({ ...$.props.search, metric }), isReplace: true })),
		PickedPanelTab: ($, { panel, index }) =>
			$.evolve(withPanel($.model, panel, { pickedTab: index, query: "" })),
		ChangedPanelQuery: ($, { panel, value }) => $.evolve(withPanel($.model, panel, { query: value })),
		ClickedPanelSort: ($, { panel, key, current }) => {
			const next = nextSort<"name" | "count" | "views">(current, key, { stringKeys: ["name"] })
			return $.evolve(withPanel($.model, panel, { sortKey: next.key, sortDir: next.dir }))
		},
		ClickedExpandPanel: ($, { panel }) => $.evolve({ expandedPanel: panel }),
		ClickedExpandedRow: ($, row) => {
			const { request, rowPick } = rowClick($, row)
			return $.evolve({ expandedPanel: null, rowPick }).run(request)
		},
		ClosedExpandDialog: ($) => $.evolve({ expandedPanel: null }),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
		FailedFavicon: ($, { host }) =>
			Arr.contains($.model.failedFavicons, host)
				? $.model
				: $.evolve({ failedFavicons: [...$.model.failedFavicons, host] }),
		PickedTimeRange: ($, { patch }) => $.run(navigate({ ...$.props.search, ...patch })),
		GotFilterSections: ($, { message }) => {
			const next = updateFilterSections($.model.filterSections, message)
			return $.evolve({ filterSections: next.model }).run(...next.commands)
		},
		ReadRememberedSections: ($, { remembered }) =>
			$.evolve({ filterSections: withRemembered($.model.filterSections, remembered) }),
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
	},
	subscriptions: ($) => {
		const site = searchSiteOf($.props.search, successOf($.queries.searchStatus))
		const isImporting =
			tabOf($.props.search) === "search" &&
			site !== undefined &&
			site.watermarkDate === null &&
			site.lastError === null
		return [
			Subscription.make("analytics-route", searchHref($.props.search), () =>
				Stream.make(AnalyticsMessage.ReadRoute({ search: $.props.search })),
			),
			// Restarts when the filters (the badge's read) change; paused while hidden or offline.
			Subscription.make("analytics-live-poll", encodeJson(filtersOf($.props.search)), () =>
				pollTicks(Duration.seconds(POLL_SECONDS)).pipe(
					Stream.map(() => AnalyticsMessage.TickedLivePoll()),
				),
			),
			Subscription.make("analytics-search-import-poll", isImporting, (importing) =>
				importing
					? pollTicks(Duration.seconds(SEARCH_IMPORT_POLL_SECONDS)).pipe(
							Stream.map(() => AnalyticsMessage.TickedSearchImportPoll()),
						)
					: Stream.empty,
			),
			reportRails(FILTER_RAIL),
		]
	},
	view: (h, model) =>
		PageView(
			h,
			viewModelOf(h.props, model, h.queries),
			h.props.context.timeZone,
			h.props.media.isBelowSm,
			railSheetsOf(h.props, AnalyticsMessage.ClosedRailSheet()),
		),
})

export const AnalyticsPage = AnalyticsPageNoDeps.pipe(
	Component.provide([
		...ANALYTICS_READ_LAYERS,
		ReadSignalPresence.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshAnalytics.layer,
		RefetchAnalytics.layer,
		...appRequestsLayer,
	]),
)
