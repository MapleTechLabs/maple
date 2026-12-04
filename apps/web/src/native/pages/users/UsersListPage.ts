// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/users`: the end users the SDKs identified. One instance per org; search changes arrive as props. */
import { Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { AREA_CHART_TOKENS } from "@maple/views/charts/area-chart"

import * as Chart from "@maple/views/charts/chart"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { type PresenceState, presenceOf, type SignalPresences } from "@maple/views/data/signal-presence"
import { ErrorState } from "@maple/views/kit/ErrorState"
import {
	FilterSectionsModel,
	initFilterSections,
	updateFilterSections,
	withRemembered,
} from "@maple/views/kit/filters/FilterSections"
import { VStack } from "@maple/views/kit/Stack"
import { Array as Arr, Option, Record as Rec, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as AsyncData from "@maple/views/data/async-data"
import { docsUrl } from "../../model/kit/docs"
import { UsersSearch } from "../../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { reportRails } from "../../chrome"
import { FILTER_RAIL } from "../../outbox"
import { nativePageProps } from "../../context"
import { DashboardPage, railSheetsOf } from "../../kit/DashboardPage"
import { LinkTabStrip } from "../../kit/LinkTabStrip"
import { SignalEmptyState } from "../../kit/SignalEmptyState"
import { TimeControls } from "../../kit/TimeControls"
import { rejectedRangeTitle, TimeRangePicker, TimeRangePickerEvents } from "../../kit/TimeRangePicker"
import { DAY_RANGE_PRESET_VALUES } from "../../model/kit/time-controls"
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
	ResolveUsersWindow,
	type UsersFacetsData,
} from "../../queries/users"
import {
	CompleteUsersReloadSpin,
	DebounceUsersQuery,
	ReadUsersFilterSections,
	RefreshUsers,
	UsersListMessage,
} from "./list-messages"
import { ACTIVE_SERIES, countedThrough, hasNoActivity } from "./analytics"
import { type Read, UsersAnalyticsBody, UsersAnalyticsRail } from "./AnalyticsView"
import {
	analyticsReads,
	clearedFilters,
	defaultPresetOf,
	directoryReads,
	groupUsersHref,
	isAnalytics,
	isScoped,
	isGrouped,
	pickedGroup,
	lifecycleIntervalOf,
	pinScope,
	retentionIntervalOf,
	type Search,
	serviceScope,
	searchHref,
	textValue,
	toggled,
	userHref,
	viewHref,
	WIDE_PRESET,
} from "./list-search"
import {
	type UsersFacets,
	UsersFilterRail,
	type UsersFilters,
	type UsersGroupBy,
	UsersGroupsBody,
	UsersListBody,
	type UsersRailFacets,
	type UsersSummary,
	type UsersSummaryState,
	UsersToolbar,
} from "./ListView"
import { NoUsersState, UsersLoading } from "./States"
import { USERS_PRESETS, usersSearch } from "./window"

export const UsersListProps = nativePageProps({ search: UsersSearch })
type UsersListProps = typeof UsersListProps.Type

/** The warehouse keeps a year of days per user, so that is the widest cohort window. */
const ANALYTICS_MAX_RANGE_SECONDS = 366 * 24 * 3600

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
	/** The analytics view's plots. */
	activeChart: Chart.Model,
	lifecycleChart: Chart.Model,
})
type Model = typeof UsersListModel.Type

/** The colours the active users chart's series resolve to, plus the chart's own. */
const THEME_TOKENS: ReadonlyArray<string> = [
	...new Set([...AREA_CHART_TOKENS, ...resolveSeriesColors(Rec.values(ACTIVE_SERIES)).values()]),
]

/** The directory's reads once the window resolved; none before, none on the analytics view. */
const readsOf = (props: UsersListProps, window: AsyncResult.AsyncResult<ResolvedWindow>) =>
	AsyncResult.isSuccess(window) && !isAnalytics(props.search)
		? directoryReads(
				usersSearch(props.search),
				window.value.window,
				props.context.orgId,
				props.context.pinnedNamespace,
			)
		: undefined

/** The analytics view's reads once the window resolved; none before, none on the directory. */
const analyticsReadsOf = (props: UsersListProps, window: AsyncResult.AsyncResult<ResolvedWindow>) =>
	AsyncResult.isSuccess(window)
		? analyticsReads(
				usersSearch(props.search),
				window.value.window,
				props.context.orgId,
				props.context.pinnedNamespace,
			)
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
				const search = usersSearch(props.search)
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
		facets: {
			query: GetUsersFacets,
			args: ({ props, queries }) => readsOf(props, queries.window)?.facets,
		},
		presence: { query: ReadSignalPresence, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// The empty directory's code sample is coloured once the highlighter loads.
		highlighter: { query: LoadHighlighter, args: () => ({}) },
		activity: {
			query: GetUsersActivity,
			args: ({ props, queries }) => analyticsReadsOf(props, queries.window)?.activity,
		},
		retention: {
			query: GetUsersRetention,
			args: ({ props, queries }) => analyticsReadsOf(props, queries.window)?.retention,
		},
		scopes: {
			query: GetUsersScopes,
			args: ({ props, queries }) => analyticsReadsOf(props, queries.window)?.scopes,
		},
		lifecycle: {
			query: GetUsersLifecycle,
			args: ({ props, queries }) => analyticsReadsOf(props, queries.window)?.lifecycle,
		},
		// The charts' host and colours load only where there are charts.
		chartRuntime: {
			query: LoadChartRuntime,
			args: ({ props }) => (isAnalytics(props.search) ? {} : undefined),
		},
		themeColors: {
			query: ReadThemeColors,
			args: ({ props }) => (isAnalytics(props.search) ? { tokens: THEME_TOKENS } : undefined),
		},
	},
})

type Queries = Parameters<Parameters<typeof UsersListDef.view>[0]>[0]["queries"]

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

const groupByOf = (search: Search): UsersGroupBy => (isGrouped(search) ? "group" : "none")

const searchOptions = (search: Search, model: Model) => ({
	filters: filtersOf(search, model.query),
	onSearch: (value: string) => UsersListMessage.ChangedQuery({ value }),
	onClearSearch: UsersListMessage.ClickedClearQuery(),
	groupBy: groupByOf(search),
	onGroupBy: (groupBy: UsersGroupBy) =>
		UsersListMessage.ClickedGroupBy({ groupBy: groupBy === "none" ? null : groupBy }),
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
				// The analytics view opens on a quarter, which the month this offers would only narrow.
				onWidenRange:
					isAnalytics(state.search) || isWidestWindow(state.search)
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

/** A read as the analytics view takes it. */
const readOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): Read<A> =>
	matchRead<A, Read<A>>(result, {
		onEmpty: () => "loading",
		onFailure: (failure) => ({ failure }),
		onData: (value) => value,
	})

const AnalyticsBody = (h: H, state: BodyState) => {
	const activity = readOf(state.queries.activity)
	// Nobody identified yet: the same on-ramp the empty directory shows, not a page of zeros.
	if (typeof activity === "object" && "days" in activity && hasNoActivity(activity))
		// A scope nobody was active in says so and offers to clear it; no scope is the on-ramp. The
		// directory's own filters may still sit in the URL, and narrow nothing here.
		return isScoped(state.search)
			? SignalEmpty(h, state, {
					isFiltered: true,
					onClearFilters: UsersListMessage.ClickedClearFilters(),
				})
			: OnRamp(h, state)
	const theme =
		AsyncResult.isSuccess(state.queries.chartRuntime) && AsyncResult.isSuccess(state.queries.themeColors)
			? state.queries.themeColors.value
			: null
	return UsersAnalyticsBody(h, {
		activity,
		retention: readOf(state.queries.retention),
		lifecycle: readOf(state.queries.lifecycle),
		lifecycleInterval: lifecycleIntervalOf(state.search),
		onLifecycleInterval: (interval) => UsersListMessage.PickedLifecycleInterval({ interval }),
		interval: retentionIntervalOf(state.search),
		env: theme === null ? null : { theme },
		nowMs: state.nowMs,
		throughMs: AsyncResult.isSuccess(state.queries.window)
			? countedThrough(state.nowMs, toEpochMs(state.queries.window.value.window.endTime))
			: state.nowMs,
		charts: { active: state.model.activeChart, lifecycle: state.model.lifecycleChart },
		onChart: (chart, message) => UsersListMessage.GotChartMessage({ chart, message }),
		onInterval: (interval) => UsersListMessage.PickedRetentionInterval({ interval }),
		onRetry: UsersListMessage.ClickedRetry(),
	})
}

const VIEW_TABS = [
	{ key: "directory", label: "Directory" },
	{ key: "analytics", label: "Analytics" },
] as const

const ViewTabs = (h: H, search: Search) => {
	const active = isAnalytics(search) ? "analytics" : "directory"
	return LinkTabStrip(
		h,
		"Users views",
		Arr.map(VIEW_TABS, (tab) => ({
			key: tab.key,
			href: viewHref(tab.key, search),
			label: tab.label,
			isCurrent: tab.key === active,
			isRouteActive: tab.key === active,
		})),
	)
}

/** Navigates to `search` with the typed query committed, so a pending debounce never loses it. */
const navigateTo = (search: Search, query: string) =>
	Navigate.make({ url: searchHref({ ...search, q: textValue(query) }), isReplace: false })

/** A new debounce run for the typed query: an earlier one that lands later commits nothing. */
const typed = ($: { readonly model: Model }, query: string) => {
	const queryGeneration = $.model.queryGeneration + 1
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
			activeChart: Chart.init(),
			lifecycleChart: Chart.init(),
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
			const search = usersSearch($.props.search)
			const q = textValue($.model.query)
			return q === search.q ? $.model : $.run(navigateTo(search, $.model.query))
		},
		ClickedGroupBy: ($, { groupBy }) =>
			$.run(
				navigateTo({ ...usersSearch($.props.search), groupBy: groupBy ?? undefined }, $.model.query),
			),
		ToggledErrors: ($) => {
			const search = usersSearch($.props.search)
			return $.run(
				navigateTo(
					{ ...search, hasErrors: search.hasErrors === true ? undefined : true },
					$.model.query,
				),
			)
		},
		ToggledReplay: ($) => {
			const search = usersSearch($.props.search)
			return $.run(
				navigateTo(
					{ ...search, hasReplay: search.hasReplay === true ? undefined : true },
					$.model.query,
				),
			)
		},
		ToggledNamespace: ($, { name }) => {
			const search = usersSearch($.props.search)
			return $.run(
				navigateTo({ ...search, namespaces: toggled(search.namespaces, name) }, $.model.query),
			)
		},
		ToggledService: ($, { name }) => {
			const search = usersSearch($.props.search)
			return $.run(navigateTo({ ...search, services: toggled(search.services, name) }, $.model.query))
		},
		ToggledGroup: ($, { name }) => {
			const search = usersSearch($.props.search)
			return $.run(navigateTo({ ...search, groups: toggled(search.groups, name) }, $.model.query))
		},
		ClickedClearFilters: ($) =>
			$.run(navigateTo(clearedFilters(usersSearch($.props.search)), $.model.query)),
		ClickedClearSearchAndFilters: ($) =>
			$.evolve({ query: "", queryGeneration: $.model.queryGeneration + 1 }).run(
				navigateTo(clearedFilters(usersSearch($.props.search)), ""),
			),
		ClickedClearNamespacePin: ($) => $.run(PinNamespace.make({ maybeNamespace: Option.none() })),
		ClickedResetTimeRange: ($) =>
			$.run(
				navigateTo(
					{
						...usersSearch($.props.search),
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
						...usersSearch($.props.search),
						startTime: undefined,
						endTime: undefined,
						timePreset: WIDE_PRESET,
					},
					$.model.query,
				),
			),
		// The window re-reads up to now; a window that cannot move (a custom range) refetches its reads.
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshUsers.make({}))
				.run(CompleteUsersReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedRetry: ($) => $.run(RefreshUsers.make({})),
		PickedTimeRange: ($, { patch }) =>
			$.run(navigateTo({ ...usersSearch($.props.search), ...patch }, $.model.query)),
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
		GotChartMessage: ($, { chart, message }) =>
			chart === "active"
				? $.evolve({ activeChart: Chart.update($.model.activeChart, message) })
				: $.evolve({ lifecycleChart: Chart.update($.model.lifecycleChart, message) }),
		PickedLifecycleInterval: ($, { interval }) =>
			$.run(
				navigateTo(
					{
						...usersSearch($.props.search),
						lifecycle: interval === "day" ? undefined : interval,
					},
					$.model.query,
				),
			),
		PickedRetentionInterval: ($, { interval }) =>
			$.run(
				navigateTo(
					{
						...usersSearch($.props.search),
						retention: interval === "week" ? undefined : interval,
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
		const search = usersSearch(props.search)
		const queries = h.queries
		const analytics = isAnalytics(search)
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
				filters: analytics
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
				actions: TimeControls(h, {
					search,
					defaultPreset,
					window,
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
								presets: analytics ? DAY_RANGE_PRESET_VALUES : USERS_PRESETS,
								maxRangeSeconds: analytics ? ANALYTICS_MAX_RANGE_SECONDS : undefined,
							},
							onEmit: (event) =>
								TimeRangePickerEvents.match(event, {
									PickedRange: ({ patch }) => UsersListMessage.PickedTimeRange({ patch }),
									RejectedRange: ({ maxRangeSeconds }) =>
										UsersListMessage.RejectedTimeRange({ maxRangeSeconds }),
								}),
						}),
				}),
				scrollClassName: "p-0",
				rails: railSheetsOf(props, UsersListMessage.ClosedRailSheet()),
			},
			[
				analytics
					? AnalyticsBody(h, state)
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
