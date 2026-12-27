// End users (`/users`): one row per user id, from replays, product events, MCP server spans and
// `user_activity_hourly`. Replays and events carry only a service name (browser events not even
// that), so the caller resolves the namespace scope to services.

import * as T from "@maple-dev/effect-orm/clickhouse"
import * as CH from "@maple-dev/effect-orm/expr"
import {
	from,
	fromQuery,
	fromUnion,
	inSubquery,
	param,
	unionAll,
	type ColumnAccessor,
} from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { exactDateTime64, orgIdParam } from "../tables"
import {
	method as mcpMethod,
	userId as mcpUserId,
	userIdIn as mcpUserIdIn,
	userIdIs as mcpUserIdIs,
} from "./mcp"
import { utcHourFloor } from "./query-helpers"
import { serviceOverviewWindows } from "./services"
import { Number as Num, Array as Arr, type DateTime, Option } from "effect"
import type { AttributeFilter } from "@maple/domain/query-engine"
import { propertyFilterCondition } from "./person-properties"

/** Where the users' signals may come from. */
export interface UsersScope {
	/** The namespaces in effect (the org pin, else the rail's picks); empty is every namespace. */
	readonly namespaces: ReadonlyArray<string>
	/** The services that emitted under a scoped namespace: the scope of replays and events. */
	readonly services: ReadonlyArray<string>
	/** Each service's namespace, labelling replay and event rows. */
	readonly serviceNamespaces: ReadonlyArray<readonly [service: string, namespace: string]>
	/** Services answering MCP requests; MCP spans are only read from these (an unscoped scan times out). */
	readonly mcpServices: ReadonlyArray<string>
	/** Read `user_activity_hourly` (spans and logs with `user.id`); off on a cluster without migration 0056. */
	readonly activityRollup?: boolean
	/** Read the rollup's request channel counts (migration 0058); only the directory list asks. */
	readonly requestChannels?: boolean
	/** Read the rollup's latest `user.name` / `user.email` (migration 0065). */
	readonly activityIdentity?: boolean
}

/** The directory's filters, applied per user after every source is merged. */
export interface UsersListFilter {
	/** Case-insensitive substring of the user id, name or email. */
	readonly search?: string
	/** Users the search matched outside this query: MCP users whose spans carry a matching name or email. */
	readonly searchUserIds?: ReadonlyArray<string>
	readonly hasErrors?: boolean
	readonly hasReplay?: boolean
	readonly groups?: ReadonlyArray<string>
	/** Only users whose user properties (`person_properties`) match every filter. */
	readonly userProperties?: ReadonlyArray<AttributeFilter>
	/**
	 * Keyset: only users ordered after this `(lastSeen, userId)`. `lastSeen` is a row's exact
	 * `lastSeenKey` (`toString` of the DateTime64(9)), so the tie branch matches it.
	 */
	readonly after?: { readonly lastSeen: string; readonly userId: string }
}

/**
 * Case-insensitive substring match. Not `ILIKE`: an `OR` of LIKEs over aggregates in HAVING trips
 * `optimize_or_like_chain` (on by default since ClickHouse 26.x) into a LOGICAL_ERROR.
 */
const containsText = (value: CH.Expr<string>, search: string) =>
	CH.compileTypedFnCall("positionCaseInsensitiveUTF8", T.uint64.schema, value, CH.lit(search)).gt(0)

/** Any non-empty value in the group, `''` when none. */
const nonEmpty = (value: CH.Expr<string>) => CH.anyIf(value, value.neq(""))

/**
 * The value from the latest row that has one, `''` when none: empty values rank at the epoch. The
 * list and the profile then agree on a user who changed name, email or group.
 */
const latestNonEmpty = <A>(value: CH.Expr<string>, at: CH.Expr<A>) => latestPaired(value, value, at)

/** `value` from the latest row whose `key` is non-empty: a group's name from the session its id came from. */
const latestPaired = <A>(value: CH.Expr<string>, key: CH.Expr<string>, at: CH.Expr<A>) =>
	CH.argMax(value, CH.if_(key.neq(""), epochSeconds(at), CH.lit(0)))

const epochSeconds = <A>(at: CH.Expr<A>) => CH.compileTypedFnCall("toFloat64", T.float64.schema, at)

/**
 * When a source last carried a non-empty `value` (epoch seconds, 0 for never), so the merge across
 * sources picks the newest value itself, not the newest source.
 */
const seenAt = <A>(value: CH.Expr<string>, at: CH.Expr<A>) =>
	CH.compileTypedFnCall("toFloat64", T.float64.schema, CH.maxIf(epochSeconds(at), value.neq("")))

const neverSeen = () => CH.compileTypedFnCall("toFloat64", T.float64.schema, CH.lit(0))

const zero = () => CH.toUInt64(CH.lit(0))

/** A service's namespace from the caller's map, `fallback` (default `''`) for a service it does not know. */
const namespaceOf = (
	service: CH.Expr<string>,
	scope: UsersScope,
	fallback: CH.Expr<string> = CH.lit(""),
): CH.Expr<string> =>
	scope.serviceNamespaces.length === 0
		? fallback
		: CH.compileTypedFnCall(
				"transform",
				T.string.schema,
				service,
				CH.arrayOf(...Arr.map(scope.serviceNamespaces, ([service]) => CH.lit(service))),
				CH.arrayOf(...Arr.map(scope.serviceNamespaces, ([, namespace]) => CH.lit(namespace))),
				fallback,
			)

/** Replays and events are in scope when unscoped or some service resolved; else they are skipped. */
export const readsServiceSources = (scope: UsersScope): boolean =>
	scope.namespaces.length === 0 || scope.services.length > 0

const serviceScope = (service: CH.Expr<string>, scope: UsersScope) =>
	scope.namespaces.length === 0 ? undefined : CH.inList(service, scope.services)

const readsActivityRollup = (scope: UsersScope): boolean => scope.activityRollup === true

/** Whether any source can hold a user under this scope; when not, every users query is empty. */
export const hasUserSources = (scope: UsersScope): boolean =>
	readsServiceSources(scope) || scope.mcpServices.length > 0 || readsActivityRollup(scope)

/** How far before the window a session may have started and still carry in-window events. */
const SESSION_LOOKBACK_DAYS = 1

/** Sessions active in the window, including ones that began up to a day before it. */
const startedSessionWindow = ($: ColumnAccessor<typeof Datasources.sessionReplays.columns>) => {
	const start = param.dateTime("startTime")
	return [
		$.OrgId.eq(orgIdParam),
		$.StartTime.gte(
			CH.compileTypedFnCall("subtractDays", CH.schemaOf(start), start, CH.lit(SESSION_LOOKBACK_DAYS)),
		),
		$.StartTime.lte(param.dateTime("endTime")),
	]
}

/** Of those, the ones still active once the window began. */
const activeSessionWindow = ($: ColumnAccessor<typeof Datasources.sessionReplays.columns>) => [
	...startedSessionWindow($),
	CH.ifNull($.LastActivityAt, $.StartTime).gte(param.dateTime("startTime")),
]

/** Sessions recorded by an in-scope service and active in the window, so their in-window browser events keep a service. */
const scopedSessionIds = (scope: UsersScope) =>
	from(Datasources.sessionReplays)
		.select(($) => ({ sessionId: $.SessionId }))
		.where(($) => [...activeSessionWindow($), CH.inList($.ServiceName, scope.services)])
		.groupBy("sessionId")

/**
 * A product event in scope: its own service, or for a browser event (no service) its session's.
 * Unscoped, every event is.
 */
const eventScope = ($: ColumnAccessor<typeof Datasources.productEvents.columns>, scope: UsersScope) =>
	scope.namespaces.length === 0
		? undefined
		: CH.or(
				CH.inList($.ServiceName, scope.services),
				CH.and($.ServiceName.eq(""), inSubquery($.SessionId, scopedSessionIds(scope))),
			)

/** One session per row, each field finalized to its latest version (a ReplacingMergeTree). */
const replaySessions = (scope: UsersScope) =>
	from(Datasources.sessionReplays)
		.select(($) => ({
			sessionId: $.SessionId,
			userId: CH.argMax($.UserId, $.Version),
			userName: CH.argMax($.UserName, $.Version),
			userEmail: CH.argMax($.UserEmail, $.Version),
			groupId: CH.argMax($.GroupId, $.Version),
			serviceName: CH.any_($.ServiceName),
			errors: CH.max_($.ErrorCount),
			startTime: CH.min_($.StartTime),
			lastActivity: CH.max_(CH.ifNull($.LastActivityAt, $.StartTime)),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.StartTime.gte(param.dateTime("startTime")),
			$.StartTime.lte(param.dateTime("endTime")),
			serviceScope($.ServiceName, scope),
		])
		.groupBy("sessionId")

// Every source answers the same columns in the same order: UNION ALL is positional.

/** Groups one user counts toward at most, per source. */
const USER_GROUPS_MAX = 20

/** Every group a source saw the user in; `groupId` keeps only one of them, for display. */
const sourceGroups = (groupId: CH.Expr<string>) =>
	CH.groupUniqArrayIf(USER_GROUPS_MAX)(groupId, groupId.neq(""))

/** A source with no group column. Typed, so UNION ALL matches the other branches' `Array(String)`. */
const noGroups = () => CH.rawExpr<ReadonlyArray<string>>("CAST([], 'Array(String)')", T.array(T.string))

/** A user's groups across every source row, each once. */
const mergedGroups = (groupIds: CH.Expr<ReadonlyArray<string>>) =>
	CH.compileTypedFnCall(
		"arrayDistinct",
		T.array(T.string).schema,
		CH.compileTypedFnCall("groupArrayArray", T.array(T.string).schema, groupIds),
	)

const replayUsers = (scope: UsersScope, candidates?: Candidates) =>
	fromQuery(replaySessions(scope), "sessions")
		.select(($) => ({
			userId: $.userId,
			name: latestNonEmpty($.userName, $.lastActivity),
			email: latestNonEmpty($.userEmail, $.lastActivity),
			groupId: latestNonEmpty($.groupId, $.lastActivity),
			namespace: namespaceOf($.serviceName, scope),
			firstSeen: CH.min_($.startTime),
			lastSeen: CH.max_($.lastActivity),
			sessions: CH.count(),
			errors: CH.toUInt64(CH.sum($.errors)),
			requests: zero(),
			mcpSpans: zero(),
			events: zero(),
			spans: zero(),
			logLines: zero(),
			...noChannels(),
			groupIds: sourceGroups($.groupId),
			nameAt: seenAt($.userName, $.lastActivity),
			emailAt: seenAt($.userEmail, $.lastActivity),
			groupAt: seenAt($.groupId, $.lastActivity),
		}))
		.where(($) => [$.userId.neq(""), onlyCandidates($.userId, candidates)])
		.groupBy("userId", "namespace")

const eventUsers = (scope: UsersScope, candidates?: Candidates) =>
	from(Datasources.productEvents)
		.select(($) => ({
			userId: $.UserId,
			name: CH.lit(""),
			email: CH.lit(""),
			groupId: latestNonEmpty($.GroupId, $.Timestamp),
			namespace: namespaceOf($.ServiceName, scope),
			firstSeen: CH.min_($.Timestamp),
			lastSeen: CH.max_($.Timestamp),
			sessions: zero(),
			errors: zero(),
			requests: zero(),
			mcpSpans: zero(),
			events: CH.count(),
			spans: zero(),
			logLines: zero(),
			...noChannels(),
			groupIds: sourceGroups($.GroupId),
			nameAt: neverSeen(),
			emailAt: neverSeen(),
			groupAt: seenAt($.GroupId, $.Timestamp),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.UserId.neq(""),
			eventScope($, scope),
			onlyCandidates($.UserId, candidates),
		])
		.groupBy("userId", "namespace")

/** MCP server spans from a known user: `user.id`, else `enduser.id`; a request is a tool call. */
const mcpUsers = (scope: UsersScope, candidates?: Candidates) =>
	from(Datasources.traces)
		.select(($) => ({
			userId: mcpUserId($),
			name: latestNonEmpty($.SpanAttributes.get("user.name"), $.Timestamp),
			email: latestNonEmpty($.SpanAttributes.get("user.email"), $.Timestamp),
			groupId: CH.lit(""),
			namespace: $.ResourceAttributes.get("service.namespace"),
			firstSeen: CH.min_($.Timestamp),
			lastSeen: CH.max_($.Timestamp),
			sessions: zero(),
			errors: zero(),
			requests: CH.countIf(mcpMethod($).eq("tools/call")),
			mcpSpans: CH.count(),
			events: zero(),
			spans: zero(),
			logLines: zero(),
			// Every request here is an MCP tool call, counted as `requests` counts them.
			classifiedRequests: CH.toUInt64(CH.countIf(mcpMethod($).eq("tools/call"))),
			mcpRequests: CH.toUInt64(CH.countIf(mcpMethod($).eq("tools/call"))),
			webRequests: zero(),
			mobileRequests: zero(),
			groupIds: noGroups(),
			nameAt: seenAt($.SpanAttributes.get("user.name"), $.Timestamp),
			emailAt: seenAt($.SpanAttributes.get("user.email"), $.Timestamp),
			groupAt: neverSeen(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.SpanKind.eq("Server"),
			CH.inList($.ServiceName, scope.mcpServices),
			mcpMethod($).neq(""),
			mcpUserId($).neq(""),
			scope.namespaces.length === 0
				? undefined
				: CH.inList($.ResourceAttributes.get("service.namespace"), scope.namespaces),
			onlyCandidates(mcpUserId($), candidates),
		])
		.groupBy("userId", "namespace")

/**
 * The name and email MCP server spans carry for the listed users: the rollup keeps neither, so the
 * directory reads them for the page's unnamed users only.
 */
export function usersMcpNamesQuery(
	mcpServices: ReadonlyArray<string>,
	userIds: ReadonlyArray<string>,
	namespaces: ReadonlyArray<string> = [],
) {
	return from(Datasources.traces)
		.select(($) => ({
			userId: mcpUserId($),
			name: nonEmpty($.SpanAttributes.get("user.name")),
			email: nonEmpty($.SpanAttributes.get("user.email")),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.SpanKind.eq("Server"),
			mcpServices.length > 0 ? CH.inList($.ServiceName, mcpServices) : CH.rawCond("1 = 0"),
			mcpMethod($).neq(""),
			userIds.length > 0 ? mcpUserIdIn($, userIds) : CH.rawCond("1 = 0"),
			// A span without either key adds no name, and the `mapKeys` bloom index skips its granule.
			CH.mapContains($.SpanAttributes, "user.name").or(CH.mapContains($.SpanAttributes, "user.email")),
			namespaces.length > 0
				? CH.inList($.ResourceAttributes.get("service.namespace"), namespaces)
				: undefined,
		])
		.groupBy("userId")
		.limit(Num.ReducerMax.combine(1, userIds.length))
		.format("JSON")
}

/**
 * Each group's latest name from `identify({ groupName })`. Only replays carry it, so a group seen
 * only in product events or spans has no row and the caller shows its id.
 */
export function usersGroupNamesQuery(groupIds: ReadonlyArray<string>, scope?: UsersScope) {
	return from(Datasources.sessionReplays)
		.select(($) => ({
			groupId: $.GroupId,
			// A replay's start and end rows share a StartTime: the later version breaks the tie.
			groupName: CH.argMax(
				$.GroupName,
				CH.compileTypedFnCall("tuple", T.string.schema, $.StartTime, $.Version),
			),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.StartTime.gte(param.dateTime("startTime")),
			$.StartTime.lte(param.dateTime("endTime")),
			groupIds.length > 0 ? CH.inList($.GroupId, groupIds) : CH.rawCond("1 = 0"),
			$.GroupName.neq(""),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(scope), (scope) => serviceScope($.ServiceName, scope)),
			),
		])
		.groupBy("groupId")
		.limit(Num.ReducerMax.combine(1, groupIds.length))
		.format("JSON")
}

/** Max MCP users a name search hands to the directory's search. */
const MCP_NAME_SEARCH_LIMIT = 500

/**
 * MCP users whose span `user.name` or `user.email` contains `search`. The directory keeps one name
 * per user, and another source's newer one can hide theirs, so its search also accepts these ids.
 */
export function usersMcpNameSearchQuery(
	mcpServices: ReadonlyArray<string>,
	search: string,
	namespaces: ReadonlyArray<string> = [],
) {
	return (
		from(Datasources.traces)
			.select(($) => ({ userId: mcpUserId($) }))
			.where(($) => [
				$.OrgId.eq(orgIdParam),
				$.Timestamp.gte(param.dateTime("startTime")),
				$.Timestamp.lte(param.dateTime("endTime")),
				$.SpanKind.eq("Server"),
				mcpServices.length > 0 ? CH.inList($.ServiceName, mcpServices) : CH.rawCond("1 = 0"),
				mcpMethod($).neq(""),
				mcpUserId($).neq(""),
				CH.mapContains($.SpanAttributes, "user.name").or(
					CH.mapContains($.SpanAttributes, "user.email"),
				),
				CH.or(
					containsText($.SpanAttributes.get("user.name"), search),
					containsText($.SpanAttributes.get("user.email"), search),
				),
				namespaces.length > 0
					? CH.inList($.ResourceAttributes.get("service.namespace"), namespaces)
					: undefined,
			])
			.groupBy("userId")
			// A stable order, so the cap keeps the same ids on every call.
			.orderBy(["userId", "asc"])
			.limit(MCP_NAME_SEARCH_LIMIT)
			.format("JSON")
	)
}

/** A source that classifies no requests: its rows add nothing to the channel shares. */
const noChannels = () => ({
	classifiedRequests: zero(),
	mcpRequests: zero(),
	webRequests: zero(),
	mobileRequests: zero(),
})

/**
 * The rollup's requests by channel. A request on an MCP server is MCP whatever its client; of the
 * rest, the rollup marks the web and mobile ones and the remainder is API. Off, no channel is read.
 */
const activityChannels = (
	$: ColumnAccessor<typeof Datasources.userActivityHourly.columns>,
	scope: UsersScope,
) => {
	if (scope.requestChannels !== true) return noChannels()
	const onMcp = CH.inList($.ServiceName, scope.mcpServices)
	const offMcp = (count: CH.Expr<number>) =>
		scope.mcpServices.length === 0
			? CH.toUInt64(CH.sum(count))
			: CH.toUInt64(CH.sumIf(count, CH.not(onMcp)))
	return {
		classifiedRequests: CH.toUInt64(CH.sum($.ClassifiedRequestCount)),
		mcpRequests:
			scope.mcpServices.length === 0 ? zero() : CH.toUInt64(CH.sumIf($.ClassifiedRequestCount, onMcp)),
		webRequests: offMcp($.WebRequestCount),
		mobileRequests: offMcp($.MobileRequestCount),
	}
}

/** The rollup's latest `user.name` / `user.email` over the grouped rows, `''` when off or never seen. */
const activityIdentity = (scope: UsersScope, column: "UserName" | "UserEmail") =>
	scope.activityIdentity === true ? CH.rawExpr<string>(`argMaxIfMerge(${column})`, T.string) : CH.lit("")

/** When the group last carried that identity (epoch seconds, 0 for never): the state's own key. */
const activityIdentityAt = (
	scope: UsersScope,
	column: "UserName" | "UserEmail",
	$: ColumnAccessor<typeof Datasources.userActivityHourly.columns>,
) =>
	scope.activityIdentity === true
		? CH.compileTypedFnCall(
				"toFloat64",
				T.float64.schema,
				CH.max_(column === "UserName" ? $.UserNameAt : $.UserEmailAt),
			)
		: neverSeen()

/** One rollup row's identity, its own state finalized: matches a search before rows merge. */
const activityRowIdentity = (scope: UsersScope, column: "UserName" | "UserEmail") =>
	scope.activityIdentity === true
		? CH.rawExpr<string>(`finalizeAggregation(${column})`, T.string)
		: CH.lit("")

/**
 * Spans and logs with `user.id` from the rollup: entry-point requests, failed ones as errors, and
 * spans on an MCP server as MCP activity (MCP spans carry the same user id).
 */
const activityUsers = (scope: UsersScope, candidates?: Candidates) =>
	from(Datasources.userActivityHourly)
		.select(($) => ({
			userId: $.UserId,
			name: activityIdentity(scope, "UserName"),
			email: activityIdentity(scope, "UserEmail"),
			groupId: CH.lit(""),
			namespace: $.ServiceNamespace,
			// The other sources' times are DateTime64(9); UNION ALL needs one type.
			firstSeen: CH.compileTypedFnCall(
				"toDateTime64",
				T.dateTime64.schema,
				CH.min_($.FirstSeen),
				CH.lit(9),
			),
			lastSeen: CH.compileTypedFnCall(
				"toDateTime64",
				T.dateTime64.schema,
				CH.max_($.LastSeen),
				CH.lit(9),
			),
			sessions: zero(),
			errors: CH.toUInt64(CH.sum($.FailedRequestCount)),
			requests: CH.toUInt64(CH.sum($.RequestCount)),
			mcpSpans:
				scope.mcpServices.length === 0
					? zero()
					: CH.toUInt64(CH.sumIf($.SpanCount, CH.inList($.ServiceName, scope.mcpServices))),
			events: zero(),
			spans: CH.toUInt64(CH.sum($.SpanCount)),
			logLines: CH.toUInt64(CH.sum($.LogCount)),
			...activityChannels($, scope),
			groupIds: noGroups(),
			nameAt: activityIdentityAt(scope, "UserName", $),
			emailAt: activityIdentityAt(scope, "UserEmail", $),
			groupAt: neverSeen(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			scope.namespaces.length === 0 ? undefined : CH.inList($.ServiceNamespace, scope.namespaces),
			$.Hour.gte(utcHourFloor("startTime")),
			$.Hour.lte(utcHourFloor("endTime")),
			$.UserId.neq(""),
			onlyCandidates($.UserId, candidates),
		])
		.groupBy("userId", "namespace")

/**
 * The users whose rows the per-user reads aggregate. A large org has millions of users in a window,
 * and aggregating all of them exceeds the query memory limit, so the directory reads a bounded set.
 */
type Candidates =
	| Readonly<{ rows: ReturnType<typeof candidateUsers> }>
	| Readonly<{ userIds: ReadonlyArray<string> }>

const onlyCandidates = (userId: CH.Expr<string>, candidates: Candidates | undefined) =>
	CH.when(candidates, (candidates) =>
		"userIds" in candidates ? CH.inList(userId, candidates.userIds) : inSubquery(userId, candidates.rows),
	)

/**
 * Every source's rows per (user, namespace). The rollup replaces the raw MCP span scan: both carry
 * the same users, and a query reading a rollup and raw spans must tile the window, which these do
 * not. Callers check {@link hasUserSources} first.
 */
const userSignals = (scope: UsersScope, candidates?: Candidates) => {
	const spanSource = readsActivityRollup(scope)
		? [activityUsers(scope, candidates)]
		: scope.mcpServices.length > 0
			? [mcpUsers(scope, candidates)]
			: []
	const [first, ...rest] = [
		...(readsServiceSources(scope)
			? [replayUsers(scope, candidates), eventUsers(scope, candidates)]
			: []),
		...spanSource,
	]
	return fromUnion(unionAll(first ?? replayUsers(scope, candidates), ...rest), "signals")
}

// Row-level reads: one row per replay session, product event, rollup hour or MCP span, never one
// per user. Distinct-user counts over them (`uniq`, exact up to 65536 users and bounded beyond) and
// the directory's candidate set never hold every user of a large org at once.

interface UserRowsWindow {
	/** Only rows after this exact `toString` DateTime64 (exclusive). */
	readonly since?: string | undefined
	/** Only rows at or before this exact `toString` DateTime64. */
	readonly through?: string | undefined
	/** Read the span sources (the rollup or MCP spans); off where only groups count. */
	readonly spans?: boolean
}

const rowTime = (at: CH.Expr<DateTime.Utc>, window: UserRowsWindow) => [
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(window.since), (since) => at.gt(exactDateTime64(since))),
	),
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(window.through), (through) => at.lte(exactDateTime64(through))),
	),
]

/** A `toString` DateTime64 as a DateTime64 value, comparable with a `DateTime` column. */
const dateTime64Of = (value: string) =>
	CH.compileTypedFnCall("toDateTime64", T.dateTime64.schema, CH.lit(value), CH.lit(9))

/** A row's group as a one-element array, empty when it has none. */
const groupOf = (groupId: CH.Expr<string>) =>
	CH.compileTypedFnCall(
		"if",
		T.array(T.string).schema,
		CH.compileTypedFnCall("notEmpty", T.uint8.schema, groupId),
		CH.arrayOf(groupId),
		noGroups(),
	)

const replayRows = (scope: UsersScope, window: UserRowsWindow) =>
	fromQuery(replaySessions(scope), "sessions")
		.select(($) => ({
			userId: $.userId,
			name: $.userName,
			email: $.userEmail,
			namespace: namespaceOf($.serviceName, scope),
			firstAt: $.startTime,
			at: $.lastActivity,
			sessions: CH.toUInt64(CH.lit(1)),
			errors: CH.toUInt64($.errors),
			requests: zero(),
			groupIds: groupOf($.groupId),
		}))
		.where(($) => [$.userId.neq(""), ...rowTime($.lastActivity, window)])

const eventRows = (scope: UsersScope, window: UserRowsWindow) =>
	from(Datasources.productEvents)
		.select(($) => ({
			userId: $.UserId,
			name: CH.lit(""),
			email: CH.lit(""),
			namespace: namespaceOf($.ServiceName, scope),
			firstAt: $.Timestamp,
			at: $.Timestamp,
			sessions: zero(),
			errors: zero(),
			requests: zero(),
			groupIds: groupOf($.GroupId),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.UserId.neq(""),
			eventScope($, scope),
			...rowTime($.Timestamp, window),
		])

const activityRows = (scope: UsersScope, window: UserRowsWindow) =>
	from(Datasources.userActivityHourly)
		.select(($) => ({
			userId: $.UserId,
			name: activityRowIdentity(scope, "UserName"),
			email: activityRowIdentity(scope, "UserEmail"),
			namespace: $.ServiceNamespace,
			firstAt: CH.compileTypedFnCall("toDateTime64", T.dateTime64.schema, $.FirstSeen, CH.lit(9)),
			at: CH.compileTypedFnCall("toDateTime64", T.dateTime64.schema, $.LastSeen, CH.lit(9)),
			sessions: zero(),
			errors: CH.toUInt64($.FailedRequestCount),
			requests: CH.toUInt64($.RequestCount),
			groupIds: noGroups(),
		}))
		.where(($) => {
			const lastSeen = CH.compileTypedFnCall("toDateTime64", T.dateTime64.schema, $.LastSeen, CH.lit(9))
			return [
				$.OrgId.eq(orgIdParam),
				scope.namespaces.length === 0 ? undefined : CH.inList($.ServiceNamespace, scope.namespaces),
				$.Hour.gte(utcHourFloor("startTime")),
				$.Hour.lte(utcHourFloor("endTime")),
				// The sorting key's `Hour` prunes; a row's `LastSeen` falls within its hour.
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(window.since), (since) =>
						$.Hour.gte(
							CH.compileTypedFnCall("toStartOfHour", T.dateTime64.schema, dateTime64Of(since)),
						),
					),
				),
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(window.through), (through) =>
						$.Hour.lte(dateTime64Of(through)),
					),
				),
				$.UserId.neq(""),
				...rowTime(lastSeen, window),
			]
		})

const mcpRows = (scope: UsersScope, window: UserRowsWindow) =>
	from(Datasources.traces)
		.select(($) => ({
			userId: mcpUserId($),
			name: $.SpanAttributes.get("user.name"),
			email: $.SpanAttributes.get("user.email"),
			namespace: $.ResourceAttributes.get("service.namespace"),
			firstAt: $.Timestamp,
			at: $.Timestamp,
			sessions: zero(),
			errors: zero(),
			requests: CH.toUInt64(CH.if_(mcpMethod($).eq("tools/call"), CH.lit(1), CH.lit(0))),
			groupIds: noGroups(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.SpanKind.eq("Server"),
			CH.inList($.ServiceName, scope.mcpServices),
			mcpMethod($).neq(""),
			mcpUserId($).neq(""),
			scope.namespaces.length === 0
				? undefined
				: CH.inList($.ResourceAttributes.get("service.namespace"), scope.namespaces),
			...rowTime($.Timestamp, window),
		])

/** Every source's rows, one per signal, under the same scope and source choice as {@link userSignals}. */
const userRows = (scope: UsersScope, window: UserRowsWindow = {}) => {
	const spanSource =
		window.spans === false
			? []
			: readsActivityRollup(scope)
				? [activityRows(scope, window)]
				: scope.mcpServices.length > 0
					? [mcpRows(scope, window)]
					: []
	const [first, ...rest] = [
		...(readsServiceSources(scope) ? [replayRows(scope, window), eventRows(scope, window)] : []),
		...spanSource,
	]
	return fromUnion(unionAll(first ?? replayRows(scope, window), ...rest), "rows")
}

interface UserRowColumns {
	readonly userId: CH.Expr<string>
	readonly name: CH.Expr<string>
	readonly email: CH.Expr<string>
	readonly errors: CH.Expr<number>
	readonly sessions: CH.Expr<number>
	readonly groupIds: CH.Expr<ReadonlyArray<string>>
}

/** The user property filters on a user id, all of them holding; empty when none is set. */
const propertyConditions = (userId: CH.Expr<string>, filter: UsersListFilter) =>
	Arr.map(filter.userProperties ?? [], (property) => propertyFilterCondition(userId, "user", property))

/**
 * Whether a row can belong to a user the filter keeps. A user passes each filter only if one of
 * their rows does (a latest name was some row's name), but different filters may hold on different
 * rows, so only one filter is pushed down: its rows' users are a superset of the filtered users.
 */
const rowMatches = ($: UserRowColumns, filter: UsersListFilter) => {
	const each = [
		filter.hasErrors === true ? $.errors.gt(0) : undefined,
		filter.hasReplay === true ? $.sessions.gt(0) : undefined,
		// A property holds on every row of the user, so all of them push down as one condition.
		filter.userProperties !== undefined && filter.userProperties.length > 0
			? CH.and(...propertyConditions($.userId, filter))
			: undefined,
		filter.groups !== undefined && filter.groups.length > 0
			? CH.compileTypedFnCall(
					"hasAny",
					T.uint8.schema,
					$.groupIds,
					CH.arrayOf(...Arr.map(filter.groups, (group) => CH.lit(group))),
				).eq(1)
			: undefined,
		CH.when(filter.search, (search) =>
			CH.or(
				containsText($.userId, search),
				containsText($.name, search),
				containsText($.email, search),
				...(filter.searchUserIds !== undefined && filter.searchUserIds.length > 0
					? [CH.inList($.userId, filter.searchUserIds)]
					: []),
			),
		),
	]
	return Arr.take(
		Arr.filter(each, (cond) => cond !== undefined),
		1,
	)
}

/** Whether the filter narrows the directory at all. */
export const usersListFiltered = (filter: UsersListFilter): boolean =>
	filter.hasErrors === true ||
	filter.hasReplay === true ||
	(filter.groups !== undefined && filter.groups.length > 0) ||
	(filter.userProperties !== undefined && filter.userProperties.length > 0) ||
	filter.search !== undefined

/**
 * Which users a directory page aggregates. `since` keeps the users with a row after the recent
 * rows' floor ({@link usersRecentFloorQuery}); `matching` keeps those with a row the filter
 * matches. A page's cursor bounds both to rows at or before it. `userIds` names the users outright
 * ({@link usersRecentIdsQuery}), which seeks the rollup's key instead of scanning the window.
 */
export interface UsersListBound {
	readonly since?: string
	readonly matching?: boolean
	readonly userIds?: Arr.NonEmptyReadonlyArray<string>
}

function candidateUsers(scope: UsersScope, filter: UsersListFilter, bound: UsersListBound) {
	return userRows(scope, { since: bound.since, through: filter.after?.lastSeen })
		.select(($) => ({ userId: $.userId }))
		.where(($) => (bound.matching === true ? rowMatches($, filter) : []))
		.groupBy("userId")
}

/**
 * The users seen last, in the directory's own order. With `since`, only rows after it are read: a
 * full answer is then exactly the unfiltered first page, as everyone else was last seen before it.
 */
export function usersRecentIdsQuery(scope: UsersScope, limit: number, since?: string) {
	return userRows(scope, { since })
		.select(($) => ({ userId: $.userId, lastSeen: CH.max_($.at) }))
		.groupBy("userId")
		.orderBy(["lastSeen", "desc"], ["userId", "asc"])
		.limit(limit)
		.format("JSON")
}

/**
 * The oldest of the newest `rows` rows at or before the cursor, and how many there were. Every user
 * with a row after that floor is ranked above every user without one, so a page aggregates only
 * them. Fewer than `rows` rows means the window holds no more, and no floor applies.
 */
export function usersRecentFloorQuery(scope: UsersScope, filter: UsersListFilter, rows: number) {
	const recent = userRows(scope, { through: filter.after?.lastSeen })
		.select(($) => ({ at: $.at }))
		.orderBy(["at", "desc"])
		.limit(rows)
	return fromQuery(recent, "recent")
		.select(($) => ({
			floor: CH.toString_(CH.min_($.at)),
			// The first instant after the floor: a page with no user above the floor resumes here.
			resume: CH.toString_(
				CH.compileTypedFnCall("addNanoseconds", T.dateTime64.schema, CH.min_($.at), CH.lit(1)),
			),
			rows: CH.count(),
		}))
		.format("JSON")
}

/** How many users have a row the filter matches, at or before the cursor: exact up to 65536. */
export function usersMatchingCountQuery(scope: UsersScope, filter: UsersListFilter) {
	return userRows(scope, { through: filter.after?.lastSeen })
		.select(($) => ({ users: CH.uniq($.userId) }))
		.where(($) => rowMatches($, filter))
		.format("JSON")
}

/** One row per user under the filter, every source merged: the directory and its group view read it. */
const usersPerUser = (scope: UsersScope, filter: UsersListFilter, candidates?: Candidates) =>
	userSignals(scope, candidates)
		.select(($) => ({
			userId: $.userId,
			name: CH.argMax($.name, $.nameAt),
			email: CH.argMax($.email, $.emailAt),
			groupId: CH.argMax($.groupId, $.groupAt),
			/** Every group any source saw the user in; `groupId` keeps the newest. */
			groupIds: CH.arraySort(mergedGroups($.groupIds)),
			namespaces: CH.arraySort(CH.groupUniqArrayIf(20)($.namespace, $.namespace.neq(""))),
			firstSeen: CH.min_($.firstSeen),
			lastSeen: CH.max_($.lastSeen),
			// Lossless, unlike the decoded `lastSeen`: the keyset cursor carries it back verbatim.
			lastSeenKey: CH.toString_(CH.max_($.lastSeen)),
			sessions: CH.sum($.sessions),
			errors: CH.sum($.errors),
			requests: CH.sum($.requests),
			mcpSpans: CH.sum($.mcpSpans),
			events: CH.sum($.events),
			spans: CH.sum($.spans),
			logLines: CH.sum($.logLines),
			classifiedRequests: CH.sum($.classifiedRequests),
			mcpRequests: CH.sum($.mcpRequests),
			webRequests: CH.sum($.webRequests),
			mobileRequests: CH.sum($.mobileRequests),
		}))
		.groupBy("userId")
		.having(($) => [
			CH.when(filter.hasErrors === true ? true : undefined, () => CH.sum($.errors).gt(0)),
			CH.when(filter.hasReplay === true ? true : undefined, () => CH.sum($.sessions).gt(0)),
			...propertyConditions($.userId, filter),
			// Any of the user's groups, not only the one `groupId` keeps.
			filter.groups !== undefined && filter.groups.length > 0
				? CH.compileTypedFnCall(
						"hasAny",
						T.uint8.schema,
						mergedGroups($.groupIds),
						CH.arrayOf(...Arr.map(filter.groups, (group) => CH.lit(group))),
					).eq(1)
				: undefined,
			CH.when(filter.search, (search) =>
				CH.or(
					containsText($.userId, search),
					containsText(CH.argMax($.name, $.nameAt), search),
					containsText(CH.argMax($.email, $.emailAt), search),
					...(filter.searchUserIds !== undefined && filter.searchUserIds.length > 0
						? [CH.inList($.userId, filter.searchUserIds)]
						: []),
				),
			),
			CH.when(filter.after, (after) => {
				const at = exactDateTime64(after.lastSeen)
				return CH.max_($.lastSeen)
					.lt(at)
					.or(CH.max_($.lastSeen).eq(at).and($.userId.gt(after.userId)))
			}),
		])

/** The directory: one row per user under the filter, the most recently seen first, then by id. */
export function usersListQuery(
	scope: UsersScope,
	filter: UsersListFilter = {},
	limit = 200,
	bound?: UsersListBound,
) {
	const candidates = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(bound), (bound): Candidates =>
			bound.userIds === undefined
				? { rows: candidateUsers(scope, filter, bound) }
				: { userIds: bound.userIds },
		),
	)
	return usersPerUser(scope, filter, candidates)
		.orderBy(["lastSeen", "desc"], ["userId", "asc"])
		.limit(limit)
		.format("JSON")
}

/**
 * The users some row put in one of `groups`. Only replays and events carry a group, so the span
 * sources stay unread, and the per-user aggregation holds a group's users instead of the org's.
 */
const groupMembers = (scope: UsersScope, groups: ReadonlyArray<string>) =>
	userRows(scope, { spans: false })
		.select(($) => ({ userId: $.userId }))
		.where(($) => rowMatches($, { groups }))
		.groupBy("userId")

/**
 * The directory grouped: one row per group over the same filtered users, the largest first. A
 * user in two groups counts in both; users in none share the `''` row. A user's requests and
 * errors count in full toward each of their groups, though spans carry no group themselves.
 * Picked `groups` keep only those rows. A large org's users exceed the memory limit unbounded:
 * `grouped` reads only those in a group (pair it with {@link usersUngroupedQuery}), `matching`
 * only those with a row the filter matches.
 */
export function usersGroupsQuery(
	scope: UsersScope,
	filter: UsersListFilter = {},
	limit = 200,
	bound?: "grouped" | "matching",
) {
	const picked = filter.groups ?? []
	// A picked group's own users are the tightest set; else the caller's bound.
	const members = picked.length === 0 ? undefined : { rows: groupMembers(scope, picked) }
	const bounded = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(bound), (bound): Candidates => ({
			rows:
				bound === "grouped" ? groupedUsers(scope) : candidateUsers(scope, filter, { matching: true }),
		})),
	)
	return fromQuery(usersPerUser(scope, filter, members ?? bounded), "per_user")
		.select(($) => {
			const groups =
				picked.length === 0
					? $.groupIds
					: CH.compileTypedFnCall(
							"arrayIntersect",
							T.array(T.string).schema,
							$.groupIds,
							CH.arrayOf(...Arr.map(picked, (group) => CH.lit(group))),
						)
			// Typed explicitly: `if_` over two arrays loses the element type, and the row then goes undecoded.
			const orUngrouped = CH.compileTypedFnCall(
				"if",
				T.array(T.string).schema,
				CH.compileTypedFnCall("empty", T.uint8.schema, groups),
				CH.arrayOf(CH.lit("")),
				groups,
			)
			return {
				groupId: CH.arrayJoin(orUngrouped),
				users: CH.count(),
				activeToday: CH.countIf($.lastSeen.gte(param.dateTime("activeSince"))),
				withErrors: CH.countIf($.errors.gt(0)),
				withReplay: CH.countIf($.sessions.gt(0)),
				sessions: CH.sum($.sessions),
				errors: CH.sum($.errors),
				requests: CH.sum($.requests),
				firstSeen: CH.min_($.firstSeen),
				lastSeen: CH.max_($.lastSeen),
			}
		})
		.groupBy("groupId")
		.orderBy(["users", "desc"], ["groupId", "asc"])
		.limit(limit)
		.format("JSON")
}

/** The users some replay or event names a group for. */
function groupedUsers(scope: UsersScope) {
	return userRows(scope, { spans: false })
		.select(($) => ({ userId: $.userId }))
		.where(($) => [CH.compileTypedFnCall("notEmpty", T.uint8.schema, $.groupIds).eq(1)])
		.groupBy("userId")
}

/**
 * {@link usersGroupsQuery}'s row for the users in no group, unfiltered, without holding one record
 * per user: its user counts are exact up to 65536 and estimated beyond. No such user: `users` is 0.
 */
export function usersUngroupedQuery(scope: UsersScope) {
	return userRows(scope)
		.select(($) => ({
			groupId: CH.lit(""),
			users: CH.uniq($.userId),
			activeToday: CH.uniqIf($.userId, $.at.gte(param.dateTime("activeSince"))),
			withErrors: CH.uniqIf($.userId, $.errors.gt(0)),
			withReplay: CH.uniqIf($.userId, $.sessions.gt(0)),
			sessions: CH.sum($.sessions),
			errors: CH.sum($.errors),
			requests: CH.sum($.requests),
			firstSeen: CH.min_($.firstAt),
			lastSeen: CH.max_($.at),
		}))
		.where(($) => [CH.not(inSubquery($.userId, groupedUsers(scope)))])
		.format("JSON")
}

/**
 * Users per namespace and per group, as `(name, count, facetType)`. Without `namespaceScope` (a
 * pinned scope) the namespace facet is skipped. Only replays and events carry a group.
 */
export function usersFacetsQuery(scope: UsersScope, namespaceScope?: UsersScope) {
	// One row per group a row saw the user in: a user in two groups counts in both.
	const groups = userRows(scope, { spans: false })
		.select(($) => ({
			// Typed: the union's array column carries no element type, and an untyped column leaves the row undecoded.
			name: CH.compileTypedFnCall("arrayJoin", T.string.schema, $.groupIds),
			count: CH.uniq($.userId),
			facetType: CH.lit("group"),
		}))
		.groupBy("name")
		.orderBy(["count", "desc"])
		.limit(50)
	if (namespaceScope === undefined) return unionAll(groups).format("JSON")
	const namespaces = userRows(namespaceScope)
		.select(($) => ({
			name: $.namespace,
			count: CH.uniq($.userId),
			facetType: CH.lit("namespace"),
		}))
		.where(($) => [$.namespace.neq("")])
		.groupBy("name")
		.orderBy(["count", "desc"])
		.limit(50)
	return unionAll(namespaces, groups).format("JSON")
}

/**
 * The header's totals over the scope: users, those active since `activeSince`, with errors, with a
 * replay. Each holds for a user exactly when it holds for one of their rows.
 */
export function usersSummaryQuery(scope: UsersScope) {
	return userRows(scope)
		.select(($) => ({
			identified: CH.uniq($.userId),
			activeToday: CH.uniqIf($.userId, $.at.gte(param.dateTime("activeSince"))),
			withErrors: CH.uniqIf($.userId, $.errors.gt(0)),
			withReplay: CH.uniqIf($.userId, $.sessions.gt(0)),
		}))
		.format("JSON")
}

/** Visitors in the window that never carried a user id, from replays and product events. */
export function usersAnonymousVisitorsQuery(scope: UsersScope) {
	const replays = from(Datasources.sessionReplays)
		.select(($) => ({ visitorId: $.VisitorId, identified: CH.countIf($.UserId.neq("")) }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.StartTime.gte(param.dateTime("startTime")),
			$.StartTime.lte(param.dateTime("endTime")),
			$.VisitorId.neq(""),
			serviceScope($.ServiceName, scope),
		])
		.groupBy("visitorId")
	const events = from(Datasources.productEvents)
		.select(($) => ({ visitorId: $.VisitorId, identified: CH.countIf($.UserId.neq("")) }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.VisitorId.neq(""),
			eventScope($, scope),
		])
		.groupBy("visitorId")
	const visitors = fromUnion(unionAll(replays, events), "visitors")
		.select(($) => ({ visitorId: $.visitorId, identified: CH.sum($.identified) }))
		.groupBy("visitorId")
		.having(($) => [CH.sum($.identified).eq(0)])
	return fromQuery(visitors, "anonymous")
		.select(() => ({ anonymousVisitors: CH.count() }))
		.format("JSON")
}

/** Each service's namespaces in the window, busiest first, from the service overview rollups. */
export function usersServiceNamespacesQuery() {
	return serviceOverviewWindows({})
		.select(($) => ({
			service: $.bServiceName,
			namespace: $.bServiceNamespace,
			spans: CH.sum($.bSpanCount),
		}))
		.where(($) => [$.bServiceName.neq(""), $.bServiceNamespace.neq("")])
		.groupBy("service", "namespace")
		.orderBy(["spans", "desc"])
		.limit(2_000)
		.format("JSON")
}

// One user (`/users/$userId`): every read filters the exact `userId` param and the same scope as the
// directory, so the page never shows a row from a service outside the namespace in effect.

const userIdParam = param.string("userId")

/** The user's replay sessions, one row each, every field at its latest version. */
const userReplaySessions = (scope: UsersScope) =>
	from(Datasources.sessionReplays)
		.select(($) => ({
			sessionId: $.SessionId,
			userName: CH.argMax($.UserName, $.Version),
			userEmail: CH.argMax($.UserEmail, $.Version),
			groupId: CH.argMax($.GroupId, $.Version),
			groupName: CH.argMax($.GroupName, $.Version),
			traitKeys: CH.argMax(CH.mapKeys($.UserTraits), $.Version),
			traitValues: CH.argMax(CH.mapValues($.UserTraits), $.Version),
			browser: CH.argMax($.BrowserName, $.Version),
			os: CH.argMax($.OsName, $.Version),
			country: CH.argMax($.Country, $.Version),
			durationMs: CH.ifNull(CH.argMax($.DurationMs, $.Version), CH.lit(0)),
			errors: CH.max_($.ErrorCount),
			startTime: CH.min_($.StartTime),
			lastActivity: CH.max_(CH.ifNull($.LastActivityAt, $.StartTime)),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.StartTime.gte(param.dateTime("startTime")),
			$.StartTime.lte(param.dateTime("endTime")),
			$.UserId.eq(userIdParam),
			serviceScope($.ServiceName, scope),
		])
		.groupBy("sessionId")

/** The user's identity and replay totals: the latest name, email, group (id and name, one session's) and traits. */
export function userReplayProfileQuery(scope: UsersScope) {
	return fromQuery(userReplaySessions(scope), "sessions")
		.select(($) => ({
			// The latest non-empty values, as the directory reads them; the name from the group's session.
			name: latestNonEmpty($.userName, $.lastActivity),
			email: latestNonEmpty($.userEmail, $.lastActivity),
			nameAt: seenAt($.userName, $.lastActivity),
			emailAt: seenAt($.userEmail, $.lastActivity),
			groupId: latestNonEmpty($.groupId, $.lastActivity),
			groupName: latestPaired($.groupName, $.groupId, $.lastActivity),
			traitKeys: CH.argMax($.traitKeys, $.lastActivity),
			traitValues: CH.argMax($.traitValues, $.lastActivity),
			// The start of the session the traits come from: `person_properties` stamps its traits there.
			traitsAt: CH.argMax($.startTime, $.lastActivity),
			country: nonEmpty($.country),
			sessions: CH.count(),
			recordedMs: CH.toUInt64(CH.sum($.durationMs)),
			errors: CH.toUInt64(CH.sum($.errors)),
			firstSeen: CH.min_($.startTime),
			lastSeen: CH.max_($.lastActivity),
		}))
		.format("JSON")
}

/** The browsers and systems the user's sessions ran on, the most used first. */
export function userDevicesQuery(scope: UsersScope) {
	return fromQuery(userReplaySessions(scope), "sessions")
		.select(($) => ({ browser: $.browser, os: $.os, sessions: CH.count() }))
		.where(($) => [$.browser.neq("").or($.os.neq(""))])
		.groupBy("browser", "os")
		.orderBy(["sessions", "desc"])
		.limit(10)
		.format("JSON")
}

const userEventRows = ($: ColumnAccessor<typeof Datasources.productEvents.columns>, scope: UsersScope) => [
	$.OrgId.eq(orgIdParam),
	$.Timestamp.gte(param.dateTime("startTime")),
	$.Timestamp.lte(param.dateTime("endTime")),
	$.UserId.eq(userIdParam),
	eventScope($, scope),
]

/**
 * What the replays of the user's event sessions add to their events: the browser SDK puts its
 * `serviceName` and its `maple.session.recorded` marker on the replay, not on the event.
 */
const userEventSessions = () =>
	from(Datasources.sessionReplays)
		.select(($) => ({
			sessionId: $.SessionId,
			// The largest, so a row without a service never hides one that has it.
			service: CH.max_($.ServiceName),
			recorded: CH.argMax($.ResourceAttributes.get("maple.session.recorded"), $.Version),
		}))
		.where(($) => [
			// Not by activity: an event can land in the window before its session's next heartbeat.
			...startedSessionWindow($),
			inSubquery(
				$.SessionId,
				from(Datasources.productEvents)
					.select(($e) => ({ sessionId: $e.SessionId }))
					.where(($e) => [
						$e.OrgId.eq(orgIdParam),
						$e.Timestamp.gte(param.dateTime("startTime")),
						$e.Timestamp.lte(param.dateTime("endTime")),
						$e.UserId.eq(userIdParam),
						$e.SessionId.neq(""),
					])
					.groupBy("sessionId"),
			),
		])
		.groupBy("sessionId")

/** The user's events with their service: their own, else their session's (`''` when neither). */
const userAttributedEvents = (scope: UsersScope) =>
	from(Datasources.productEvents)
		.leftJoinQuery(userEventSessions(), "session", (e, session) => e.SessionId.eq(session.sessionId))
		.select(($) => ({
			timestamp: $.Timestamp,
			name: $.EventName,
			source: $.Source,
			service: CH.if_($.ServiceName.neq(""), $.ServiceName, CH.ifNull($.session.service, CH.lit(""))),
			pagePath: $.PagePath,
			host: $.Host,
			sessionId: $.SessionId,
			// A session without a replay row has nothing to play, unlike a replay without the marker.
			recorded: CH.if_(
				CH.ifNull($.session.sessionId, CH.lit("")).eq(""),
				CH.lit("false"),
				CH.ifNull($.session.recorded, CH.lit("")),
			),
			traceId: $.TraceId,
			seq: $.Seq,
			propertyKeys: CH.mapKeys($.Attributes),
			propertyValues: CH.mapValues($.Attributes),
		}))
		.where(($) => userEventRows($, scope))

/** The user's product event totals: how many, how many distinct names, and when. */
export function userEventsSummaryQuery(scope: UsersScope) {
	return from(Datasources.productEvents)
		.select(($) => ({
			events: CH.count(),
			distinctEvents: CH.uniqExact($.EventName),
			firstSeen: CH.min_($.Timestamp),
			lastSeen: CH.max_($.Timestamp),
		}))
		.where(($) => userEventRows($, scope))
		.format("JSON")
}

/** The user's product events, the latest first, with their page, properties and service. */
export function userEventsQuery(scope: UsersScope, limit = 200, offset = 0) {
	return (
		fromQuery(userAttributedEvents(scope), "events")
			.select(($) => ({
				timestamp: $.timestamp,
				name: $.name,
				source: $.source,
				service: $.service,
				pagePath: $.pagePath,
				host: $.host,
				sessionId: $.sessionId,
				recorded: $.recorded,
				traceId: $.traceId,
				seq: $.seq,
				propertyKeys: $.propertyKeys,
				propertyValues: $.propertyValues,
			}))
			// A total order, so a page at an offset neither repeats nor skips a tie.
			.orderBy(
				["timestamp", "desc"],
				["sessionId", "asc"],
				["seq", "desc"],
				["name", "asc"],
				["traceId", "asc"],
				["propertyValues", "asc"],
				["propertyKeys", "asc"],
				["pagePath", "asc"],
				["host", "asc"],
				["service", "asc"],
				["source", "asc"],
			)
			.limit(limit)
			.offset(offset)
			.format("JSON")
	)
}

const userMcpSpans = ($: ColumnAccessor<typeof Datasources.traces.columns>, scope: UsersScope) => [
	$.OrgId.eq(orgIdParam),
	$.Timestamp.gte(param.dateTime("startTime")),
	$.Timestamp.lte(param.dateTime("endTime")),
	$.SpanKind.eq("Server"),
	CH.inList($.ServiceName, scope.mcpServices),
	mcpMethod($).neq(""),
	mcpUserIdIs($, userIdParam),
	scope.namespaces.length === 0
		? undefined
		: CH.inList($.ResourceAttributes.get("service.namespace"), scope.namespaces),
]

/** The user's MCP requests over every MCP server. Callers skip it when no service answers MCP. */
export function userMcpSummaryQuery(scope: UsersScope) {
	return from(Datasources.traces)
		.select(($) => ({
			name: latestNonEmpty($.SpanAttributes.get("user.name"), $.Timestamp),
			email: latestNonEmpty($.SpanAttributes.get("user.email"), $.Timestamp),
			nameAt: seenAt($.SpanAttributes.get("user.name"), $.Timestamp),
			emailAt: seenAt($.SpanAttributes.get("user.email"), $.Timestamp),
			requests: CH.count(),
			calls: CH.countIf(mcpMethod($).eq("tools/call")),
			firstSeen: CH.min_($.Timestamp),
			lastSeen: CH.max_($.Timestamp),
		}))
		.where(($) => userMcpSpans($, scope))
		.format("JSON")
}

/** The services the user's signals came from, with each one's namespace and signal count. */
export function userServicesQuery(scope: UsersScope) {
	const replays = fromQuery(
		from(Datasources.sessionReplays)
			.select(($) => ({ sessionId: $.SessionId, service: CH.any_($.ServiceName) }))
			.where(($) => [
				$.OrgId.eq(orgIdParam),
				$.StartTime.gte(param.dateTime("startTime")),
				$.StartTime.lte(param.dateTime("endTime")),
				$.UserId.eq(userIdParam),
				serviceScope($.ServiceName, scope),
			])
			.groupBy("sessionId"),
		"sessions",
	)
		.select(($) => ({
			service: $.service,
			namespace: namespaceOf($.service, scope),
			signals: CH.count(),
		}))
		.groupBy("service", "namespace")
	const events = fromQuery(userAttributedEvents(scope), "events")
		.select(($) => ({
			service: $.service,
			namespace: namespaceOf($.service, scope),
			signals: CH.count(),
		}))
		.where(($) => [$.service.neq("")])
		.groupBy("service", "namespace")
	// The same map as the replay and event arms, so one service reaches the rail once.
	const mcp = from(Datasources.traces)
		.select(($) => ({
			service: $.ServiceName,
			namespace: namespaceOf($.ServiceName, scope, $.ResourceAttributes.get("service.namespace")),
			signals: CH.count(),
		}))
		.where(($) => userMcpSpans($, scope))
		.groupBy("service", "namespace")
	const [first, ...rest] = [
		...(readsServiceSources(scope) ? [replays, events] : []),
		...(scope.mcpServices.length > 0 ? [mcp] : []),
	]
	return fromUnion(unionAll(first ?? replays, ...rest), "signals")
		.select(($) => ({ service: $.service, namespace: $.namespace, signals: CH.sum($.signals) }))
		.where(($) => [$.service.neq("")])
		.groupBy("service", "namespace")
		.orderBy(["signals", "desc"])
		.limit(50)
		.format("JSON")
}

/** The visitor ids the user signed in from, the first linked first. */
export function userVisitorIdsQuery(limit = 50) {
	return from(Datasources.identityLinks)
		.select(($) => ({ visitorId: $.VisitorId, firstSeen: CH.min_($.FirstSeen) }))
		.where(($) => [$.OrgId.eq(orgIdParam), $.UserId.eq(userIdParam)])
		.groupBy("visitorId")
		.orderBy(["firstSeen", "asc"])
		.limit(limit)
		.format("JSON")
}

/** The user's product events per UTC day in the window, for the activity calendar (a year of them). */
export function userEventDaysQuery(scope: UsersScope) {
	return from(Datasources.productEvents)
		.select(() => ({
			day: CH.rawExpr<string>("toString(toDate(Timestamp))", T.string),
			events: CH.count(),
		}))
		.where(($) => userEventRows($, scope))
		.groupBy("day")
		.orderBy(["day", "asc"])
		.format("JSON")
}
