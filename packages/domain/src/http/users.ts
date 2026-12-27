import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Schema, SchemaGetter } from "effect"
import { McpClientKind, McpSessionSource } from "./mcp"
import { ErrorIssueId, ServiceNamespace } from "@maple/primitives"
import { ErrorPersistenceError, WorkflowState } from "./errors"
import { AttributeFilter, TinybirdDateTime } from "../query-engine"
import { AuditedRead } from "./audit-log"
import { SessionAuthorization } from "./current-tenant"
import { warehouseReadHttpErrors } from "./warehouse"
import { EndpointAccess, requires } from "./endpoint-access"

// End users endpoint schemas (`/users`): the people Maple's customers identified with `identify()`
// or a `user.id` span attribute, read by `ch/queries/users.ts` and `user-activity.ts`. Times are
// epoch milliseconds.

const searchText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
const groupId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))

const windowFields = {
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	/** The namespaces in effect: the org pin, else the rail's picks. Empty or absent is every one. */
	namespaces: Schema.optionalKey(Schema.Array(ServiceNamespace).check(Schema.isMaxLength(50))),
}

/** A signal Maple holds for a user. */
export const UserSignalKind = Schema.Literals(["replay", "events", "mcp", "traces", "logs"])
export type UserSignalKind = typeof UserSignalKind.Type

/** Where a user's requests came from: a browser, a native mobile app, an MCP client, or anything else. */
export const UserChannelKind = Schema.Literals(["web", "mobile", "api", "mcp"])
export type UserChannelKind = typeof UserChannelKind.Type

export const UserChannel = Schema.Struct({
	channel: UserChannelKind,
	requests: Schema.Number,
})
export type UserChannel = typeof UserChannel.Type

export const UserListItem = Schema.Struct({
	userId: Schema.String,
	name: Schema.NullOr(Schema.String),
	email: Schema.NullOr(Schema.String),
	groupId: Schema.NullOr(Schema.String),
	/** The group's latest `identify({ groupName })`, `null` when no replay named it. */
	groupName: Schema.NullOr(Schema.String),
	namespaces: Schema.Array(Schema.String),
	firstSeenMs: Schema.Number,
	lastSeenMs: Schema.Number,
	sessions: Schema.Number,
	/** Errors the browser SDK recorded in the user's sessions, plus their failed requests. */
	errors: Schema.Number,
	/** Entry-point requests carrying the user's id; MCP tool calls where the span rollup is absent. */
	requests: Schema.Number,
	/** The user's busiest route, `null` without requests or where the read left it out (the directory). */
	topRoute: Schema.NullOr(Schema.String),
	/** Requests in 7 equal slices of the window, oldest first; empty without the span rollup. */
	activity: Schema.Array(Schema.Number),
	signals: Schema.Array(UserSignalKind),
	/**
	 * The user's classified requests per channel, most first, channels without any left out. Empty
	 * when none was classified (rollup hours before migration 0058, or a rollup without it); without
	 * the rollup, only MCP tool calls.
	 */
	channels: Schema.Array(UserChannel),
})
export type UserListItem = typeof UserListItem.Type

/** The longest end-user id the API and the `/users/<id>` route accept. */
export const END_USER_ID_MAX_LENGTH = 512

/** An end user's id as the SDK sent it: opaque, matched exactly. */
export const EndUserId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(END_USER_ID_MAX_LENGTH),
)

/**
 * A keyset position in the directory: the `(lastSeen, userId)` of a page's last row. `lastSeen` is
 * the warehouse's exact `toString` (up to 9 fraction digits), so ties at the boundary are not lost.
 */
export const UsersListKeyset = Schema.Struct({
	lastSeen: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,9})?$/u)),
	userId: EndUserId,
})
export type UsersListKeyset = typeof UsersListKeyset.Type

/** A {@link UsersListKeyset} as one opaque token (base64url JSON), for the MCP tool's `cursor`. */
export const UsersListCursor = Schema.String.pipe(
	Schema.decodeTo(Schema.String, {
		decode: SchemaGetter.decodeBase64UrlString(),
		encode: SchemaGetter.encodeBase64Url(),
	}),
	Schema.decodeTo(Schema.fromJsonString(UsersListKeyset)),
).annotate({ identifier: "@maple/UsersListCursor", title: "Users List Cursor" })

/** `hasErrors` / `hasReplay` only narrow: `true` keeps the users with one, absent keeps everyone. */
export class UsersListRequest extends Schema.Class<UsersListRequest>("UsersListRequest")({
	...windowFields,
	search: Schema.optionalKey(searchText),
	hasErrors: Schema.optionalKey(Schema.Literal(true)),
	hasReplay: Schema.optionalKey(Schema.Literal(true)),
	groups: Schema.optionalKey(Schema.Array(groupId).check(Schema.isMaxLength(50))),
	/** Only users whose user properties (`identify()` traits, `set` writes) match every filter. */
	userPropertyFilters: Schema.optionalKey(Schema.Array(AttributeFilter).check(Schema.isMaxLength(20))),
	limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
	/** Only the users ordered after this position, for the public API's keyset cursor. */
	after: Schema.optionalKey(UsersListKeyset),
}) {}

export class UsersListResponse extends Schema.Class<UsersListResponse>("UsersListResponse")({
	users: Schema.Array(UserListItem),
	/** The position after the last user, present only when another page exists. */
	next: Schema.optionalKey(UsersListKeyset),
}) {}

/** The directory grouped: the same filters as {@link UsersListRequest}, one row per group. */
export class UsersGroupsRequest extends Schema.Class<UsersGroupsRequest>("UsersGroupsRequest")({
	...windowFields,
	search: Schema.optionalKey(searchText),
	hasErrors: Schema.optionalKey(Schema.Literal(true)),
	hasReplay: Schema.optionalKey(Schema.Literal(true)),
	groups: Schema.optionalKey(Schema.Array(groupId).check(Schema.isMaxLength(50))),
	/** Only users whose user properties (`identify()` traits, `set` writes) match every filter. */
	userPropertyFilters: Schema.optionalKey(Schema.Array(AttributeFilter).check(Schema.isMaxLength(20))),
}) {}

/**
 * One group's users over the window. A user in two groups counts in both; their requests and
 * errors count in full toward each group, since spans carry no group of their own.
 */
export const UsersGroupItem = Schema.Struct({
	/** `null` is the users no SDK put in a group. */
	groupId: Schema.NullOr(Schema.String),
	groupName: Schema.NullOr(Schema.String),
	users: Schema.Number,
	/** Users with any signal in the 24 hours before the request. */
	activeToday: Schema.Number,
	withErrors: Schema.Number,
	withReplay: Schema.Number,
	sessions: Schema.Number,
	errors: Schema.Number,
	requests: Schema.Number,
	firstSeenMs: Schema.Number,
	lastSeenMs: Schema.Number,
})
export type UsersGroupItem = typeof UsersGroupItem.Type

export class UsersGroupsResponse extends Schema.Class<UsersGroupsResponse>("UsersGroupsResponse")({
	/** The most users first; the ungrouped row, when present, last. */
	groups: Schema.Array(UsersGroupItem),
	/** More groups exist than the read returns. */
	truncated: Schema.Boolean,
}) {}

const FacetOption = Schema.Struct({ name: Schema.String, count: Schema.Number })

/** A group in the rail: `name` is its id (what the filter sends), `label` its name when known. */
export const UsersGroupOption = Schema.Struct({
	name: Schema.String,
	label: Schema.NullOr(Schema.String),
	count: Schema.Number,
})
export type UsersGroupOption = typeof UsersGroupOption.Type

/** `namespaces` is the org pin only: the rail's picks never change the facets. */
export class UsersFacetsRequest extends Schema.Class<UsersFacetsRequest>("UsersFacetsRequest")({
	...windowFields,
}) {}

export class UsersFacetsResponse extends Schema.Class<UsersFacetsResponse>("UsersFacetsResponse")({
	/** Users per namespace over every namespace; empty under a pin. */
	namespaces: Schema.Array(FacetOption),
	groups: Schema.Array(UsersGroupOption),
	withErrors: Schema.Number,
	withReplay: Schema.Number,
	identified: Schema.Number,
	/** Users with any signal in the 24 hours before the request. */
	activeToday: Schema.Number,
	/** Visitors in the window that never carried a user id. */
	anonymousVisitors: Schema.Number,
}) {}

export class UserDetailRequest extends Schema.Class<UserDetailRequest>("UserDetailRequest")({
	...windowFields,
	userId: EndUserId,
}) {}

/** A stretch of the timeline: `before` is the previous one's `olderThan`, absent for the newest. */
export class UserActivityRequest extends Schema.Class<UserActivityRequest>("UserActivityRequest")({
	...windowFields,
	userId: EndUserId,
	before: Schema.optionalKey(TinybirdDateTime),
}) {}

/** The deepest offset a user's rows page to. */
export const USER_ROWS_MAX_OFFSET = 5_000

/** One page of a user's rows, newest first: `offset` rows in, absent for the first page. */
export class UserRowsRequest extends Schema.Class<UserRowsRequest>("UserRowsRequest")({
	...windowFields,
	userId: EndUserId,
	offset: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: USER_ROWS_MAX_OFFSET })),
	),
}) {}

export const UserService = Schema.Struct({
	service: Schema.String,
	/** `''` when the service map does not know the service. */
	namespace: Schema.String,
	/** Sessions, events, requests and log lines from the service. */
	signals: Schema.Number,
})
export type UserService = typeof UserService.Type

const UserDevice = Schema.Struct({ browser: Schema.String, os: Schema.String, sessions: Schema.Number })

/**
 * A user's identity and totals. The request numbers read `user_activity_hourly`, the issue numbers
 * `error_events.UserId`; each is `null` where a cluster lacks it (never a fake zero).
 */
export const UserProfileItem = Schema.Struct({
	userId: Schema.String,
	name: Schema.NullOr(Schema.String),
	email: Schema.NullOr(Schema.String),
	groupId: Schema.NullOr(Schema.String),
	/** The group's name from the same session as `groupId`. */
	groupName: Schema.NullOr(Schema.String),
	/** `identify()` traits from the latest session. */
	traits: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String })),
	/** Browser visitor ids linked to the user before sign-in. */
	visitorIds: Schema.Array(Schema.String),
	firstSeenMs: Schema.Number,
	lastSeenMs: Schema.Number,
	sessions: Schema.Number,
	recordedMs: Schema.Number,
	/** Errors the browser SDK recorded in the user's sessions. */
	replayErrors: Schema.Number,
	events: Schema.Number,
	distinctEvents: Schema.Number,
	mcpRequests: Schema.Number,
	mcpCalls: Schema.Number,
	devices: Schema.Array(UserDevice),
	/** The country of the sessions (ISO code), when the gateway knew it. */
	country: Schema.NullOr(Schema.String),
	services: Schema.Array(UserService),
	signals: Schema.Array(UserSignalKind),
	/** Entry-point requests. */
	requests: Schema.NullOr(Schema.Number),
	/** Failed requests over requests, 0 to 1; `null` without requests. */
	failedRate: Schema.NullOr(Schema.Number),
	/** p95 request latency; `null` without requests. */
	p95Ms: Schema.NullOr(Schema.Number),
	/** Distinct traces the user's spans belong to. */
	traces: Schema.NullOr(Schema.Number),
	logs: Schema.NullOr(Schema.Number),
	/** Distinct issues the user hit. */
	issues: Schema.NullOr(Schema.Number),
	/** Error occurrences that named the user, across those issues. */
	issueHits: Schema.NullOr(Schema.Number),
	/** The busiest route, `null` without requests. */
	topRoute: Schema.NullOr(Schema.String),
	/** Requests in 7 equal slices of the window, oldest first. */
	activity: Schema.Array(Schema.Number),
})
export type UserProfileItem = typeof UserProfileItem.Type

export class UserProfileResponse extends Schema.Class<UserProfileResponse>("UserProfileResponse")({
	/** `null` when no signal in the window and scope carries the user. */
	profile: Schema.NullOr(UserProfileItem),
}) {}

export const UserSessionItem = Schema.Struct({
	sessionId: Schema.String,
	service: Schema.String,
	startedMs: Schema.Number,
	durationMs: Schema.Number,
	pages: Schema.Number,
	errors: Schema.Number,
	entryPath: Schema.String,
	/** `"Chrome · macOS"`, `''` when the SDK sent neither. */
	device: Schema.String,
	browser: Schema.String,
	os: Schema.String,
	/** ISO code, `''` when the gateway did not know it. */
	country: Schema.String,
	clicks: Schema.Number,
	/** A replay was recorded, not only the session's events. */
	isRecorded: Schema.Boolean,
	/** The replay's own `active` or `ended`; a killed tab stays `active`, so read it with the heartbeat. */
	status: Schema.String,
	lastActivityMs: Schema.Number,
})
export type UserSessionItem = typeof UserSessionItem.Type

export const UserEventItem = Schema.Struct({
	atMs: Schema.Number,
	name: Schema.String,
	/** `browser`, `server`, `mobile` or `trace`. */
	source: Schema.String,
	service: Schema.String,
	/** The page path, else the first properties as `key=value`. */
	detail: Schema.String,
	/** `''` for an event sent without a page. */
	pagePath: Schema.String,
	host: Schema.String,
	/** The event's properties, capped, in the order the SDK sent them. */
	properties: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String })),
	/** `''` outside a browser session. */
	sessionId: Schema.String,
	/** `false` when the session is known to have no replay, so its page has nothing to play. */
	isRecorded: Schema.Boolean,
	/** `''` outside a trace. */
	traceId: Schema.String,
})
export type UserEventItem = typeof UserEventItem.Type

/** One MCP session of the user on one server: issued by the server, or split from its requests. */
export const UserMcpSessionItem = Schema.Struct({
	service: Schema.String,
	sessionId: Schema.String,
	source: McpSessionSource,
	client: Schema.String,
	kind: McpClientKind,
	requests: Schema.Number,
	calls: Schema.Number,
	errors: Schema.Number,
	tools: Schema.Number,
	firstSeenMs: Schema.Number,
	lastSeenMs: Schema.Number,
})
export type UserMcpSessionItem = typeof UserMcpSessionItem.Type

export const UserActivityKind = Schema.Literals(["session", "event", "mcp", "error", "request", "log"])
export type UserActivityKind = typeof UserActivityKind.Type

export const UserActivityItem = Schema.Struct({
	kind: UserActivityKind,
	atMs: Schema.Number,
	service: Schema.String,
	title: Schema.String,
	detail: Schema.String,
	tone: Schema.Literals(["crit", "warn", "neutral"]),
	/** The replay or MCP session the row opens; `null` for a row with no page. */
	sessionId: Schema.NullOr(Schema.String),
	/** The trace a request or log row opens; `null` when it has none. */
	traceId: Schema.NullOr(Schema.String),
	/** The issue an error row opens; `null` for other rows and errors not yet an issue. */
	issueId: Schema.NullOr(ErrorIssueId),
})
export type UserActivityItem = typeof UserActivityItem.Type

/** The newest MCP sessions one user page reads; a user with this many may have more. */
export const USER_MCP_SESSIONS_LIMIT = 100

export class UserActivityResponse extends Schema.Class<UserActivityResponse>("UserActivityResponse")({
	sessions: Schema.Array(UserSessionItem),
	events: Schema.Array(UserEventItem),
	mcpSessions: Schema.Array(UserMcpSessionItem),
	/** Sessions, events, MCP sessions, failed or slow requests and warnings merged, the latest first, capped. */
	activity: Schema.Array(UserActivityItem),
	/** Older rows exist: the `before` that reads them, absent once the timeline is complete. */
	olderThan: Schema.optionalKey(TinybirdDateTime),
}) {}

export class UserSessionsResponse extends Schema.Class<UserSessionsResponse>("UserSessionsResponse")({
	sessions: Schema.Array(UserSessionItem),
	hasMore: Schema.Boolean,
}) {}

export class UserEventsResponse extends Schema.Class<UserEventsResponse>("UserEventsResponse")({
	events: Schema.Array(UserEventItem),
	hasMore: Schema.Boolean,
}) {}

/** One request of the user: an entry-point span (Server/Consumer or a root). */
export const UserTraceItem = Schema.Struct({
	traceId: Schema.String,
	spanId: Schema.String,
	atMs: Schema.Number,
	/** The entry span's name, e.g. `GET /checkout`. */
	spanName: Schema.String,
	service: Schema.String,
	durationMs: Schema.Number,
	/** `Ok`, `Error` or `Unset`. */
	status: Schema.String,
	isRoot: Schema.Boolean,
	/** The OTel span kind, `Client` for a request a browser or app sent. */
	spanKind: Schema.String,
	/** The HTTP attributes that name the request, only those the span carried. */
	attributes: Schema.Record(Schema.String, Schema.String),
})
export type UserTraceItem = typeof UserTraceItem.Type

/** One endpoint the user called: their entry spans of one service, method and route, summed. */
export const UserOperationItem = Schema.Struct({
	service: Schema.String,
	/** The display span name, e.g. `GET /checkout`. */
	spanName: Schema.String,
	/** `GET`, `''` for a span that is not HTTP. */
	method: Schema.String,
	/** The host an outgoing request called, else `''`. */
	host: Schema.String,
	/** `http.route`, else `url.template`, else the path with its ids as `:id`; `''` when none is known. */
	route: Schema.String,
	requests: Schema.Number,
	errors: Schema.Number,
	p50Ms: Schema.Number,
	p95Ms: Schema.Number,
	lastSeenMs: Schema.Number,
})
export type UserOperationItem = typeof UserOperationItem.Type

export class UserTracesResponse extends Schema.Class<UserTracesResponse>("UserTracesResponse")({
	/** The latest first, capped. */
	traces: Schema.Array(UserTraceItem),
	/** The busiest operations first, capped; only on the first page. */
	operations: Schema.Array(UserOperationItem),
	/** Set when the user sends too much to total the whole window: the operations count from here on. */
	operationsSinceMs: Schema.optionalKey(Schema.Number),
	hasMore: Schema.Boolean,
}) {}

export const UserLogItem = Schema.Struct({
	atMs: Schema.Number,
	/** The SDK's severity text, else the OTel level of its number. */
	severity: Schema.String,
	service: Schema.String,
	body: Schema.String,
	/** `''` for a log outside a trace. */
	traceId: Schema.String,
	spanId: Schema.String,
})
export type UserLogItem = typeof UserLogItem.Type

export class UserLogsResponse extends Schema.Class<UserLogsResponse>("UserLogsResponse")({
	/** The latest first, capped. */
	logs: Schema.Array(UserLogItem),
	hasMore: Schema.Boolean,
}) {}

/**
 * One issue the user hit, by the issue its fingerprint lands on (an alias first, as the errors
 * tick routes it). `issueId` and `status` are `null` for a fingerprint not yet promoted to one.
 */
export const UserIssueItem = Schema.Struct({
	issueId: Schema.NullOr(ErrorIssueId),
	/** The issue's own fingerprint, else the warehouse's. */
	fingerprintHash: Schema.String,
	type: Schema.String,
	message: Schema.String,
	service: Schema.String,
	/** Occurrences that named this user. */
	hits: Schema.Number,
	firstSeenMs: Schema.Number,
	lastSeenMs: Schema.Number,
	status: Schema.NullOr(WorkflowState),
})
export type UserIssueItem = typeof UserIssueItem.Type

/**
 * A namespace scope matches issues by service name: the services the user's rollup rows put in it.
 * A cluster without `user_activity_hourly` reads them unscoped.
 */
export class UserIssuesResponse extends Schema.Class<UserIssuesResponse>("UserIssuesResponse")({
	/** Most hits first, capped. */
	issues: Schema.Array(UserIssueItem),
	/** `false` on a cluster whose `error_events` predates `UserId`: no errors can name a user. */
	attributed: Schema.Boolean,
}) {}

/** The user page's first paint: profile, activity and issues, over one scope and one issues read. */
export class UserOverviewResponse extends Schema.Class<UserOverviewResponse>("UserOverviewResponse")({
	/** `null` when no signal in the window and scope carries the user. */
	profile: Schema.NullOr(UserProfileItem),
	activity: UserActivityResponse,
	issues: UserIssuesResponse,
}) {}

/** One UTC day the user was active, for the activity calendar. */
export const UserCalendarDay = Schema.Struct({
	/** `YYYY-MM-DD` (UTC). */
	day: Schema.String,
	requests: Schema.Number,
	failedRequests: Schema.Number,
	errorLogs: Schema.Number,
	sessions: Schema.Number,
	events: Schema.Number,
})
export type UserCalendarDay = typeof UserCalendarDay.Type

/** The activity calendar's days over the request's window, from `user_activity_daily` and product events. */
export class UserCalendarResponse extends Schema.Class<UserCalendarResponse>("UserCalendarResponse")({
	/** Only days with activity, oldest first. */
	days: Schema.Array(UserCalendarDay),
	/** `false` on a cluster without `user_activity_daily` (migration 0070): requests and sessions are absent. */
	indexed: Schema.Boolean,
}) {}

// --- analytics (`/users?view=analytics`) ----------------------------------------------------------

const serviceName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255))

const analyticsFields = {
	...windowFields,
	/** The picked services, under the namespaces in effect. Empty or absent is every one. */
	services: Schema.optionalKey(Schema.Array(serviceName).check(Schema.isMaxLength(50))),
}

/** A day, a Monday week or a calendar month, in UTC. */
export const UsersAnalyticsInterval = Schema.Literals(["day", "week", "month"])
export type UsersAnalyticsInterval = typeof UsersAnalyticsInterval.Type

export class UsersAnalyticsRequest extends Schema.Class<UsersAnalyticsRequest>("UsersAnalyticsRequest")({
	...analyticsFields,
}) {}

export class UsersAnalyticsIntervalRequest extends Schema.Class<UsersAnalyticsIntervalRequest>(
	"UsersAnalyticsIntervalRequest",
)({
	...analyticsFields,
	interval: UsersAnalyticsInterval,
}) {}

/** One UTC day: the users active that day, and in the 7 and 28 days ending on it. */
export const UsersActiveDay = Schema.Struct({
	/** `YYYY-MM-DD` (UTC). */
	day: Schema.String,
	daily: Schema.Number,
	weekly: Schema.Number,
	monthly: Schema.Number,
})
export type UsersActiveDay = typeof UsersActiveDay.Type

/** How many users were active on exactly `days` of the 28 days the window ends on. */
export const UsersEngagementBucket = Schema.Struct({ days: Schema.Number, users: Schema.Number })
export type UsersEngagementBucket = typeof UsersEngagementBucket.Type

/**
 * The share of the org's users a read counted, when it read fewer than all of them: an org with
 * millions of users is counted from a fixed share, and every count is scaled up from it. Absent
 * when every user was counted.
 */
const sampleRate = Schema.optionalKey(Schema.Number)

export class UsersActivitySeriesResponse extends Schema.Class<UsersActivitySeriesResponse>(
	"UsersActivitySeriesResponse",
)({
	/** Every day of the window, oldest first; a day nobody was active on reads zero. */
	days: Schema.Array(UsersActiveDay),
	/** Only the day counts some user has, fewest days first. */
	engagement: Schema.Array(UsersEngagementBucket),
	sampleRate,
}) {}

/** One bucket: its active users by what they were the bucket before, and who left. */
export const UsersLifecycleBucket = Schema.Struct({
	/** The bucket's first day, `YYYY-MM-DD` (UTC). */
	bucket: Schema.String,
	/** First ever seen in this bucket. */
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

export class UsersLifecycleResponse extends Schema.Class<UsersLifecycleResponse>("UsersLifecycleResponse")({
	interval: UsersAnalyticsInterval,
	/** Every bucket the window touches, oldest first. */
	buckets: Schema.Array(UsersLifecycleBucket),
	sampleRate,
}) {}

/** One cohort: the users first ever seen in its interval, and how many were back in each one after. */
export const UsersRetentionCohort = Schema.Struct({
	/** The interval's first day, `YYYY-MM-DD` (UTC). */
	cohort: Schema.String,
	size: Schema.Number,
	/** Period 1 first; only the periods that have started. */
	retained: Schema.Array(Schema.Number),
})
export type UsersRetentionCohort = typeof UsersRetentionCohort.Type

export class UsersRetentionResponse extends Schema.Class<UsersRetentionResponse>("UsersRetentionResponse")({
	interval: UsersAnalyticsInterval,
	/** Every interval the window touches, oldest first; one nobody was first seen in has size 0. */
	cohorts: Schema.Array(UsersRetentionCohort),
	sampleRate,
}) {}

/** One service users were active in, the namespace it runs in and how many users it saw. */
export const UsersScopeService = Schema.Struct({
	name: Schema.String,
	/** Empty when the service names no namespace. */
	namespace: Schema.String,
	count: Schema.Number,
})
export type UsersScopeService = typeof UsersScopeService.Type

/** The analytics rail's picks, most users first. `namespaces` on the request is the org pin only. */
export class UsersScopesResponse extends Schema.Class<UsersScopesResponse>("UsersScopesResponse")({
	namespaces: Schema.Array(FacetOption),
	services: Schema.Array(UsersScopeService),
	sampleRate,
}) {}

export class UsersInternalApiGroup extends HttpApiGroup.make("usersInternal")
	.add(
		HttpApiEndpoint.post("list", "/list", {
			payload: UsersListRequest,
			success: UsersListResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("groups", "/groups", {
			payload: UsersGroupsRequest,
			success: UsersGroupsResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("facets", "/facets", {
			payload: UsersFacetsRequest,
			success: UsersFacetsResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("profile", "/profile", {
			payload: UserDetailRequest,
			success: UserProfileResponse,
			// The issue reads resolve fingerprints to issues in Postgres.
			error: [...warehouseReadHttpErrors, ErrorPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.post("activity", "/activity", {
			payload: UserActivityRequest,
			success: UserActivityResponse,
			// The issue reads resolve fingerprints to issues in Postgres.
			error: [...warehouseReadHttpErrors, ErrorPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.post("overview", "/overview", {
			payload: UserDetailRequest,
			success: UserOverviewResponse,
			// The issue reads resolve fingerprints to issues in Postgres.
			error: [...warehouseReadHttpErrors, ErrorPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.post("sessions", "/sessions", {
			payload: UserRowsRequest,
			success: UserSessionsResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("events", "/events", {
			payload: UserRowsRequest,
			success: UserEventsResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("traces", "/traces", {
			payload: UserRowsRequest,
			success: UserTracesResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("logs", "/logs", {
			payload: UserRowsRequest,
			success: UserLogsResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("issues", "/issues", {
			payload: UserDetailRequest,
			success: UserIssuesResponse,
			// The issue reads resolve fingerprints to issues in Postgres.
			error: [...warehouseReadHttpErrors, ErrorPersistenceError],
		}),
	)
	.add(
		HttpApiEndpoint.post("calendar", "/calendar", {
			payload: UserDetailRequest,
			success: UserCalendarResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("analyticsActivity", "/analytics/activity", {
			payload: UsersAnalyticsRequest,
			success: UsersActivitySeriesResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("analyticsLifecycle", "/analytics/lifecycle", {
			payload: UsersAnalyticsIntervalRequest,
			success: UsersLifecycleResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("analyticsRetention", "/analytics/retention", {
			payload: UsersAnalyticsIntervalRequest,
			success: UsersRetentionResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("analyticsScopes", "/analytics/scopes", {
			payload: UsersFacetsRequest,
			success: UsersScopesResponse,
			error: warehouseReadHttpErrors,
		}),
	)
	.prefix("/internal/users")
	.middleware(SessionAuthorization)
	// Every endpoint here only reads, so an analyst may call it.
	.annotate(EndpointAccess, requires("telemetry:read"))
	.annotate(AuditedRead, "telemetry.read") {}
