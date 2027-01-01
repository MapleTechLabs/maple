/** `/users`: the end users the SDKs identified. One instance per org; search changes arrive as props. */
import { Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { AREA_CHART_TOKENS } from "@maple/views/charts/area-chart"

import * as Chart from "@maple/views/charts/chart"
import { type LoadFailure } from "@maple/views/data/load-failure"
import { type PresenceState, presenceOf, type SignalPresences } from "@maple/views/data/signal-presence"
import { ErrorState } from "@maple/views/kit/ErrorState"
import {
	FilterSectionsModel,
	initFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Number as Num, Array as Arr, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { docsUrl } from "../../kit/docs"
import { UsersSearch } from "../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { reportRails } from "../../chrome"
import { FILTER_RAIL } from "../../outbox"
import { nativePageProps } from "../../context"
import { DashboardPage, railSheetsOf } from "../../kit/DashboardPage"
import { LinkTabStrip } from "../../kit/LinkTabStrip"
import { SignalEmptyState } from "../../kit/SignalEmptyState"
import { TimeControls } from "../../kit/TimeControls"
import { rejectedRangeTitle, TimeRangePicker, TimeRangePickerEvents } from "../../kit/TimeRangePicker"
import { DAY_RANGE_PRESET_VALUES } from "../../kit/time-controls"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import {
	GetUsersActivity,
	GetUsersFacets,
	GetUsersLifecycle,
	GetUsersRetention,
	GetUsersScopes,
	ListUserGroups,
	ListUsers,
	LoadHighlighter,
	ReadSignalPresence,
	type ResolvedWindow,
	type RetentionInterval,
	type UsersActivityData,
	ResolveUsersWindow,
	type UsersFacetsData,
} from "../../queries/users"
import {
	CompleteUsersReloadSpin,
	DebounceUsersQuery,
	OverviewMetric,
	ReadUsersFilterSections,
	RefreshUsers,
	UsersListMessage,
} from "./list-messages"
import { countedThrough, DEFAULT_INTERVAL, hasNoActivity } from "./analytics"
import { OverviewIntervalSelect, type Read, UsersAnalyticsRail, UsersOverviewBody } from "./AnalyticsView"
import {
	clearedFilters,
	defaultPresetOf,
	directoryReads,
	groupUsersHref,
	intervalOf,
	isGrouped,
	isOverview,
	isScoped,
	overviewReads,
	pageSearch,
	peopleFacetsInputs,
	peopleFoundHref,
	pickedGroup,
	pinScope,
	type Search,
	serviceScope,
	searchHref,
	textValue,
	toggled,
	type UsersView,
	USERS_VIEWS,
	userHref,
	viewHref,
	viewOf,
	WIDE_PRESET,
} from "./list-search"
import {
	type UsersFacets,
	UsersFilterRail,
	type UsersFilters,
	UsersGroupsBody,
	UsersListBody,
	type UsersRailFacets,
	type UsersSummary,
	type UsersSummaryState,
	UsersToolbar,
} from "./ListView"
import { NoActivityState, NoUsersState, UsersLoading } from "./States"
import { USERS_PRESETS } from "./window"
import { matchRead } from "../../queries/result"

export const UsersListProps = nativePageProps({ search: UsersSearch })
type UsersListProps = typeof UsersListProps.Type

/** The warehouse keeps a year of days per user, so that is the widest cohort window. */
const OVERVIEW_MAX_RANGE_SECONDS = Num.multiply(Num.multiply(366, 24), 3600)

const DESCRIPTION =
	"People your SDKs identified with identify() or a user.id attribute: their sessions, errors, requests and events."

const UsersListModel = Schema.Struct({
	/** The toolbar search: what is typed, and the debounce run that may still commit it. */
	query: Schema.String,
	queryGeneration: Schema.Number,
	filterSections: FilterSectionsModel,
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	/** The overview's picked stat, and the chart that draws it. */
	chart: Chart.Model,
})
type Model = typeof UsersListModel.Type

/** The directory's reads once the window resolved; none before, none on the overview. */
const readsOf = (props: UsersListProps, window: AsyncResult.AsyncResult<ResolvedWindow>) =>
	AsyncResult.isSuccess(window) && !isOverview(props.search)
		? directoryReads(
				pageSearch(props.search),
				window.value.window,
				props.context.orgId,
				props.context.pinnedNamespace,
			)
		: undefined

/** The overview's reads once the window resolved; none before, none on the lists. */
const overviewReadsOf = (props: UsersListProps, window: AsyncResult.AsyncResult<ResolvedWindow>) =>
	AsyncResult.isSuccess(window)
		? overviewReads(
				pageSearch(props.search),
				window.value.window,
				props.context.orgId,
				props.context.pinnedNamespace,
			)
		: undefined

/** The People tab's facets, read when an unscoped overview comes back empty; else none. */
const emptyCheckOf = (
	props: UsersListProps,
	window: AsyncResult.AsyncResult<ResolvedWindow>,
	activity: AsyncResult.AsyncResult<UsersActivityData, LoadFailure>,
) =>
	isOverview(props.search) &&
	!isScoped(props.search) &&
	AsyncResult.isSuccess(window) &&
	AsyncResult.isSuccess(activity) &&
	hasNoActivity(activity.value)
		? {
				orgId: props.context.orgId,
				...peopleFacetsInputs(
					window.value.nowMs,
					props.context.timeZone,
					props.context.pinnedNamespace,
				),
			}
		: undefined

const UsersListDef = Html.component({
	name: "UsersListPage",
	props: UsersListProps,
	model: UsersListModel,
	message: UsersListMessage,
	queries: {
		window: {
			query: ResolveUsersWindow,
			args: ({ props, model }) => {
				const search = pageSearch(props.search)
				return {
					startTime: search.startTime,
					endTime: search.endTime,
					preset: search.timePreset ?? defaultPresetOf(search),
					timeZone: props.context.timeZone,
					refreshVersion: model.refreshVersion,
				}
			},
		},
		list: { query: ListUsers, args: ({ props, queries }) => readsOf(props, queries.window)?.list },
		groups: {
			query: ListUserGroups,
			args: ({ props, queries }) => readsOf(props, queries.window)?.groups,
		},
		presence: { query: ReadSignalPresence, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// The empty directory's code sample is coloured once the highlighter loads.
		highlighter: { query: LoadHighlighter, args: () => ({}) },
		activity: {
			query: GetUsersActivity,
			args: ({ props, queries }) => overviewReadsOf(props, queries.window)?.activity,
		},
		facets: {
			query: GetUsersFacets,
			args: ({ props, queries }) =>
				readsOf(props, queries.window)?.facets ??
				emptyCheckOf(props, queries.window, queries.activity),
		},
		retention: {
			query: GetUsersRetention,
			args: ({ props, queries }) => overviewReadsOf(props, queries.window)?.retention,
		},
		scopes: {
			query: GetUsersScopes,
			args: ({ props, queries }) => overviewReadsOf(props, queries.window)?.scopes,
		},
		lifecycle: {
			query: GetUsersLifecycle,
			args: ({ props, queries }) => overviewReadsOf(props, queries.window)?.lifecycle,
		},
		// The charts' host and colours load only where there are charts.
		chartRuntime: {
			query: LoadChartRuntime,
			args: ({ props }) => (isOverview(props.search) ? {} : undefined),
		},
		themeColors: {
			query: ReadThemeColors,
			args: ({ props }) => (isOverview(props.search) ? { tokens: AREA_CHART_TOKENS } : undefined),
		},
	},
})

type Queries = Parameters<Parameters<typeof UsersListDef.view>[0]>[0]["queries"]

const filtersOf = (search: Search, query: string): UsersFilters => ({
	search: query,
	hasErrors: search.hasErrors === true,
	hasReplay: search.hasReplay === true,
	namespaces: search.namespaces ?? [],
	groups: search.groups ?? [],
})

const railFacets = (facets: UsersFacetsData): UsersFacets => ({
	namespaces: facets.namespaces,
	groups: facets.groups,
	withErrors: facets.withErrors,
	withReplay: facets.withReplay,
})

const summaryOf = (facets: UsersFacetsData): UsersSummary => ({
	identified: facets.identified,
	activeToday: facets.activeToday,
	withErrors: facets.withErrors,
	anonymousVisitors: facets.anonymousVisitors,
})

/** The rail waits for the facets read too, and says when it failed instead of reading zero. */
const railFacetsStateOf = (facets: Queries["facets"]): UsersRailFacets =>
	matchRead<UsersFacetsData, UsersRailFacets>(facets, {
		onEmpty: () => "loading",
		onFailure: (failure) => ({ failure }),
		onData: railFacets,
	})

/** The strip waits for the facets read and says so when it failed, rather than drawing zeros. */
const orgSummaryStateOf = (facets: Queries["facets"]): UsersSummaryState =>
	matchRead<UsersFacetsData, UsersSummaryState>(facets, {
		onEmpty: () => "loading",
		onFailure: () => "failed",
		onData: summaryOf,
	})

/**
 * A list narrowed to one group shows that group's numbers: a skeleton while they load, the failed
 * strip if their read fails, the org's only when the window holds no such group.
 */
const summaryStateOf = (search: Search, queries: Queries): UsersSummaryState => {
	const groupId = pickedGroup(search)
	if (groupId === null || isGrouped(search)) return orgSummaryStateOf(queries.facets)
	return matchRead(queries.groups, {
		onEmpty: (): UsersSummaryState => "loading",
		onFailure: (): UsersSummaryState => "failed",
		onData: (page) =>
			Option.match(
				Arr.findFirst(page.groups, (row) => row.groupId === groupId),
				{
					onNone: () => orgSummaryStateOf(queries.facets),
					onSome: (group): UsersSummaryState => ({
						kind: "group",
						label: group.groupName ?? groupId,
						users: group.users,
						activeToday: group.activeToday,
						withErrors: group.withErrors,
						sessions: group.sessions,
					}),
				},
			),
	})
}

/** Whether the URL narrows the directory beyond the window and the org pin. */
const isFiltered = (search: Search, query: string): boolean => {
	const filters = filtersOf(search, query)
	return (
		(search.q ?? "") !== "" ||
		filters.hasErrors ||
		filters.hasReplay ||
		filters.namespaces.length > 0 ||
		filters.groups.length > 0
	)
}

type PresenceSignal = "traces" | "sessions" | "product_events"

/** Presence as the empty state reads it: loading until the read settles, unknown if it failed. */
const presenceState = (presence: Queries["presence"], signal: PresenceSignal): PresenceState =>
	presenceOf(
		matchRead<SignalPresences, AsyncData.AsyncData<SignalPresences, LoadFailure>>(presence, {
			onEmpty: () => AsyncData.Loading(),
			onFailure: (error) => AsyncData.Failure({ error }),
			onData: (data) => AsyncData.Success({ data }),
		}),
		signal,
	)

/** No telemetry at all yet: the connect on-ramp, not the identify() one. */
const hasNoTelemetry = (presence: Queries["presence"]): boolean =>
	presenceState(presence, "traces").status === "absent" &&
	presenceState(presence, "sessions").status === "absent" &&
	presenceState(presence, "product_events").status === "absent"

/** Already on the month the empty state offers, or a custom range the user picked by hand. */
const isWidestWindow = (search: Search): boolean =>
	search.startTime !== undefined || search.timePreset === WIDE_PRESET

const searchOptions = (search: Search, model: Model) => ({
	filters: filtersOf(search, model.query),
	onSearch: (value: string) => UsersListMessage.ChangedQuery({ value }),
	onClearSearch: UsersListMessage.ClickedClearQuery(),
})

type H = Html.H<UsersListMessage>

/** What the bodies read: the search, the Model, the queries, the clock and the zone. */
type BodyState = Readonly<{
	search: Search
	model: Model
	queries: Queries
	nowMs: number
	timeZone: string
	pinnedNamespace: string | null
}>

/** What narrows the view on screen, and the message that clears it. */
type Narrowing = Readonly<{ isFiltered: boolean; onClearFilters: UsersListMessage }>

const directoryNarrowing = (state: BodyState): Narrowing => ({
	isFiltered: isFiltered(state.search, state.model.query),
	onClearFilters: UsersListMessage.ClickedClearSearchAndFilters(),
})

const SignalEmpty = (h: H, state: BodyState, narrowing: Narrowing = directoryNarrowing(state)) => {
	const signal = hasNoTelemetry(state.queries.presence) ? "traces" : "sessions"
	return SignalEmptyState(h, {
		signal,
		presence: presenceState(state.queries.presence, signal),
		nowMs: state.nowMs,
		timeZone: state.timeZone,
		noun: "users",
		isFiltered: narrowing.isFiltered,
		onClearFilters: narrowing.onClearFilters,
	})
}

/** Nobody identified yet: connect telemetry first, else the identify() on-ramp. */
const OnRamp = (h: H, state: BodyState) =>
	hasNoTelemetry(state.queries.presence)
		? SignalEmpty(h, state, { isFiltered: false, onClearFilters: UsersListMessage.ClickedClearFilters() })
		: NoUsersState(h, {
				docsHref: docsUrl("identifyingUsers"),
				// The overview opens on a quarter, which the month this offers would only narrow.
				onWidenRange:
					isOverview(state.search) || isWidestWindow(state.search)
						? undefined
						: UsersListMessage.ClickedWidenRange(),
			})

/** A filtered empty list keeps the search box above it, so a search with no matches can be edited. */
const EmptyBody = (h: H, state: BodyState) =>
	isFiltered(state.search, state.model.query)
		? VStack(h, { className: "min-w-0" }).children(
				UsersToolbar(h, searchOptions(state.search, state.model)),
				SignalEmpty(h, state),
			)
		: OnRamp(h, state)

const GroupsBody = (h: H, state: BodyState) =>
	matchRead(state.queries.groups, {
		onEmpty: () => UsersLoading(h),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load groups",
				onRetry: UsersListMessage.ClickedRetry(),
			}),
		onData: (page) =>
			page.groups.length === 0
				? EmptyBody(h, state)
				: UsersGroupsBody(h, page.groups, summaryStateOf(state.search, state.queries), {
						nowMs: state.nowMs,
						timeZone: state.timeZone,
						...searchOptions(state.search, state.model),
						scope: pinScope(state.pinnedNamespace),
						groupHref: groupUsersHref(state.search),
						truncated: page.truncated,
					}),
	})

const ListBody = (h: H, state: BodyState) =>
	matchRead(state.queries.list, {
		onEmpty: () => UsersLoading(h),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load users",
				onRetry: UsersListMessage.ClickedRetry(),
			}),
		onData: (page) =>
			page.users.length === 0
				? EmptyBody(h, state)
				: UsersListBody(h, page.users, summaryStateOf(state.search, state.queries), {
						nowMs: state.nowMs,
						timeZone: state.timeZone,
						...searchOptions(state.search, state.model),
						scope: pinScope(state.pinnedNamespace),
						userHref: userHref(state.search),
					}),
	})

/** A read as the overview takes it. */
const readOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): Read<A> =>
	matchRead<A, Read<A>>(result, {
		onEmpty: () => "loading",
		onFailure: (failure) => ({ failure }),
		onData: (value) => value,
	})

/** A read of the interval on screen: the last one's numbers never show under the new one's labels. */
const readAt = <A extends Readonly<{ interval: RetentionInterval }>>(
	result: AsyncResult.AsyncResult<A, LoadFailure>,
	interval: RetentionInterval,
): Read<A> =>
	matchRead<A, Read<A>>(result, {
		onEmpty: () => "loading",
		onFailure: (failure) => ({ failure }),
		onData: (value) => (value.interval === interval ? value : "loading"),
	})

/** Nothing to chart: the on-ramp, unless the People tab does list somebody (session replays alone). */
const EmptyOverview = (h: H, state: BodyState) =>
	matchRead(state.queries.facets, {
		onEmpty: () => UsersLoading(h),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load users",
				onRetry: UsersListMessage.ClickedRetry(),
			}),
		onData: (facets) =>
			facets.identified > 0
				? NoActivityState(h, {
						peopleHref: peopleFoundHref(state.search),
					})
				: OnRamp(h, state),
	})

const OverviewBody = (h: H, state: BodyState) => {
	const activity = readOf(state.queries.activity)
	const interval = intervalOf(state.search)
	// Nobody identified yet: the same on-ramp the empty directory shows, not a page of zeros.
	if (typeof activity === "object" && "days" in activity && hasNoActivity(activity))
		// A scope nobody was active in says so and offers to clear it; no scope is the on-ramp. The
		// directory's own filters may still sit in the URL, and narrow nothing here.
		return isScoped(state.search)
			? SignalEmpty(h, state, {
					isFiltered: true,
					onClearFilters: UsersListMessage.ClickedClearFilters(),
				})
			: EmptyOverview(h, state)
	const theme =
		AsyncResult.isSuccess(state.queries.chartRuntime) && AsyncResult.isSuccess(state.queries.themeColors)
			? state.queries.themeColors.value
			: null
	return UsersOverviewBody(h, {
		activity,
		retention: readAt(state.queries.retention, interval),
		lifecycle: readAt(state.queries.lifecycle, interval),
		interval,
		metric: state.search.metric ?? DEFAULT_METRIC,
		onMetric: (metric) => UsersListMessage.PickedMetric({ metric }),
		env: theme === null ? null : { theme },
		throughMs: AsyncResult.isSuccess(state.queries.window)
			? countedThrough(state.nowMs, toEpochMs(state.queries.window.value.window.endTime))
			: state.nowMs,
		chart: state.model.chart,
		onChart: (message) => UsersListMessage.GotChartMessage({ message }),
		onRetry: UsersListMessage.ClickedRetry(),
	})
}

const VIEW_LABEL = {
	overview: "Overview",
	people: "People",
	groups: "Groups",
} as const satisfies Record<UsersView, string>

const ViewTabs = (h: H, search: Search) => {
	const active = viewOf(search)
	return LinkTabStrip(
		h,
		"Users views",
		Arr.map(USERS_VIEWS, (view) => ({
			key: view,
			href: viewHref(view, search),
			label: VIEW_LABEL[view],
			isCurrent: view === active,
			isRouteActive: view === active,
		})),
	)
}

/**
 * Navigates to `search` with the typed query committed, so a pending debounce never loses it.
 * Typing in the search replaces history: Back leaves the list, it does not untype.
 */
const DEFAULT_METRIC: OverviewMetric = "active"

const navigateTo = (search: Search, query: string, isReplace = false) =>
	Navigate.make({ url: searchHref({ ...search, q: textValue(query) }), isReplace })

/** A chart with nothing read, pinned or hidden; the measured box stays, as its mount is not re-run. */
const resetChart = (chart: Chart.Model): Chart.Model => ({
	...Chart.init(),
	containerWidth: chart.containerWidth,
	containerHeight: chart.containerHeight,
})

/** A new debounce run for the typed query: an earlier one that lands later commits nothing. */
const typed = ($: { readonly model: Model }, query: string) => {
	const queryGeneration = Num.increment($.model.queryGeneration)
	return {
		fields: { query, queryGeneration },
		debounce: DebounceUsersQuery.make({ generation: queryGeneration }),
	}
}

export const UsersListPageNoDeps = UsersListDef.make({
	init: ($) =>
		$.set({
			query: $.props.search.q ?? "",
			queryGeneration: 0,
			filterSections: initFilterSections(),
			refreshVersion: 0,
			isReloading: false,
			chart: Chart.init(),
		}).run(ReadUsersFilterSections()),
	update: {
		ChangedQuery: ($, { value }) => {
			const next = typed($, value)
			return $.evolve(next.fields).run(next.debounce)
		},
		ClickedClearQuery: ($) => {
			const next = typed($, "")
			return $.evolve(next.fields).run(next.debounce)
		},
		ReadUrlQuery: ($, { q }) =>
			textValue($.model.query) === textValue(q) ? $.model : $.evolve({ query: q }),
		CompletedQueryDebounce: ($, { generation }) => {
			if (generation !== $.model.queryGeneration) return $.model
			const search = pageSearch($.props.search)
			const q = textValue($.model.query)
			return q === search.q ? $.model : $.run(navigateTo(search, $.model.query, true))
		},
		ToggledErrors: ($) => {
			const search = pageSearch($.props.search)
			return $.run(
				navigateTo(
					{ ...search, hasErrors: search.hasErrors === true ? undefined : true },
					$.model.query,
				),
			)
		},
		ToggledReplay: ($) => {
			const search = pageSearch($.props.search)
			return $.run(
				navigateTo(
					{ ...search, hasReplay: search.hasReplay === true ? undefined : true },
					$.model.query,
				),
			)
		},
		ToggledNamespace: ($, { name }) => {
			const search = pageSearch($.props.search)
			return $.run(
				navigateTo({ ...search, namespaces: toggled(search.namespaces, name) }, $.model.query),
			)
		},
		ToggledService: ($, { name }) => {
			const search = pageSearch($.props.search)
			return $.run(navigateTo({ ...search, services: toggled(search.services, name) }, $.model.query))
		},
		ToggledGroup: ($, { name }) => {
			const search = pageSearch($.props.search)
			return $.run(navigateTo({ ...search, groups: toggled(search.groups, name) }, $.model.query))
		},
		ClickedClearFilters: ($) =>
			$.run(navigateTo(clearedFilters(pageSearch($.props.search)), $.model.query)),
		ClickedClearSearchAndFilters: ($) =>
			$.evolve({ query: "", queryGeneration: Num.increment($.model.queryGeneration) }).run(
				navigateTo(clearedFilters(pageSearch($.props.search)), ""),
			),
		ClickedClearNamespacePin: ($) => $.run(PinNamespace.make({ maybeNamespace: Option.none() })),
		ClickedResetTimeRange: ($) =>
			$.run(
				navigateTo(
					{
						...pageSearch($.props.search),
						startTime: undefined,
						endTime: undefined,
						timePreset: defaultPresetOf($.props.search),
					},
					$.model.query,
				),
			),
		ClickedWidenRange: ($) =>
			$.run(
				navigateTo(
					{
						...pageSearch($.props.search),
						startTime: undefined,
						endTime: undefined,
						timePreset: WIDE_PRESET,
					},
					$.model.query,
				),
			),
		// The window re-reads up to now; a window that cannot move (a custom range) refetches its reads.
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshUsers.make({}))
				.run(CompleteUsersReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedRetry: ($) => $.run(RefreshUsers.make({})),
		PickedTimeRange: ($, { patch }) =>
			$.run(navigateTo({ ...pageSearch($.props.search), ...patch }, $.model.query)),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
		GotFilterSections: ($, { message }) => {
			const next = updateFilterSections($.model.filterSections, message)
			return $.evolve({ filterSections: next.model }).run(...next.commands)
		},
		ReadRememberedSections: ($, { remembered }) =>
			$.evolve({ filterSections: withRemembered($.model.filterSections, remembered) }),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
		// Another stat draws another chart, so what was hovered or pinned goes with the old one.
		PickedMetric: ($, { metric }) =>
			metric === ($.props.search.metric ?? DEFAULT_METRIC)
				? $.model
				: $.evolve({ chart: resetChart($.model.chart) }).run(
						navigateTo(
							{
								...pageSearch($.props.search),
								metric: metric === DEFAULT_METRIC ? undefined : metric,
							},
							$.model.query,
							true,
						),
					),
		PickedInterval: ($, { interval }) =>
			$.evolve({ chart: resetChart($.model.chart) }).run(
				navigateTo(
					{
						...pageSearch($.props.search),
						interval: interval === DEFAULT_INTERVAL ? undefined : interval,
					},
					$.model.query,
				),
			),
	},
	subscriptions: ($) => [
		Subscription.make("users-url-query", $.props.search.q ?? "", (q) =>
			Stream.make(UsersListMessage.ReadUrlQuery({ q })),
		),
		reportRails(FILTER_RAIL),
	],
	view: (h, model) => {
		const props = h.props
		const search = pageSearch(props.search)
		const queries = h.queries
		const overview = isOverview(search)
		const defaultPreset = defaultPresetOf(search)
		const window = AsyncResult.isSuccess(queries.window) ? queries.window.value.window : null
		const state: BodyState = {
			search,
			model,
			queries,
			nowMs: AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0,
			timeZone: props.context.timeZone,
			pinnedNamespace: props.context.pinnedNamespace,
		}
		return DashboardPage(
			h,
			{
				title: "Users",
				description: DESCRIPTION,
				tabs: ViewTabs(h, search),
				filters: overview
					? UsersAnalyticsRail(h, {
							scopes: readOf(queries.scopes),
							namespaces: search.namespaces ?? [],
							services: serviceScope(search),
							pinnedNamespace: props.context.pinnedNamespace,
							sections: model.filterSections,
							toSectionsMessage: (message) => UsersListMessage.GotFilterSections({ message }),
							onToggleNamespace: (name) => UsersListMessage.ToggledNamespace({ name }),
							onToggleService: (name) => UsersListMessage.ToggledService({ name }),
							onClearNamespacePin: UsersListMessage.ClickedClearNamespacePin(),
							onClearAll: UsersListMessage.ClickedClearFilters(),
							onRetry: UsersListMessage.ClickedRetry(),
						})
					: UsersFilterRail(h, {
							filters: filtersOf(search, model.query),
							facets: railFacetsStateOf(queries.facets),
							onRetry: UsersListMessage.ClickedRetry(),
							pinnedNamespace: props.context.pinnedNamespace,
							sections: model.filterSections,
							toSectionsMessage: (message) => UsersListMessage.GotFilterSections({ message }),
							onToggleErrors: UsersListMessage.ToggledErrors(),
							onToggleReplay: UsersListMessage.ToggledReplay(),
							onToggleNamespace: (name) => UsersListMessage.ToggledNamespace({ name }),
							onToggleGroup: (name) => UsersListMessage.ToggledGroup({ name }),
							onClearNamespacePin: UsersListMessage.ClickedClearNamespacePin(),
							onClearAll: UsersListMessage.ClickedClearFilters(),
						}),
				actions: HStack(h, { gap: "2", wrap: true }).children(
					overview &&
						OverviewIntervalSelect(h, intervalOf(search), (interval) =>
							UsersListMessage.PickedInterval({ interval }),
						),
					TimeControls(h, {
						search,
						defaultPreset,
						window,
						timeZone: props.context.timeZone,
						onReset: UsersListMessage.ClickedResetTimeRange(),
						onReload: UsersListMessage.ClickedReload(),
						isReloading: model.isReloading,
						trigger: (label) =>
							TimeRangePicker(h, {
								props: {
									id: "users-time-range",
									label,
									selectedPreset:
										search.timePreset ??
										(search.startTime === undefined ? defaultPreset : undefined),
									presets: overview ? DAY_RANGE_PRESET_VALUES : USERS_PRESETS,
									startTime: search.startTime,
									endTime: search.endTime,
									maxRangeSeconds: overview ? OVERVIEW_MAX_RANGE_SECONDS : undefined,
								},
								onEmit: (event) =>
									TimeRangePickerEvents.match(event, {
										PickedRange: ({ patch }) =>
											UsersListMessage.PickedTimeRange({ patch }),
										RejectedRange: ({ maxRangeSeconds }) =>
											UsersListMessage.RejectedTimeRange({ maxRangeSeconds }),
									}),
							}),
					}),
				),
				scrollClassName: "p-0",
				rails: railSheetsOf(props, UsersListMessage.ClosedRailSheet()),
			},
			[
				overview
					? OverviewBody(h, state)
					: isGrouped(search)
						? GroupsBody(h, state)
						: ListBody(h, state),
			],
		)
	},
})

export const UsersListPage = UsersListPageNoDeps.pipe(
	Component.provide([
		ResolveUsersWindow.layer,
		ListUsers.layer,
		ListUserGroups.layer,
		GetUsersFacets.layer,
		ReadSignalPresence.layer,
		LoadHighlighter.layer,
		GetUsersActivity.layer,
		GetUsersRetention.layer,
		GetUsersLifecycle.layer,
		GetUsersScopes.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshUsers.layer,
		...appRequestsLayer,
	]),
)
