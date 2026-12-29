/** `/users/$userId`: one end user, by tab. One instance per user; the tab, namespace and window arrive as props. */
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { EndUserId, type UserProfileItem } from "@maple/domain/http"
import { type LoadFailure } from "@maple/views/data/load-failure"
import { DetailTitleSkeleton } from "../../kit/DetailHeader"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Array as Arr, Number as Num, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UserDetailSearch } from "../../route/search"
import type { BreadcrumbEntry } from "../../breadcrumb"
import { appRequestsLayer, CloseRailSheet, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../chrome"
import { nativePageProps } from "../../context"
import { DashboardPage, railSheetsOf } from "../../kit/DashboardPage"
import { CONTEXT_RAIL, NO_RAILS } from "../../outbox"
import { ResourceNotFound } from "../../kit/ResourceNotFound"
import { TimeControls } from "../../kit/TimeControls"
import { rejectedRangeTitle, TimeRangePicker, TimeRangePickerEvents } from "../../kit/TimeRangePicker"
import {
	GetUserCalendar,
	GetUserGroupStats,
	GetUserOverview,
	ListUserEvents,
	ListUserLogs,
	ListUserSessions,
	ListUserTimeline,
	ListUserTraces,
	completeRows,
	type ResolvedWindow,
	ResolveUsersWindow,
	type UserOverview,
} from "../../queries/users"
import { type UserCalendar, type UserTab, userLabel } from "./data"
import { CompleteUserReloadSpin, UserDetailMessage } from "./detail-messages"
import {
	ALL_USERS_HREF,
	activeNamespace,
	DEFAULT_PRESET,
	groupUsersHref,
	type Search,
	tabOf,
	toUserDetail,
	userDetailHref,
	userReads,
} from "./detail-search"
import {
	UserDetailBody,
	type UserDetailOptions,
	type UserGroupStats,
	UserRail,
	UserTabs,
	UserTitle,
} from "./DetailView"
import type { Paging } from "./DetailTables"
import { RefreshUsers } from "./list-messages"
import { UserDetailLoading, UserRowsLoading } from "./States"
import { USERS_PRESETS, usersSearch } from "./window"
import { matchRead } from "../../queries/result"

export const UserDetailProps = nativePageProps({ userId: EndUserId, search: UserDetailSearch })
type UserDetailProps = typeof UserDetailProps.Type

/** The user's reads once the window resolved; none before. */
const readsOf = (
	props: UserDetailProps,
	window: AsyncResult.AsyncResult<ResolvedWindow>,
	groupId: string | null,
) =>
	AsyncResult.isSuccess(window)
		? userReads(
				props.userId,
				usersSearch(props.search),
				window.value,
				props.context.orgId,
				props.context.pinnedNamespace,
				groupId,
			)
		: undefined

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | undefined =>
	AsyncResult.isSuccess(result) ? result.value : undefined

type OverviewReads = Readonly<{
	window: AsyncResult.AsyncResult<ResolvedWindow>
	overview: AsyncResult.AsyncResult<UserOverview, LoadFailure>
}>

/** The Sessions and Events tabs read their own pages only when the overview's first rows are not all. */
const pastOverview = (props: UserDetailProps, reads: OverviewReads, tab: "sessions" | "events") => {
	const overview = valueOf(reads.overview)
	return tabOf(usersSearch(props.search)) === tab &&
		(overview?.profile?.[tab] ?? 0) > (overview?.activity[tab].length ?? 0)
		? readsOf(props, reads.window, null)?.overview
		: undefined
}

const UserDetailDef = Html.component({
	name: "UserDetailPage",
	props: UserDetailProps,
	model: Schema.Struct({
		/** Reload's count: the window re-reads up to now on each. */
		refreshVersion: Schema.Number,
		isReloading: Schema.Boolean,
		/** The overview's `olderThan` when Load more was asked: another window's timeline starts over. */
		olderFrom: Schema.NullOr(Schema.String),
	}),
	message: UserDetailMessage,
	queries: {
		window: {
			query: ResolveUsersWindow,
			args: ({ props, model }) => {
				const search = usersSearch(props.search)
				return {
					startTime: search.startTime,
					endTime: search.endTime,
					preset: search.timePreset ?? DEFAULT_PRESET,
					timeZone: props.context.timeZone,
					refreshVersion: model.refreshVersion,
				}
			},
		},
		overview: {
			query: GetUserOverview,
			args: ({ props, queries }) => readsOf(props, queries.window, null)?.overview,
		},
		sessions: {
			query: ListUserSessions,
			args: ({ props, queries }) => pastOverview(props, queries, "sessions"),
			dropPrevious: true,
		},
		events: {
			query: ListUserEvents,
			args: ({ props, queries }) => pastOverview(props, queries, "events"),
			dropPrevious: true,
		},
		timeline: {
			query: ListUserTimeline,
			args: ({ props, model, queries }) => {
				const args = readsOf(props, queries.window, null)?.overview
				const olderThan = valueOf(queries.overview)?.activity.olderThan
				return model.olderFrom === olderThan &&
					tabOf(usersSearch(props.search)) === "activity" &&
					args !== undefined &&
					olderThan !== undefined
					? { ...args, before: olderThan }
					: undefined
			},
			dropPrevious: true,
		},
		traces: {
			query: ListUserTraces,
			args: ({ props, queries }) => readsOf(props, queries.window, null)?.traces,
		},
		logs: {
			query: ListUserLogs,
			args: ({ props, queries }) => readsOf(props, queries.window, null)?.logs,
		},
		calendar: {
			query: GetUserCalendar,
			args: ({ props, queries }) => readsOf(props, queries.window, null)?.calendar,
		},
		groupStats: {
			query: GetUserGroupStats,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.overview)
					? readsOf(props, queries.window, queries.overview.value.profile?.groupId ?? null)
							?.groupStats
					: undefined,
		},
	},
})

type Queries = Parameters<Parameters<typeof UserDetailDef.view>[0]>[0]["queries"]

const profileOf = (queries: Queries): UserProfileItem | null => valueOf(queries.overview)?.profile ?? null

const breadcrumbsOf = (userId: string, queries: Queries): ReadonlyArray<BreadcrumbEntry> => {
	const profile = profileOf(queries)
	return [
		{ label: "Users", href: ALL_USERS_HREF },
		{ label: profile === null ? userId : userLabel(profile), isPageHeading: profile !== null },
	]
}

type H = Html.H<UserDetailMessage>

/** The tabs read from the activity answer; Errors, Traces and Logs have their own reads. */
const ACTIVITY_TABS: ReadonlySet<UserTab> = new Set(["activity", "sessions", "events", "mcp"])

/** A loading or failed read, drawn in place of the tab's rows. */
const ReadState = <A>(h: H, result: AsyncResult.AsyncResult<A, LoadFailure>, title: string) =>
	matchRead(result, {
		onEmpty: () => UserRowsLoading(h),
		onFailure: (failure) => ErrorState(h, { failure, title, onRetry: UserDetailMessage.ClickedRetry() }),
		onData: () => undefined,
	})

/** The open tab's read state: the activity read's tabs, Errors, Traces and Logs. */
const TabState = (h: H, queries: Queries, tab: UserTab) => {
	if (ACTIVITY_TABS.has(tab)) return ReadState(h, queries.overview, "Couldn't load this user's activity")
	if (tab === "errors") return ReadState(h, queries.overview, "Couldn't load this user's errors")
	if (tab === "traces") return ReadState(h, queries.traces, "Couldn't load this user's requests")
	if (tab === "logs") return ReadState(h, queries.logs, "Couldn't load this user's logs")
	return undefined
}

/** The calendar's read: its days once in, else loading or failed. */
const calendarOf = (queries: Queries): UserCalendar =>
	matchRead<
		typeof queries.calendar extends AsyncResult.AsyncResult<infer A, LoadFailure> ? A : never,
		UserCalendar
	>(queries.calendar, {
		onEmpty: () => "loading",
		onFailure: (failure) => ({ failure }),
		onData: (data) => data,
	})

/**
 * The rail's group numbers: none until the overview names a group, then the read's state. Numbers
 * for another group (a window change moved the user) read as loading until the right ones land.
 */
export const groupStatsOf = (
	result: Queries["groupStats"],
	groupId: string | null,
): UserGroupStats<UserDetailMessage> =>
	groupId === null
		? null
		: matchRead(result, {
				onEmpty: (): UserGroupStats<UserDetailMessage> => "loading",
				onFailure: (failure): UserGroupStats<UserDetailMessage> => ({
					failure,
					onRetry: UserDetailMessage.ClickedRetry(),
				}),
				onData: ({ group }): UserGroupStats<UserDetailMessage> =>
					group === null || group.groupId === groupId ? group : "loading",
			})

type Model = Readonly<{ refreshVersion: number; isReloading: boolean; olderFrom: string | null }>

type PagedRead = AsyncResult.AsyncResult<
	Readonly<{
		more: Readonly<{ _tag: "Available" | "Loading" | "Failed" | "End" }>
		pages: ReadonlyArray<Readonly<{ hasMore: boolean }> | Readonly<{ before: string }>>
	}>,
	LoadFailure
>

/** The infinite read behind a tab; Errors and MCP come whole with the overview. */
const PAGED = {
	activity: "timeline",
	sessions: "sessions",
	events: "events",
	traces: "traces",
	logs: "logs",
} as const
const pagedOf = (tab: UserTab) => (tab === "errors" || tab === "mcp" ? undefined : PAGED[tab])

/** How the footer stands for a paged read: its first page or the next loading, failed, or more to ask for. */
const pagingOf = (read: PagedRead): Paging<UserDetailMessage> =>
	AsyncResult.isSuccess(read)
		? {
				hasMore: read.value.more._tag !== "End",
				isLoading: read.waiting || read.value.more._tag === "Loading",
				isFailed: read.value.more._tag === "Failed",
				// Rows remain, past the deepest page the API reads.
				isCapped:
					read.value.more._tag === "End" &&
					Arr.some(Arr.takeRight(read.value.pages, 1), (page) => "hasMore" in page && page.hasMore),
				onLoadMore: UserDetailMessage.ClickedLoadMore(),
			}
		: {
				hasMore: true,
				isLoading: !AsyncResult.isFailure(read) || read.waiting,
				isFailed: AsyncResult.isFailure(read),
				onLoadMore: UserDetailMessage.ClickedRetry(),
			}

/** The open tab's footer; none where the overview already holds every row. */
const tabPaging = (model: Model, queries: Queries, tab: UserTab): Paging<UserDetailMessage> | undefined => {
	const overview = valueOf(queries.overview)
	if (tab === "activity") {
		if (overview?.activity.olderThan === undefined) return undefined
		return model.olderFrom === overview.activity.olderThan
			? pagingOf(queries.timeline)
			: {
					hasMore: true,
					isLoading: false,
					isFailed: false,
					onLoadMore: UserDetailMessage.ClickedLoadMore(),
				}
	}
	if (tab === "sessions" || tab === "events")
		return (overview?.profile?.[tab] ?? 0) > (overview?.activity[tab].length ?? 0)
			? pagingOf(queries[tab])
			: undefined
	const paged = pagedOf(tab)
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(paged), (paged) => pagingOf(queries[paged])),
	)
}

/** The overview's lists, each replaced by its tab's own pages once they are in. */
const activityOf = (queries: Queries) => {
	const activity = valueOf(queries.overview)?.activity
	if (activity === undefined) return undefined
	const older = valueOf(queries.timeline)?.items
	return {
		...activity,
		sessions: valueOf(queries.sessions)?.items ?? activity.sessions,
		events: valueOf(queries.events)?.items ?? activity.events,
		activity:
			older === undefined
				? activity.activity
				: Arr.appendAll(completeRows(activity.activity, activity.olderThan), older),
	}
}

const Actions = (h: H, props: UserDetailProps, model: Model, queries: Queries) => {
	const search = usersSearch(props.search)
	return TimeControls(h, {
		search,
		defaultPreset: DEFAULT_PRESET,
		window: valueOf(queries.window)?.window ?? null,
		timeZone: props.context.timeZone,
		onReset: UserDetailMessage.ClickedResetTimeRange(),
		onReload: UserDetailMessage.ClickedReload(),
		isReloading: model.isReloading,
		trigger: (label) =>
			TimeRangePicker(h, {
				props: {
					id: "user-time-range",
					label,
					selectedPreset:
						search.timePreset ?? (search.startTime === undefined ? DEFAULT_PRESET : undefined),
					presets: USERS_PRESETS,
					startTime: search.startTime,
					endTime: search.endTime,
				},
				onEmit: (event) =>
					TimeRangePickerEvents.match(event, {
						PickedRange: ({ patch }) => UserDetailMessage.PickedTimeRange({ patch }),
						RejectedRange: ({ maxRangeSeconds }) =>
							UserDetailMessage.RejectedTimeRange({ maxRangeSeconds }),
					}),
			}),
	})
}

const UserPage = (h: H, props: UserDetailProps, model: Model, queries: Queries, profile: UserProfileItem) => {
	const search = usersSearch(props.search)
	const pinned = props.context.pinnedNamespace
	const namespace = {
		active: activeNamespace(search, pinned),
		isPinned: pinned !== null,
		onSelect: (next: string | null) => UserDetailMessage.ClickedNamespace({ namespace: next }),
		onClearPin: UserDetailMessage.ClickedClearNamespacePin(),
	}
	const nowMs = valueOf(queries.window)?.nowMs ?? 0
	const clock = { nowMs, timeZone: props.context.timeZone }
	const tab = tabOf(search)
	const detail = toUserDetail(profile, activityOf(queries), search, {
		issues: valueOf(queries.overview)?.issues,
		traces: valueOf(queries.traces)?.items,
		operations: valueOf(queries.traces)?.pages[0]?.operations,
		operationsSinceMs: valueOf(queries.traces)?.pages[0]?.operationsSinceMs,
		logs: valueOf(queries.logs)?.items,
		window: valueOf(queries.window)?.window ?? null,
	})
	const options: UserDetailOptions<UserDetailMessage> = {
		tab,
		namespace,
		nowMs,
		timeZone: props.context.timeZone,
		hrefOf: (next) => userDetailHref(props.userId, { ...search, tab: next }),
		onSelectTab: (next) => UserDetailMessage.ClickedTab({ tab: next }),
		tabContent: TabState(h, queries, tab),
		paging: tabPaging(model, queries, tab),
		calendar: {
			calendar: calendarOf(queries),
			onRetry: UserDetailMessage.ClickedRetry(),
			// A square scopes the page to its day; the tab stays.
			dayHref: (range) => userDetailHref(props.userId, { ...search, ...range, timePreset: undefined }),
		},
	}
	return DashboardPage(
		h,
		{
			titleContent: UserTitle(h, detail.profile, clock),
			actions: Actions(h, props, model, queries),
			tabs: UserTabs(h, detail, options),
			rightPanel: UserRail(
				h,
				detail.profile,
				clock,
				namespace,
				detail.profile.groupId === null ? null : groupUsersHref(detail.profile.groupId, search),
				groupStatsOf(queries.groupStats, detail.profile.groupId),
			),
			rightPanelWidth: "w-80",
			scrollClassName: "p-0",
			rails: railSheetsOf(props, UserDetailMessage.ClosedRailSheet()),
		},
		[UserDetailBody(h, detail, options)],
	)
}

/** No signal in the window and scope carries this id. */
const NotFound = (h: H, props: UserDetailProps) => {
	const active = activeNamespace(usersSearch(props.search), props.context.pinnedNamespace)
	return ResourceNotFound(h, {
		title: "No activity from this user",
		description: `No session, product event, span or log carried user.id ${props.userId} in this window${active === null ? "" : ` under the ${active} namespace${props.context.pinnedNamespace === null ? "" : " pinned in the organization menu"}`}. Widen the range, or check the id.`,
		back:
			active === null || props.context.pinnedNamespace !== null
				? { href: ALL_USERS_HREF, label: "All users" }
				: {
						href: userDetailHref(props.userId, { ...props.search, namespace: undefined }),
						label: "Look in every namespace",
					},
	})
}

const navigateTo = (userId: string, search: Search) =>
	Navigate.make({ url: userDetailHref(userId, search), isReplace: false })

export const UserDetailPageNoDeps = UserDetailDef.make({
	init: () => ({ refreshVersion: 0, isReloading: false, olderFrom: null }),
	update: {
		// The window re-reads up to now; a window that cannot move (a custom range) refetches its reads.
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshUsers.make({}))
				.run(CompleteUserReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedResetTimeRange: ($) =>
			$.run(
				navigateTo($.props.userId, {
					...usersSearch($.props.search),
					startTime: undefined,
					endTime: undefined,
					timePreset: DEFAULT_PRESET,
				}),
			),
		ClickedRetry: ($) => $.run(RefreshUsers.make({})),
		ClickedLoadMore: ($) => {
			const tab = tabOf(usersSearch($.props.search))
			const olderThan = valueOf($.queries.overview)?.activity.olderThan ?? null
			if (tab === "activity" && $.model.olderFrom !== olderThan)
				return $.evolve({ olderFrom: olderThan })
			const paged = pagedOf(tab)
			if (paged === undefined) return $.model
			const { hasMore, isLoading } = pagingOf($.queries[paged])
			return hasMore && !isLoading ? $.loadMore(paged) : $.model
		},
		ClickedTab: ($, { tab }) =>
			$.run(navigateTo($.props.userId, { ...usersSearch($.props.search), tab })),
		// The pin wins while it is on, so a pick waits for it to be cleared.
		ClickedNamespace: ($, { namespace }) =>
			$.props.context.pinnedNamespace !== null
				? $.model
				: $.run(
						navigateTo($.props.userId, {
							...usersSearch($.props.search),
							namespace: namespace ?? undefined,
						}),
					),
		ClickedClearNamespacePin: ($) => $.run(PinNamespace.make({ maybeNamespace: Option.none() })),
		PickedTimeRange: ($, { patch }) =>
			$.run(navigateTo($.props.userId, { ...usersSearch($.props.search), ...patch })),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(
				ShowToast.make({
					type: "error",
					title: rejectedRangeTitle(maxRangeSeconds),
					description: "",
				}),
			),
		ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
	},
	subscriptions: ($) => [
		reportBreadcrumbs(breadcrumbsOf($.props.userId, $.queries)),
		// The user rail is drawn once the profile loads.
		reportRails(
			AsyncResult.isSuccess($.queries.overview) && $.queries.overview.value.profile !== null
				? CONTEXT_RAIL
				: NO_RAILS,
		),
	],
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		return matchRead(queries.overview, {
			onEmpty: () =>
				DashboardPage(
					h,
					{
						titleContent: DetailTitleSkeleton(h),
						actions: Actions(h, props, model, queries),
						scrollClassName: "p-0",
					},
					[UserDetailLoading(h)],
				),
			onFailure: (failure) =>
				DashboardPage(h, { title: props.userId, actions: Actions(h, props, model, queries) }, [
					ErrorState(h, {
						failure,
						title: "Couldn't load this user",
						onRetry: UserDetailMessage.ClickedRetry(),
					}),
				]),
			onData: ({ profile }) =>
				profile === null
					? DashboardPage(h, { title: props.userId, actions: Actions(h, props, model, queries) }, [
							NotFound(h, props),
						])
					: UserPage(h, props, model, queries, profile),
		})
	},
})

export const UserDetailPage = UserDetailPageNoDeps.pipe(
	Component.provide([
		ResolveUsersWindow.layer,
		GetUserOverview.layer,
		ListUserSessions.layer,
		ListUserEvents.layer,
		ListUserTimeline.layer,
		ListUserTraces.layer,
		ListUserLogs.layer,
		GetUserCalendar.layer,
		GetUserGroupStats.layer,
		RefreshUsers.layer,
		...appRequestsLayer,
	]),
)
