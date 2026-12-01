// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/users/$userId`: one end user, by tab. One instance per user; the tab, namespace and window arrive as props. */
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { EndUserId, type UserProfileItem } from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { TimeWindow } from "../../../data/time-range"
import { UserDetailSearch } from "../../../route/search"
import type { BreadcrumbEntry } from "../../../shell"
import { appRequestsLayer, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { reportBreadcrumbs } from "../../chrome"
import { nativePageProps } from "../../context"
import { DashboardPage } from "../../kit/DashboardPage"
import { ResourceNotFound } from "../../kit/ResourceNotFound"
import { TimeControls } from "../../kit/TimeControls"
import { rejectedRangeTitle, TimeRangePicker, TimeRangePickerEvents } from "../../kit/TimeRangePicker"
import {
	GetUserCalendar,
	GetUserGroupStats,
	GetUserLogs,
	GetUserOverview,
	GetUserTraces,
	ResolveUsersWindow,
} from "../../queries/users"
import { type UserCalendar, type UserTab, userLabel } from "./data"
import { CompleteUserReloadSpin, UserDetailMessage } from "./detail-messages"
import {
	activeNamespace,
	calendarWindow,
	DEFAULT_PRESET,
	detailInputs,
	groupUsersHref,
	type Search,
	tabOf,
	toUserDetail,
	userDetailHref,
} from "./detail-search"
import {
	UserDetailBody,
	type UserDetailOptions,
	type UserGroupStats,
	UserRail,
	UserTabs,
	UserTitle,
} from "./DetailView"
import { RefreshUsers } from "./list-messages"
import { UserDetailLoading, UserRowsLoading } from "./States"
import { USERS_PRESETS, usersSearch } from "./window"

export const UserDetailProps = nativePageProps({ userId: EndUserId, search: UserDetailSearch })
type UserDetailProps = typeof UserDetailProps.Type

/** Every read's args: the org, the user, the window and the namespace scope. */
const userArgs = (props: UserDetailProps, window: TimeWindow) => ({
	orgId: props.context.orgId,
	...detailInputs(props.userId, usersSearch(props.search), window, props.context.pinnedNamespace),
})

const UserDetailDef = Html.component({
	name: "UserDetailPage",
	props: UserDetailProps,
	model: Schema.Struct({
		/** Reload's count: the window re-reads up to now on each. */
		refreshVersion: Schema.Number,
		isReloading: Schema.Boolean,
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
		// The profile, the activity and the issues in one read; the Traces and Logs tabs' reads only
		// while their tab is open, so a page view never scans rows it does not show.
		overview: {
			query: GetUserOverview,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window) ? userArgs(props, queries.window.value.window) : undefined,
		},
		traces: {
			query: GetUserTraces,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window) && tabOf(props.search) === "traces"
					? userArgs(props, queries.window.value.window)
					: undefined,
		},
		logs: {
			query: GetUserLogs,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window) && tabOf(props.search) === "logs"
					? userArgs(props, queries.window.value.window)
					: undefined,
		},
		// The calendar covers the last year whatever the page's range, so only the scope keys it.
		calendar: {
			query: GetUserCalendar,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window) && tabOf(props.search) === "activity"
					? { ...userArgs(props, queries.window.value.window), ...calendarWindow(queries.window.value.nowMs) }
					: undefined,
		},
		// The group card, once the overview names the user's group: org-wide under the pin, not the
		// page's namespace pick, since a group spans namespaces.
		groupStats: {
			query: GetUserGroupStats,
			args: ({ props, queries }) => {
				if (!AsyncResult.isSuccess(queries.window) || !AsyncResult.isSuccess(queries.overview)) return undefined
				const groupId = queries.overview.value.profile?.groupId ?? null
				const window = queries.window.value.window
				const pin = props.context.pinnedNamespace
				return groupId === null
					? undefined
					: {
							orgId: props.context.orgId,
							groupId,
							startTime: window.startTime,
							endTime: window.endTime,
							namespaces: pin === null ? [] : [pin],
						}
			},
		},
	},
})

type Queries = Parameters<Parameters<typeof UserDetailDef.view>[0]>[0]["queries"]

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

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | undefined =>
	AsyncResult.isSuccess(result) ? result.value : undefined

const profileOf = (queries: Queries): UserProfileItem | null => valueOf(queries.overview)?.profile ?? null

const breadcrumbsOf = (userId: string, queries: Queries): ReadonlyArray<BreadcrumbEntry> => {
	const profile = profileOf(queries)
	return [
		{ label: "Users", href: "/users" },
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
	matchRead<typeof queries.calendar extends AsyncResult.AsyncResult<infer A, LoadFailure> ? A : never, UserCalendar>(
		queries.calendar,
		{ onEmpty: () => "loading", onFailure: (failure) => ({ failure }), onData: (data) => data },
	)

/**
 * The rail's group numbers: none until the overview names a group, then the read's state. Numbers
 * for another group (a window change moved the user) read as loading until the right ones land.
 */
export const groupStatsOf = (queries: Queries, groupId: string | null): UserGroupStats<UserDetailMessage> =>
	groupId === null
		? null
		: matchRead(queries.groupStats, {
				onEmpty: (): UserGroupStats<UserDetailMessage> => "loading",
				onFailure: (failure): UserGroupStats<UserDetailMessage> => ({
					failure,
					onRetry: UserDetailMessage.ClickedRetry(),
				}),
				onData: ({ group }): UserGroupStats<UserDetailMessage> =>
					group === null || group.groupId === groupId ? group : "loading",
			})

type Model = Readonly<{ refreshVersion: number; isReloading: boolean }>

const Actions = (h: H, props: UserDetailProps, model: Model, queries: Queries) => {
	const search = usersSearch(props.search)
	return TimeControls(h, {
		search,
		defaultPreset: DEFAULT_PRESET,
		window: valueOf(queries.window)?.window ?? null,
		onReset: UserDetailMessage.ClickedResetTimeRange(),
		onReload: UserDetailMessage.ClickedReload(),
		isReloading: model.isReloading,
		trigger: (label) =>
			TimeRangePicker(h, {
				props: {
					id: "user-time-range",
					label,
					selectedPreset: search.timePreset ?? (search.startTime === undefined ? DEFAULT_PRESET : undefined),
					presets: USERS_PRESETS,
				},
				onEmit: (event) =>
					TimeRangePickerEvents.match(event, {
						PickedRange: ({ patch }) => UserDetailMessage.PickedTimeRange({ patch }),
						RejectedRange: ({ maxRangeSeconds }) => UserDetailMessage.RejectedTimeRange({ maxRangeSeconds }),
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
	const detail = toUserDetail(profile, valueOf(queries.overview)?.activity, search, {
		issues: valueOf(queries.overview)?.issues,
		traces: valueOf(queries.traces),
		logs: valueOf(queries.logs),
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
				groupStatsOf(queries, detail.profile.groupId),
			),
			rightPanelWidth: "w-80",
			scrollClassName: "p-0",
		},
		[UserDetailBody(h, detail, options)],
	)
}

/** No signal in the window and scope carries this id. */
const NotFound = (h: H, props: UserDetailProps) => {
	const active = activeNamespace(usersSearch(props.search), props.context.pinnedNamespace)
	return ResourceNotFound(h, {
		title: "No activity from this user",
		description: `No session, product event, span or log carried user.id ${props.userId} in this window${active === null ? "" : ` under the ${active} namespace`}. Widen the range, or check the id.`,
		back: { href: "/users", label: "All users" },
	})
}

const navigateTo = (userId: string, search: Search) =>
	Navigate.make({ url: userDetailHref(userId, search), isReplace: false })

export const UserDetailPageNoDeps = UserDetailDef.make({
	init: () => ({ refreshVersion: 0, isReloading: false }),
	update: {
		// The window re-reads up to now; a window that cannot move (a custom range) refetches its reads.
		ClickedReload: ($) => {
			const refreshVersion = $.model.refreshVersion + 1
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
		ClickedTab: ($, { tab }) => $.run(navigateTo($.props.userId, { ...usersSearch($.props.search), tab })),
		// The pin wins while it is on, so a pick waits for it to be cleared.
		ClickedNamespace: ($, { namespace }) =>
			$.props.context.pinnedNamespace !== null
				? $.model
				: $.run(
						navigateTo($.props.userId, { ...usersSearch($.props.search), namespace: namespace ?? undefined }),
					),
		ClickedClearNamespacePin: ($) => $.run(PinNamespace.make({ maybeNamespace: Option.none() })),
		PickedTimeRange: ($, { patch }) =>
			$.run(navigateTo($.props.userId, { ...usersSearch($.props.search), ...patch })),
		RejectedTimeRange: ($, { maxRangeSeconds }) =>
			$.run(ShowToast.make({ type: "error", title: rejectedRangeTitle(maxRangeSeconds), description: "" })),
	},
	subscriptions: ($) => [reportBreadcrumbs(breadcrumbsOf($.props.userId, $.queries))],
	view: (h, model) => {
		const props = h.props
		const queries = h.queries
		return matchRead(queries.overview, {
			onEmpty: () =>
				DashboardPage(
					h,
					{ title: props.userId, actions: Actions(h, props, model, queries), scrollClassName: "p-0" },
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
		GetUserTraces.layer,
		GetUserLogs.layer,
		GetUserCalendar.layer,
		GetUserGroupStats.layer,
		RefreshUsers.layer,
		...appRequestsLayer,
	]),
)
