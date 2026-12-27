/**
 * The users pages' reads: the directory (users, groups, facets), one user (overview, traces, logs,
 * calendar, group card), the resolved window and the signal presence. Each warehouse read goes
 * through the app's query cache, so a hovered link warms it.
 */
import {
	USER_ROWS_MAX_OFFSET,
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
	type UsersListKeyset,
	type UsersListResponse,
	UserTraceItem,
} from "@maple/domain/http"
import { Query } from "effect/ui"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { LoadFailure } from "@maple/views/data/load-failure"
import { SignalPresences } from "@maple/views/data/signal-presence"
import {
	getUserActivity,
	getUserCalendar,
	getUserEvents,
	getUserLogs,
	getUserOverview,
	getUserSessions,
	getUserTraces,
	getUsersActivity,
	getUsersFacets,
	getUsersLifecycle,
	getUsersRetention,
	getUsersScopes,
	listUserGroups,
	listUsers,
} from "@maple/web-data/warehouse/users"
import { Array as Arr, Clock, Effect, HashMap, Number as Num, Option, Schema } from "effect"
import { parseWarehouseDateTime } from "@maple/query-client/datetime"
import { TimeWindow } from "../data/time-range"
import { loadSignalPresences } from "../kit/signal-presence"
import { resolveUsersWindow } from "../pages/users/window"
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

/** Reads past this many short pages stop; the list shows what they found. */
const MAX_SHORT_PAGES = 5

const isSameKeyset = (a: UsersListKeyset, b: UsersListKeyset | undefined) =>
	a.userId === b?.userId && a.lastSeen === b.lastSeen

/** A page of a busy window can end early, even empty, with more users behind its cursor. */
export const fillUsersPage = <E, R>(
	read: (after: UsersListKeyset | undefined, limit: number) => Effect.Effect<UsersListResponse, E, R>,
	limit: number,
): Effect.Effect<UsersPage, E, R> => {
	const from = (
		found: UsersPage["users"],
		after: UsersListKeyset | undefined,
		reads: number,
	): Effect.Effect<UsersPage, E, R> =>
		Effect.flatMap(read(after, Num.subtract(limit, found.length)), ({ users, next }) => {
			const all = Arr.appendAll(found, users)
			// A cursor that did not move would answer the same page again.
			return next === undefined ||
				isSameKeyset(next, after) ||
				all.length >= limit ||
				reads >= MAX_SHORT_PAGES
				? Effect.succeed({ users: all })
				: from(all, next, Num.increment(reads))
		})
	return from([], undefined, 1)
}

export const usersRead = (args: ListUsersArgs) =>
	warehouseRead(
		fillUsersPage((after, limit) => listUsers({ data: { ...dataOf(args), limit, after } }), args.limit),
	)

export class ListUsers extends Query.Service<ListUsers>()("maple/ListUsers", {
	args: ListUsersArgs,
	success: UsersPage,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(usersRead)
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

export const userGroupsRead = (args: ListUserGroupsArgs) =>
	warehouseRead(
		Effect.map(listUserGroups({ data: dataOf(args) }), (response): UsersGroupsPage => ({
			groups: response.groups,
			truncated: response.truncated,
		})),
	)

export class ListUserGroups extends Query.Service<ListUserGroups>()("maple/ListUserGroups", {
	args: ListUserGroupsArgs,
	success: UsersGroupsPage,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(userGroupsRead)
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

export const usersFacetsRead = (args: FacetsArgs) =>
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
	)

export class GetUsersFacets extends Query.Service<GetUsersFacets>()("maple/GetUsersFacets", {
	args: FacetsArgs,
	success: UsersFacetsData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(usersFacetsRead)
}

/** Which signals the org ever sent, so an empty directory tells "never connected" from "quiet". */
export class ReadSignalPresence extends Query.Service<ReadSignalPresence>()("maple/ReadSignalPresence", {
	args: { orgId: Schema.String },
	success: SignalPresences,
	error: LoadFailure,
	staleTime: "30 seconds",
	persist: true,
}) {
	static readonly layer = this.toLayer(({ orgId }) =>
		Effect.flatMap(loadSignalPresences(orgId), Effect.fromResult),
	)
}

// --- one user -----------------------------------------------------------------------------------

export const UserArgs = Schema.Struct({ ...WindowFields, userId: Schema.String })
export type UserArgs = typeof UserArgs.Type

const UserActivityData = Schema.Struct({
	sessions: Schema.Array(UserSessionItem),
	events: Schema.Array(UserEventItem),
	mcpSessions: Schema.Array(UserMcpSessionItem),
	activity: Schema.Array(UserActivityItem),
	/** Where the timeline stops being complete; absent when it holds everything. */
	olderThan: Schema.optionalKey(Schema.String),
})

/** A timeline without the rows at or before `olderThan`, which the next stretch reads. */
export const completeRows = <A extends Readonly<{ atMs: number }>>(
	rows: ReadonlyArray<A>,
	olderThan: string | undefined,
): ReadonlyArray<A> =>
	olderThan === undefined ? rows : Arr.filter(rows, (row) => row.atMs > parseWarehouseDateTime(olderThan))

/** The overview's profile: `null` when nothing in the window and scope carries the user. */
export const UserOverview = Schema.Struct({
	profile: Schema.NullOr(UserProfileItem),
	activity: UserActivityData,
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

export const userOverviewRead = (args: UserArgs) =>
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
					...Option.match(Option.fromUndefinedOr(activity.olderThan), {
						onNone: () => undefined,
						onSome: (olderThan) => ({ olderThan }),
					}),
				},
			}),
		),
	)

/** The profile, the activity and the issues in one request: one scope and one issues read. */
export class GetUserOverview extends Query.Service<GetUserOverview>()("maple/GetUserOverview", {
	args: UserArgs,
	success: UserOverview,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(userOverviewRead)
}

/** The offset after `rows` rows; none once the read ran out, or past the deepest offset the API takes. */
const nextOffset =
	<Page extends Readonly<{ hasMore: boolean }>>(rowsOf: (page: Page) => number) =>
	(lastPage: Page, allPages: ReadonlyArray<Page>): Option.Option<number> => {
		const read = Num.sumAll(Arr.map(allPages, rowsOf))
		return lastPage.hasMore && read <= USER_ROWS_MAX_OFFSET ? Option.some(read) : Option.none()
	}

const rowsData = (args: UserArgs, offset: Option.Option<number>) => ({
	...userData(args),
	offset: Option.getOrUndefined(offset),
})

const rowKey = (...parts: ReadonlyArray<string | number>): string =>
	Arr.join(Arr.map(parts, String), "\u0000")

/** A row's place among the ones that read the same on its page: two identical log lines are two rows. */
const RepeatField = { repeat: Schema.optionalKey(Schema.Number) }

/** Numbers the second and later of `rows` that share a `keyOf`, so the page keeps every one. */
export const numberRepeats = <A extends object>(
	rows: ReadonlyArray<A>,
	keyOf: (row: A) => string,
): ReadonlyArray<A & { readonly repeat?: number }> =>
	Arr.mapAccum(rows, HashMap.empty<string, number>(), (seen, row) => {
		const key = keyOf(row)
		const repeat = Option.getOrElse(HashMap.get(seen, key), () => 0)
		return [HashMap.set(seen, key, Num.increment(repeat)), repeat === 0 ? row : { ...row, repeat }]
	})[1]

const eventKey = (row: UserEventItem): string =>
	rowKey(
		row.atMs,
		row.name,
		row.service,
		row.sessionId,
		row.traceId,
		row.detail,
		...Arr.map(row.properties, ({ key, value }) => `${key}=${value}`),
	)
const logKey = (row: UserLogItem): string =>
	rowKey(row.atMs, row.service, row.traceId, row.spanId, row.severity, row.body)

const UserTracesPage = Schema.Struct({
	traces: Schema.Array(UserTraceItem),
	/** The endpoint summary over the whole window; only the first page carries it. */
	operations: Schema.Array(UserOperationItem),
	operationsSinceMs: Schema.optionalKey(Schema.Number),
	hasMore: Schema.Boolean,
})
export type UserTracesPage = typeof UserTracesPage.Type

/** The Traces tab's requests, a page at a time, read only while the tab is open. */
export class ListUserTraces extends Query.InfiniteService<ListUserTraces>()("maple/ListUserTraces", {
	args: UserArgs,
	page: UserTracesPage,
	items: (page: UserTracesPage) => page.traces,
	key: (row) => rowKey(row.traceId, row.spanId),
	cursor: Schema.Number,
	next: nextOffset<UserTracesPage>((page) => page.traces.length),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer((args: UserArgs, offset: Option.Option<number>) =>
		warehouseRead(
			Effect.map(getUserTraces({ data: rowsData(args, offset) }), (response): UserTracesPage => ({
				...response,
			})),
		),
	)
}

const UserLogsPage = Schema.Struct({
	logs: Schema.Array(Schema.Struct({ ...UserLogItem.fields, ...RepeatField })),
	hasMore: Schema.Boolean,
})
export type UserLogsPage = typeof UserLogsPage.Type

/** The Logs tab's lines, a page at a time, read only while the tab is open. */
export class ListUserLogs extends Query.InfiniteService<ListUserLogs>()("maple/ListUserLogs", {
	args: UserArgs,
	page: UserLogsPage,
	items: (page: UserLogsPage) => page.logs,
	key: (row) => rowKey(logKey(row), row.repeat ?? 0),
	cursor: Schema.Number,
	next: nextOffset<UserLogsPage>((page) => page.logs.length),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer((args: UserArgs, offset: Option.Option<number>) =>
		warehouseRead(
			Effect.map(getUserLogs({ data: rowsData(args, offset) }), ({ logs, hasMore }): UserLogsPage => ({
				logs: numberRepeats(logs, logKey),
				hasMore,
			})),
		),
	)
}

const UserSessionsPage = Schema.Struct({ sessions: Schema.Array(UserSessionItem), hasMore: Schema.Boolean })
export type UserSessionsPage = typeof UserSessionsPage.Type

/** The Sessions tab past what the overview carries. */
export class ListUserSessions extends Query.InfiniteService<ListUserSessions>()("maple/ListUserSessions", {
	args: UserArgs,
	page: UserSessionsPage,
	items: (page: UserSessionsPage) => page.sessions,
	key: (row) => row.sessionId,
	cursor: Schema.Number,
	next: nextOffset<UserSessionsPage>((page) => page.sessions.length),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer((args: UserArgs, offset: Option.Option<number>) =>
		warehouseRead(
			Effect.map(
				getUserSessions({ data: rowsData(args, offset) }),
				({ sessions, hasMore }): UserSessionsPage => ({ sessions, hasMore }),
			),
		),
	)
}

const UserEventsPage = Schema.Struct({
	events: Schema.Array(Schema.Struct({ ...UserEventItem.fields, ...RepeatField })),
	hasMore: Schema.Boolean,
})
export type UserEventsPage = typeof UserEventsPage.Type

/** The Events tab past what the overview carries. */
export class ListUserEvents extends Query.InfiniteService<ListUserEvents>()("maple/ListUserEvents", {
	args: UserArgs,
	page: UserEventsPage,
	items: (page: UserEventsPage) => page.events,
	key: (row) => rowKey(eventKey(row), row.repeat ?? 0),
	cursor: Schema.Number,
	next: nextOffset<UserEventsPage>((page) => page.events.length),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer((args: UserArgs, offset: Option.Option<number>) =>
		warehouseRead(
			Effect.map(
				getUserEvents({ data: rowsData(args, offset) }),
				({ events, hasMore }): UserEventsPage => ({
					events: numberRepeats(events, eventKey),
					hasMore,
				}),
			),
		),
	)
}

const activityKey = (row: UserActivityItem): string =>
	rowKey(
		row.kind,
		row.atMs,
		row.service,
		row.title,
		row.detail,
		row.sessionId ?? "",
		row.traceId ?? "",
		row.issueId ?? "",
	)

const UserTimelinePage = Schema.Struct({
	/** The end this stretch was read to. */
	before: Schema.String,
	activity: Schema.Array(Schema.Struct({ ...UserActivityItem.fields, ...RepeatField })),
	olderThan: Schema.optionalKey(Schema.String),
})
export type UserTimelinePage = typeof UserTimelinePage.Type

/** The next stretch ends where this one stops being complete; one that did not move is the last. */
export const nextTimelineEnd = ({ before, olderThan }: UserTimelinePage): Option.Option<string> =>
	Option.filter(Option.fromUndefinedOr(olderThan), (end) => end !== before)

const UserTimelineArgs = Schema.Struct({
	...UserArgs.fields,
	/** Where the overview's own stretch stops being complete. */
	before: Schema.String,
})

/** The Activity timeline before the overview's. */
export class ListUserTimeline extends Query.InfiniteService<ListUserTimeline>()("maple/ListUserTimeline", {
	args: UserTimelineArgs,
	page: UserTimelinePage,
	items: (page: UserTimelinePage) => page.activity,
	key: (row) => rowKey(activityKey(row), row.repeat ?? 0),
	cursor: Schema.String,
	next: nextTimelineEnd,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(
		(args: typeof UserTimelineArgs.Type, cursor: Option.Option<string>) => {
			const before = Option.getOrElse(cursor, () => args.before)
			return warehouseRead(
				Effect.map(
					getUserActivity({ data: { ...userData(args), before } }),
					({ activity, olderThan }): UserTimelinePage => ({
						before,
						// The stretch's last rows may miss older neighbours; the next one reads them whole.
						activity: numberRepeats(completeRows(activity, olderThan), activityKey),
						...Option.match(Option.fromUndefinedOr(olderThan), {
							onNone: () => undefined,
							onSome: (olderThan) => ({ olderThan }),
						}),
					}),
				),
			)
		},
	)
}

/** `getUserCalendar`: the user's active days over the last year, read while Activity is open. */
export const UserCalendarData = Schema.Struct({
	days: Schema.Array(UserCalendarDay),
	indexed: Schema.Boolean,
})
export type UserCalendarData = typeof UserCalendarData.Type

export const userCalendarRead = (args: UserArgs) =>
	warehouseRead(
		Effect.map(getUserCalendar({ data: userData(args) }), (response): UserCalendarData => ({
			days: response.days,
			indexed: response.indexed,
		})),
	)

export class GetUserCalendar extends Query.Service<GetUserCalendar>()("maple/GetUserCalendar", {
	args: UserArgs,
	success: UserCalendarData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(userCalendarRead)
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

export const groupStatsRead = ({ groupId, startTime, endTime, namespaces }: GroupStatsArgs) =>
	warehouseRead(
		Effect.map(
			listUserGroups({ data: { startTime, endTime, namespaces, groups: [groupId] } }),
			(response): GroupStats => ({
				group: Option.getOrNull(Arr.findFirst(response.groups, (group) => group.groupId === groupId)),
			}),
		),
	)

/** The user's group card: org-wide under the pin, since a group spans namespaces. */
export class GetUserGroupStats extends Query.Service<GetUserGroupStats>()("maple/GetUserGroupStats", {
	args: GroupStatsArgs,
	success: GroupStats,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(groupStatsRead)
}

// --- analytics ----------------------------------------------------------------------------------

/** One UTC day: the users active that day, and in the 7 and 28 days ending on it. */
export const UsersActiveDay = Schema.Struct({
	/** `YYYY-MM-DD`. */
	day: Schema.String,
	daily: Schema.Number,
	weekly: Schema.Number,
	monthly: Schema.Number,
})
export type UsersActiveDay = typeof UsersActiveDay.Type

/** How many users were active on exactly `days` of the 28 days the window ends on. */
export const UsersEngagementBucket = Schema.Struct({ days: Schema.Number, users: Schema.Number })
export type UsersEngagementBucket = typeof UsersEngagementBucket.Type

/** The analytics view's activity read: a day series and the engagement spread. */
export const UsersActivityData = Schema.Struct({
	days: Schema.Array(UsersActiveDay),
	engagement: Schema.Array(UsersEngagementBucket),
	/**
	 * The share of the org's users the counts were read from, 1 when every user was counted. An org
	 * with millions of users is counted from a fixed share, and every panel reads the same one.
	 */
	sampleRate: Schema.Number,
})
export type UsersActivityData = typeof UsersActivityData.Type

/** What an analytics read is narrowed to: the window, the namespaces in effect and the picked services. */
const ScopedFields = { ...WindowFields, services: Schema.Array(Schema.String) }

export const UsersActivityArgs = Schema.Struct(ScopedFields)
export type UsersActivityArgs = typeof UsersActivityArgs.Type

/** The scope as the request spells it: the window, the namespaces in effect and the picked services. */
const scopeData = ({ startTime, endTime, namespaces, services }: UsersActivityArgs) => ({
	startTime,
	endTime,
	namespaces,
	services,
})

export const usersActivityRead = (args: UsersActivityArgs) =>
	warehouseRead(
		Effect.map(getUsersActivity({ data: scopeData(args) }), (response): UsersActivityData => ({
			days: response.days,
			engagement: response.engagement,
			sampleRate: response.sampleRate ?? 1,
		})),
	)

export class GetUsersActivity extends Query.Service<GetUsersActivity>()("maple/GetUsersActivity", {
	args: UsersActivityArgs,
	success: UsersActivityData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(usersActivityRead)
}

export const RetentionInterval = Schema.Literals(["day", "week", "month"])
export type RetentionInterval = typeof RetentionInterval.Type

/** One cohort: the users first seen in its interval, and how many were back in each one after. */
export const UsersRetentionCohort = Schema.Struct({
	/** The interval's first day, `YYYY-MM-DD` (UTC; a week starts on Monday). */
	cohort: Schema.String,
	size: Schema.Number,
	/** Period 1 first; only the periods that have started. */
	retained: Schema.Array(Schema.Number),
})
export type UsersRetentionCohort = typeof UsersRetentionCohort.Type

export const UsersRetentionData = Schema.Struct({
	interval: RetentionInterval,
	cohorts: Schema.Array(UsersRetentionCohort),
})
export type UsersRetentionData = typeof UsersRetentionData.Type

export const UsersRetentionArgs = Schema.Struct({ ...ScopedFields, interval: RetentionInterval })
export type UsersRetentionArgs = typeof UsersRetentionArgs.Type

export const usersRetentionRead = (args: UsersRetentionArgs) =>
	warehouseRead(
		Effect.map(
			getUsersRetention({ data: { ...scopeData(args), interval: args.interval } }),
			(response): UsersRetentionData => ({ interval: response.interval, cohorts: response.cohorts }),
		),
	)

export class GetUsersRetention extends Query.Service<GetUsersRetention>()("maple/GetUsersRetention", {
	args: UsersRetentionArgs,
	success: UsersRetentionData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(usersRetentionRead)
}

/** One day, Monday week or month: its active users by what they were the bucket before, and who left. */
export const UsersLifecycleBucket = Schema.Struct({
	/** The bucket's first day, `YYYY-MM-DD` (UTC). */
	bucket: Schema.String,
	/** First seen in this bucket. */
	newUsers: Schema.Number,
	/** Active in this bucket, away the one before, seen earlier. */
	reactivated: Schema.Number,
	/** Active in this bucket and the one before. */
	retained: Schema.Number,
	/** Active the bucket before and not in this one, by what they were then. */
	churnedNew: Schema.Number,
	churnedReactivated: Schema.Number,
	churnedRetained: Schema.Number,
})
export type UsersLifecycleBucket = typeof UsersLifecycleBucket.Type

export const UsersLifecycleData = Schema.Struct({
	interval: RetentionInterval,
	buckets: Schema.Array(UsersLifecycleBucket),
})
export type UsersLifecycleData = typeof UsersLifecycleData.Type

export const UsersLifecycleArgs = Schema.Struct({ ...ScopedFields, interval: RetentionInterval })
export type UsersLifecycleArgs = typeof UsersLifecycleArgs.Type

export const usersLifecycleRead = (args: UsersLifecycleArgs) =>
	warehouseRead(
		Effect.map(
			getUsersLifecycle({ data: { ...scopeData(args), interval: args.interval } }),
			(response): UsersLifecycleData => ({ interval: response.interval, buckets: response.buckets }),
		),
	)

export class GetUsersLifecycle extends Query.Service<GetUsersLifecycle>()("maple/GetUsersLifecycle", {
	args: UsersLifecycleArgs,
	success: UsersLifecycleData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(usersLifecycleRead)
}

/** One service users reached in the window, the namespace it runs in and how many users it saw. */
export const UsersScopeService = Schema.Struct({
	name: Schema.String,
	namespace: Schema.String,
	count: Schema.Number,
})
export type UsersScopeService = typeof UsersScopeService.Type

/** The analytics rail's picks: the namespaces and services with active users, most users first. */
export const UsersScopesData = Schema.Struct({
	namespaces: Schema.Array(FacetItem),
	services: Schema.Array(UsersScopeService),
})
export type UsersScopesData = typeof UsersScopesData.Type

export const usersScopesRead = (args: FacetsArgs) =>
	warehouseRead(
		Effect.map(getUsersScopes({ data: dataOf(args) }), (response): UsersScopesData => ({
			namespaces: response.namespaces,
			services: response.services,
		})),
	)

export class GetUsersScopes extends Query.Service<GetUsersScopes>()("maple/GetUsersScopes", {
	args: FacetsArgs,
	success: UsersScopesData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [UsersTag],
}) {
	static readonly layer = this.toLayer(usersScopesRead)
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
