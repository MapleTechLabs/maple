// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The users pages' reads: the directory (users, groups, facets), one user (overview, traces, logs,
 * calendar, group card), the resolved window and the signal presence. Each warehouse read goes
 * through `ReadCache` under the key the Foldkit users pages built, so a hovered link warms it.
 */
import {
	UserActivityItem,
	UserCalendarDay,
	UserEventItem,
	UserIssueItem,
	UserListItem,
	UserLogItem,
	UserMcpSessionItem,
	UserOperationItem,
	UserProfileItem,
	UserSessionItem,
	UsersGroupItem,
	UsersGroupOption,
	UserTraceItem,
} from "@maple/domain/http"
import { Query } from "@effect/ui"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { LoadFailure } from "@maple/views/data/load-failure"
import { SignalPresences } from "@maple/views/data/signal-presence"
import {
	getUserCalendar,
	getUserLogs,
	getUserOverview,
	getUserTraces,
	getUsersFacets,
	listUserGroups,
	listUsers,
} from "@maple/web-data/warehouse/users"
import { Array as Arr, Clock, Effect, Option, Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { TimeWindow } from "../../data/time-range"
import { loadSignalPresences } from "../../page/kit/signal-presence"
import { resolveUsersWindow } from "../pages/users/window"
import { cachedRead } from "./define"
import { warehouseRead } from "./warehouse"

/** Every users read; Try again and Reload invalidate it. */
export const UsersTag = Query.Tag("users")

// --- the window ---------------------------------------------------------------------------------

export const WindowArgs = {
	startTime: Schema.optional(Schema.String),
	endTime: Schema.optional(Schema.String),
	preset: Schema.String,
	timeZone: Schema.String,
	/** Reload's count: `0` snaps the window to the minute, a reload reads up to now. */
	refreshVersion: Schema.Number,
}

/** The page's window resolved against the clock, and the clock it was read at. */
export const ResolvedWindow = Schema.Struct({ window: TimeWindow, nowMs: Schema.Number })
export type ResolvedWindow = typeof ResolvedWindow.Type

/**
 * The window the URL's range names, hour-aligned. A clock read, not a fetch: it changes only when
 * its inputs do, so a new zone or a Reload reads it again and nothing else does.
 */
export class ResolveUsersWindow extends Query.Service<ResolveUsersWindow>()("maple/ResolveUsersWindow", {
	args: WindowArgs,
	success: ResolvedWindow,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: resolveUsersWindow(
				{ startTime, endTime, preset, snap: refreshVersion === 0, timeZone },
				nowMs,
			),
			nowMs,
		})),
	)
}

// --- the directory ------------------------------------------------------------------------------

const WindowFields = {
	orgId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	namespaces: Schema.Array(Schema.String),
}

export const ListUsersArgs = Schema.Struct({
	...WindowFields,
	search: Schema.optional(Schema.String),
	hasErrors: Schema.optional(Schema.Boolean),
	hasReplay: Schema.optional(Schema.Boolean),
	groups: Schema.optional(Schema.Array(Schema.String)),
	limit: Schema.Number,
})
export type ListUsersArgs = typeof ListUsersArgs.Type

/** The request's inputs, as the request key spells them: everything but the org. */
const dataOf = <A extends { readonly orgId: string }>({ orgId: _orgId, ...data }: A) => data

/** One `listUsers` answer: the window's users under the filters, the latest seen first. */
export const UsersPage = Schema.Struct({ users: Schema.Array(UserListItem) })
export type UsersPage = typeof UsersPage.Type

export const usersRead = cachedRead({
	operation: "listUsers",
	idleTtlMs: IdleTtl.listUsers,
	schema: UsersPage,
	orgId: (args: ListUsersArgs) => args.orgId,
	input: (args: ListUsersArgs) => ({ data: dataOf(args) }),
	load: (args: ListUsersArgs) =>
		warehouseRead(
			Effect.map(listUsers({ data: dataOf(args) }), (response): UsersPage => ({
				users: response.users,
			})),
		),
})

export class ListUsers extends Query.Service<ListUsers>()("maple/ListUsers", {
	args: ListUsersArgs,
	success: UsersPage,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(usersRead.fetcher)
}

export const ListUserGroupsArgs = Schema.Struct({
	...WindowFields,
	search: Schema.optional(Schema.String),
	hasErrors: Schema.optional(Schema.Boolean),
	hasReplay: Schema.optional(Schema.Boolean),
	groups: Schema.optional(Schema.Array(Schema.String)),
})
export type ListUserGroupsArgs = typeof ListUserGroupsArgs.Type

/** One `listUserGroups` answer: the window's groups under the filters, the largest first. */
export const UsersGroupsPage = Schema.Struct({
	groups: Schema.Array(UsersGroupItem),
	truncated: Schema.Boolean,
})
export type UsersGroupsPage = typeof UsersGroupsPage.Type

export const userGroupsRead = cachedRead({
	operation: "listUserGroups",
	idleTtlMs: IdleTtl.listUserGroups,
	schema: UsersGroupsPage,
	orgId: (args: ListUserGroupsArgs) => args.orgId,
	input: (args: ListUserGroupsArgs) => ({ data: dataOf(args) }),
	load: (args: ListUserGroupsArgs) =>
		warehouseRead(
			Effect.map(listUserGroups({ data: dataOf(args) }), (response): UsersGroupsPage => ({
				groups: response.groups,
				truncated: response.truncated,
			})),
		),
})

export class ListUserGroups extends Query.Service<ListUserGroups>()("maple/ListUserGroups", {
	args: ListUserGroupsArgs,
	success: UsersGroupsPage,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(userGroupsRead.fetcher)
}

const FacetItem = Schema.Struct({ name: Schema.String, count: Schema.Number })

/** `getUsersFacets`: the rail's counts and the summary strip. */
export const UsersFacetsData = Schema.Struct({
	namespaces: Schema.Array(FacetItem),
	groups: Schema.Array(UsersGroupOption),
	withErrors: Schema.Number,
	withReplay: Schema.Number,
	identified: Schema.Number,
	activeToday: Schema.Number,
	anonymousVisitors: Schema.Number,
})
export type UsersFacetsData = typeof UsersFacetsData.Type

export const FacetsArgs = Schema.Struct(WindowFields)
export type FacetsArgs = typeof FacetsArgs.Type

export const usersFacetsRead = cachedRead({
	operation: "getUsersFacets",
	idleTtlMs: IdleTtl.usersFacets,
	schema: UsersFacetsData,
	orgId: (args: FacetsArgs) => args.orgId,
	input: (args: FacetsArgs) => ({ data: dataOf(args) }),
	load: (args: FacetsArgs) =>
		warehouseRead(
			Effect.map(getUsersFacets({ data: dataOf(args) }), (response): UsersFacetsData => ({
				namespaces: response.namespaces,
				groups: response.groups,
				withErrors: response.withErrors,
				withReplay: response.withReplay,
				identified: response.identified,
				activeToday: response.activeToday,
				anonymousVisitors: response.anonymousVisitors,
			})),
		),
})

export class GetUsersFacets extends Query.Service<GetUsersFacets>()("maple/GetUsersFacets", {
	args: FacetsArgs,
	success: UsersFacetsData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(usersFacetsRead.fetcher)
}

/** Which signals the org ever sent, so an empty directory tells "never connected" from "quiet". */
export class ReadSignalPresence extends Query.Service<ReadSignalPresence>()("maple/ReadSignalPresence", {
	args: { orgId: Schema.String },
	success: SignalPresences,
	error: LoadFailure,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(({ orgId }) =>
		Effect.flatMap(loadSignalPresences(orgId), Effect.fromResult),
	)
}

// --- one user -----------------------------------------------------------------------------------

export const UserArgs = Schema.Struct({ ...WindowFields, userId: Schema.String })
export type UserArgs = typeof UserArgs.Type

/** The overview's profile: `null` when nothing in the window and scope carries the user. */
export const UserOverview = Schema.Struct({
	profile: Schema.NullOr(UserProfileItem),
	activity: Schema.Struct({
		sessions: Schema.Array(UserSessionItem),
		events: Schema.Array(UserEventItem),
		mcpSessions: Schema.Array(UserMcpSessionItem),
		activity: Schema.Array(UserActivityItem),
	}),
	issues: Schema.Struct({ issues: Schema.Array(UserIssueItem), attributed: Schema.Boolean }),
})
export type UserOverview = typeof UserOverview.Type

/** The Foldkit page's key input: the user, the window and the scope, in its order. */
const userData = ({ userId, startTime, endTime, namespaces }: UserArgs) => ({
	userId,
	startTime,
	endTime,
	namespaces,
})

export const userOverviewRead = cachedRead({
	operation: "getUserOverview",
	idleTtlMs: IdleTtl.userOverview,
	schema: UserOverview,
	orgId: (args: UserArgs) => args.orgId,
	input: (args: UserArgs) => ({ data: userData(args) }),
	load: (args: UserArgs) =>
		warehouseRead(
			Effect.map(
				getUserOverview({ data: userData(args) }),
				({ profile, activity, issues }): UserOverview => ({
					profile,
					issues: { issues: issues.issues, attributed: issues.attributed },
					activity: {
						sessions: activity.sessions,
						events: activity.events,
						mcpSessions: activity.mcpSessions,
						activity: activity.activity,
					},
				}),
			),
		),
})

/** The profile, the activity and the issues in one request: one scope and one issues read. */
export class GetUserOverview extends Query.Service<GetUserOverview>()("maple/GetUserOverview", {
	args: UserArgs,
	success: UserOverview,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(userOverviewRead.fetcher)
}

/** `getUserTraces`: the Traces tab's requests, read only while the tab is open. */
export const UserTraces = Schema.Struct({
	traces: Schema.Array(UserTraceItem),
	operations: Schema.Array(UserOperationItem),
})
export type UserTraces = typeof UserTraces.Type

export const userTracesRead = cachedRead({
	operation: "getUserTraces",
	idleTtlMs: IdleTtl.userTraces,
	schema: UserTraces,
	orgId: (args: UserArgs) => args.orgId,
	input: (args: UserArgs) => ({ data: userData(args) }),
	load: (args: UserArgs) =>
		warehouseRead(
			Effect.map(getUserTraces({ data: userData(args) }), (response): UserTraces => ({
				traces: response.traces,
				operations: response.operations,
			})),
		),
})

export class GetUserTraces extends Query.Service<GetUserTraces>()("maple/GetUserTraces", {
	args: UserArgs,
	success: UserTraces,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(userTracesRead.fetcher)
}

/** `getUserLogs`: the Logs tab's lines, read only while the tab is open. */
export const UserLogs = Schema.Struct({ logs: Schema.Array(UserLogItem) })
export type UserLogs = typeof UserLogs.Type

export const userLogsRead = cachedRead({
	operation: "getUserLogs",
	idleTtlMs: IdleTtl.userLogs,
	schema: UserLogs,
	orgId: (args: UserArgs) => args.orgId,
	input: (args: UserArgs) => ({ data: userData(args) }),
	load: (args: UserArgs) =>
		warehouseRead(
			Effect.map(getUserLogs({ data: userData(args) }), (response): UserLogs => ({
				logs: response.logs,
			})),
		),
})

export class GetUserLogs extends Query.Service<GetUserLogs>()("maple/GetUserLogs", {
	args: UserArgs,
	success: UserLogs,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(userLogsRead.fetcher)
}

/** `getUserCalendar`: the user's active days over the last year, read while Activity is open. */
export const UserCalendarData = Schema.Struct({
	days: Schema.Array(UserCalendarDay),
	indexed: Schema.Boolean,
})
export type UserCalendarData = typeof UserCalendarData.Type

export const userCalendarRead = cachedRead({
	operation: "getUserCalendar",
	idleTtlMs: IdleTtl.userCalendar,
	schema: UserCalendarData,
	orgId: (args: UserArgs) => args.orgId,
	input: (args: UserArgs) => ({ data: userData(args) }),
	load: (args: UserArgs) =>
		warehouseRead(
			Effect.map(getUserCalendar({ data: userData(args) }), (response): UserCalendarData => ({
				days: response.days,
				indexed: response.indexed,
			})),
		),
})

export class GetUserCalendar extends Query.Service<GetUserCalendar>()("maple/GetUserCalendar", {
	args: UserArgs,
	success: UserCalendarData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(userCalendarRead.fetcher)
}

export const GroupStatsArgs = Schema.Struct({
	orgId: Schema.String,
	groupId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	namespaces: Schema.Array(Schema.String),
})
export type GroupStatsArgs = typeof GroupStatsArgs.Type

/** The user's group over the window: its users and their totals; `null` when the read found none. */
export const GroupStats = Schema.Struct({ group: Schema.NullOr(UsersGroupItem) })
export type GroupStats = typeof GroupStats.Type

export const groupStatsRead = cachedRead({
	operation: "listUserGroups",
	idleTtlMs: IdleTtl.listUserGroups,
	schema: GroupStats,
	orgId: (args: GroupStatsArgs) => args.orgId,
	input: ({ groupId, startTime, endTime, namespaces }: GroupStatsArgs) => ({
		data: { groupId, startTime, endTime, namespaces },
	}),
	load: ({ groupId, startTime, endTime, namespaces }: GroupStatsArgs) =>
		warehouseRead(
			Effect.map(
				listUserGroups({ data: { startTime, endTime, namespaces, groups: [groupId] } }),
				(response): GroupStats => ({
					group: Option.getOrNull(
						Arr.findFirst(response.groups, (group) => group.groupId === groupId),
					),
				}),
			),
		),
})

/** The user's group card: org-wide under the pin, since a group spans namespaces. */
export class GetUserGroupStats extends Query.Service<GetUserGroupStats>()("maple/GetUserGroupStats", {
	args: GroupStatsArgs,
	success: GroupStats,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(groupStatsRead.fetcher)
}

// --- the code sample ----------------------------------------------------------------------------

/**
 * Settles once the syntax highlighter has loaded, so a view that colours code re-renders with it:
 * an Effect UI view draws highlighted runs as spans, which the highlighter cannot colour in place.
 */
export class LoadHighlighter extends Query.Service<LoadHighlighter>()("maple/LoadHighlighter", {
	success: Schema.Boolean,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(() => Effect.as(awaitHighlighter, true))
}
