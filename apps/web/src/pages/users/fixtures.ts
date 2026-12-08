// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The users pages on fixture data, for their tests and lab entries: no API, no writes. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer, CloseRailSheet, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Outbox } from "../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import {
	GetUsersActivity,
	GetUsersLifecycle,
	GetUsersRetention,
	GetUsersScopes,
	type FacetsArgs,
	type UsersScopesData,
	type UsersLifecycleArgs,
	type UsersLifecycleData,
	type UsersActivityArgs,
	type UsersActivityData,
	type UsersRetentionArgs,
	type UsersRetentionData,
	GetUserCalendar,
	GetUserGroupStats,
	GetUserLogs,
	GetUserOverview,
	GetUsersFacets,
	GetUserTraces,
	type GroupStats,
	type GroupStatsArgs,
	ListUserGroups,
	type ListUserGroupsArgs,
	ListUsers,
	type ListUsersArgs,
	LoadHighlighter,
	ReadSignalPresence,
	ResolveUsersWindow,
	type UserArgs,
	type UserCalendarData,
	type UserLogs,
	type UserOverview,
	type UsersFacetsData,
	type UsersGroupsPage,
	type UsersPage,
	type UserTraces,
} from "../../queries/users"
import type { FixtureUserAnswers } from "./fixture-api"
import { USERS_NOW, USERS_TIME_ZONE } from "./fixture-week"
import { RefreshUsers } from "./list-messages"
import type { Search } from "./list-search"
import { resolveUsersWindow } from "./window"

/** One read's answer for its args; `Effect.never` is a read still out. */
type Answer<Args, A> = (args: Args) => Effect.Effect<A, LoadFailure>

/** Never answers: the page stays loading. */
export const pending =
	<Args, A>(): Answer<Args, A> =>
	() =>
		Effect.never

/** The window every fixture page resolves: the URL's range against the fixture week's clock. */
const fixtureWindow = ResolveUsersWindow.toLayer(({ startTime, endTime, preset, timeZone }) =>
	Effect.succeed({
		window: resolveUsersWindow({ startTime, endTime, preset, snap: true, timeZone }, USERS_NOW),
		nowMs: USERS_NOW,
	}),
)

export type UsersListAnswers = Readonly<{
	users: Answer<ListUsersArgs, UsersPage>
	groups: Answer<ListUserGroupsArgs, UsersGroupsPage>
	facets: Answer<Readonly<{ namespaces: ReadonlyArray<string> }>, UsersFacetsData>
	presence: Answer<{ readonly orgId: string }, SignalPresences>
	/** The analytics view's reads; still out when a state does not answer them. */
	activity?: Answer<UsersActivityArgs, UsersActivityData> | undefined
	retention?: Answer<UsersRetentionArgs, UsersRetentionData> | undefined
	lifecycle?: Answer<UsersLifecycleArgs, UsersLifecycleData> | undefined
	scopes?: Answer<FacetsArgs, UsersScopesData> | undefined
}>

/**
 * The directory's and the analytics view's reads, the refresh and the highlighter. `charts` loads
 * the real chart host and theme (the lab, which draws the plots); a test keeps them out.
 */
const listData = (answers: UsersListAnswers, charts: "fixture" | "real" = "fixture") =>
	Layer.mergeAll(
		GetUsersActivity.toLayer(answers.activity ?? pending()),
		GetUsersRetention.toLayer(answers.retention ?? pending()),
		GetUsersLifecycle.toLayer(answers.lifecycle ?? pending()),
		GetUsersScopes.toLayer(answers.scopes ?? pending()),
		charts === "real" ? LoadChartRuntime.layer : LoadChartRuntime.toLayer(() => Effect.never),
		charts === "real" ? ReadThemeColors.layer : ReadThemeColors.toLayer(() => Stream.never),
		fixtureWindow,
		ListUsers.toLayer(answers.users),
		ListUserGroups.toLayer(answers.groups),
		GetUsersFacets.toLayer(answers.facets),
		ReadSignalPresence.toLayer(answers.presence),
		LoadHighlighter.layer,
		RefreshUsers.toLayer(() => Effect.void),
	)

/** Every app request dropped: no root to answer them. */
const silentRequests = Layer.mergeAll(
	ShowToast.toLayer(() => Effect.void),
	Navigate.toLayer(() => Effect.void),
	CloseRailSheet.toLayer(() => Effect.void),
	PinNamespace.toLayer(() => Effect.void),
	Outbox.silent,
)

/** Every service the list page needs, app requests dropped. */
export const usersListFixtureLayer = (answers: UsersListAnswers) =>
	Layer.mergeAll(listData(answers), silentRequests)

/** The directory's reads with the real app requests, for the shell lab's island. */
export const usersListIslandLayers = (answers: UsersListAnswers) =>
	[listData(answers, "real"), ...appRequestsLayer] as const

/** The list page's props on `search`, in `orgId` at the fixture week's zone, on a desktop viewport. */
export const usersListFixtureProps = (
	orgId: string,
	search: Search,
	pinnedNamespace: string | null = null,
) => ({
	search,
	context: { ...fixtureNativeContext({ orgId, timeZone: USERS_TIME_ZONE }), pinnedNamespace },
	media: DESKTOP_MEDIA,
})

export type UserDetailAnswers = Readonly<{
	overview: Answer<UserArgs, UserOverview>
	traces: Answer<UserArgs, UserTraces>
	logs: Answer<UserArgs, UserLogs>
	calendar: Answer<UserArgs, UserCalendarData>
	groupStats: Answer<GroupStatsArgs, GroupStats>
}>

/** One user's whole answer set as the detail reads take it. */
export const userAnswers = (
	user: FixtureUserAnswers,
): Pick<UserDetailAnswers, "overview" | "traces" | "logs"> => ({
	overview: () => Effect.succeed({ profile: user.profile, activity: user.activity, issues: user.issues }),
	traces: () => Effect.succeed(user.traces),
	logs: () => Effect.succeed(user.logs),
})

const detailData = (answers: UserDetailAnswers) =>
	Layer.mergeAll(
		fixtureWindow,
		GetUserOverview.toLayer(answers.overview),
		GetUserTraces.toLayer(answers.traces),
		GetUserLogs.toLayer(answers.logs),
		GetUserCalendar.toLayer(answers.calendar),
		GetUserGroupStats.toLayer(answers.groupStats),
		RefreshUsers.toLayer(() => Effect.void),
	)

/** Every service the detail page needs, app requests dropped. */
export const userDetailFixtureLayer = (answers: UserDetailAnswers) =>
	Layer.mergeAll(detailData(answers), silentRequests)

/** The detail reads with the real app requests, for the shell lab's island. */
export const userDetailIslandLayers = (answers: UserDetailAnswers) =>
	[detailData(answers), ...appRequestsLayer] as const

/** The detail page's props for `userId` on `search`. */
export const userDetailFixtureProps = (
	orgId: string,
	userId: string,
	search: Readonly<Record<string, unknown>> & object,
	pinnedNamespace: string | null = null,
) => ({
	userId,
	search,
	context: { ...fixtureNativeContext({ orgId, timeZone: USERS_TIME_ZONE }), pinnedNamespace },
	media: DESKTOP_MEDIA,
})
