// Per end user reads for the `/users` pages. Counts come from `user_activity_hourly` (migration
// 0056), one hour-grain tier floored to whole hours like `serviceEndpointDetails*`, so nothing
// splices. Raw trace and log reads take the services and window its slices name, so the sort-key
// prefix prunes instead of a full-range attribute bloom scan.

import { Number as Num, type DateTime, Array as Arr, Option } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { from, fromQuery, param, type ColumnAccessor } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { exactDateTime64, orgIdParam, utcSecondsParam } from "../tables"
import { buildProjectedMapExpr, ROOT_SPAN_ATTR_KEYS, utcHourCeil, utcHourFloor } from "./query-helpers"
import { displaySpanName } from "./service-operations"

/** The page's namespace scope: the org-global pin, else the rail's picks. Empty means all. */
export interface UserNamespaceScope {
	readonly namespaces?: readonly string[]
}

export interface UserScopeOpts extends UserNamespaceScope {
	readonly userId: string
}

type ActivityColumns = ColumnAccessor<typeof Datasources.userActivityHourly.columns>
type TraceColumns = ColumnAccessor<typeof Datasources.traces.columns>
type LogColumns = ColumnAccessor<typeof Datasources.logs.columns>

const NEVER = CH.rawCond("1 = 0")

const namespaceCondition = (column: CH.Expr<string>, scope: UserNamespaceScope) =>
	scope.namespaces !== undefined && scope.namespaces.length > 0
		? CH.inList(column, scope.namespaces)
		: undefined

const activityWindow = ($: ActivityColumns, scope: UserNamespaceScope) => [
	$.OrgId.eq(orgIdParam),
	namespaceCondition($.ServiceNamespace, scope),
	$.Hour.gte(utcHourFloor("startTime")),
	$.Hour.lt(utcHourCeil("endTime")),
]

/** Entry-point latency in ms; an empty digest merges to nan, so a row with no requests reads 0. */
const requestQuantileMs = (index: 1 | 2) =>
	CH.rawExpr(
		`if(sum(RequestCount) > 0, arrayElement(quantilesTDigestIfMerge(0.5, 0.95)(RequestDurationQuantiles), ${index}) / 1000000, 0)`,
		T.float64,
	)

export type UserActivitySlicesOpts = UserScopeOpts

/**
 * One (service, namespace) the user was active in: its totals, and one entry per active hour in the
 * parallel `hour*` arrays, so a raw read opens only the hours that hold what it lists.
 */
export interface UserActivitySliceOutput {
	readonly serviceName: string
	readonly serviceNamespace: string
	readonly spanCount: number
	readonly requestCount: number
	readonly logCount: number
	/** Hour starts, epoch seconds. */
	readonly hours: ReadonlyArray<number>
	readonly hourRequests: ReadonlyArray<number>
	readonly hourFailedRequests: ReadonlyArray<number>
	/** The hour's slowest request, ms; 0 without one. */
	readonly hourSlowestMs: ReadonlyArray<number>
	readonly hourLogs: ReadonlyArray<number>
	/** Log lines of severity WARN and up. */
	readonly hourWarnLogs: ReadonlyArray<number>
}

/** The digest keeps its extreme values apart, so the top quantile is the slowest request itself. */
const SLOWEST_REQUEST_MS_SQL =
	"if(sum(RequestCount) > 0, arrayElement(quantilesTDigestIfMerge(1.0)(RequestDurationQuantiles), 1) / 1000000, 0)"

const hourArray = (column: string) =>
	CH.rawExpr<ReadonlyArray<number>>(`groupArray(${column})`, T.array(T.float64))

/**
 * Feeds the raw trace and log reads: their services and hours come from these rows. One row per
 * service, uncapped, so a long window cannot drop a service's older hours.
 */
export function userActivitySlicesQuery(opts: UserActivitySlicesOpts) {
	const byHour = from(Datasources.userActivityHourly)
		.select(($) => ({
			serviceName: $.ServiceName,
			serviceNamespace: $.ServiceNamespace,
			hour: CH.rawExpr("toUnixTimestamp(Hour)", T.uint32),
			spans: CH.sum($.SpanCount),
			requests: CH.sum($.RequestCount),
			failedRequests: CH.sum($.FailedRequestCount),
			slowestMs: CH.rawExpr(SLOWEST_REQUEST_MS_SQL, T.float64),
			logs: CH.sum($.LogCount),
			warnLogs: CH.sum($.WarnLogCount.add($.ErrorLogCount)),
		}))
		.where(($) => [...activityWindow($, opts), $.UserId.eq(opts.userId)])
		.groupBy("serviceName", "serviceNamespace", "hour")
	return fromQuery(byHour, "by_hour")
		.select(($) => ({
			serviceName: $.serviceName,
			serviceNamespace: $.serviceNamespace,
			spanCount: CH.sum($.spans),
			requestCount: CH.sum($.requests),
			logCount: CH.sum($.logs),
			hours: hourArray("hour"),
			hourRequests: hourArray("requests"),
			hourFailedRequests: hourArray("failedRequests"),
			hourSlowestMs: hourArray("slowestMs"),
			hourLogs: hourArray("logs"),
			hourWarnLogs: hourArray("warnLogs"),
		}))
		.groupBy("serviceName", "serviceNamespace")
		.orderBy(["serviceName", "asc"])
		.format("JSON")
}

/** A row when the rollup already held the org's spans on the day before the window, so it covers it. */
export function userActivityCoverageQuery() {
	const start = utcHourFloor("startTime")
	return from(Datasources.userActivityHourly)
		.select(($) => ({ hour: $.Hour }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Hour.gte(CH.compileTypedFnCall("subtractDays", CH.schemaOf(start), start, CH.lit(1))),
			$.Hour.lt(start),
			$.SpanCount.gt(0),
		])
		.limit(1)
		.format("JSON")
}

export interface UserActivitySummaryOutput {
	readonly spanCount: number
	readonly errorSpanCount: number
	readonly requestCount: number
	readonly failedRequestCount: number
	readonly traceCount: number
	readonly sessionCount: number
	readonly p50DurationMs: number
	readonly p95DurationMs: number
	readonly logCount: number
	readonly warnLogCount: number
	readonly errorLogCount: number
	readonly topRoutes: ReadonlyArray<string>
	readonly topRouteCounts: ReadonlyArray<number>
	/** Requests per hour, paired with the counts below. */
	readonly requestHours: ReadonlyArray<number>
	readonly requestHourCounts: ReadonlyArray<number>
	readonly firstSeen: DateTime.Utc
	readonly lastSeen: DateTime.Utc
}

// sumMap keeps only non-zero sums, so an hour with logs and no requests drops out.
const REQUESTS_BY_HOUR_SQL = "sumMap([toUInt32(toUnixTimestamp(Hour))], [toUInt64(RequestCount)])"

// Non-entry spans and logs write '' into the top-k; it is not a route.
const TOP_ROUTES_SQL = "arrayFilter(x -> x.1 != '', approx_top_kMerge(10)(TopRoutes))"

/** Always one row: no GROUP BY, so a user with nothing in the window reads as zeros. */
export function userActivitySummaryQuery(opts: UserScopeOpts) {
	return from(Datasources.userActivityHourly)
		.select(($) => ({
			spanCount: CH.sum($.SpanCount),
			errorSpanCount: CH.sum($.ErrorSpanCount),
			requestCount: CH.sum($.RequestCount),
			failedRequestCount: CH.sum($.FailedRequestCount),
			traceCount: CH.rawExpr("uniqIfMerge(TraceIds)", T.uint64),
			sessionCount: CH.rawExpr("uniqIfMerge(SessionIds)", T.uint64),
			p50DurationMs: requestQuantileMs(1),
			p95DurationMs: requestQuantileMs(2),
			logCount: CH.sum($.LogCount),
			warnLogCount: CH.sum($.WarnLogCount),
			errorLogCount: CH.sum($.ErrorLogCount),
			topRoutes: CH.rawExpr<ReadonlyArray<string>>(
				`arrayMap(x -> x.1, ${TOP_ROUTES_SQL})`,
				T.array(T.string),
			),
			topRouteCounts: CH.rawExpr<ReadonlyArray<number>>(
				`arrayMap(x -> x.2, ${TOP_ROUTES_SQL})`,
				T.array(T.uint64),
			),
			requestHours: CH.rawExpr<ReadonlyArray<number>>(
				`tupleElement(${REQUESTS_BY_HOUR_SQL}, 1)`,
				T.array(T.uint32),
			),
			requestHourCounts: CH.rawExpr<ReadonlyArray<number>>(
				`tupleElement(${REQUESTS_BY_HOUR_SQL}, 2)`,
				T.array(T.uint64),
			),
			firstSeen: CH.min_($.FirstSeen),
			lastSeen: CH.max_($.LastSeen),
		}))
		.where(($) => [...activityWindow($, opts), $.UserId.eq(opts.userId)])
		.format("JSON")
}

/**
 * The latest `user.name` and `user.email` the user's spans and logs carried (migration 0065), `''`
 * when none did, and when (epoch seconds, 0 for never). Always one row.
 */
export function userActivityIdentityQuery(opts: UserScopeOpts) {
	return from(Datasources.userActivityHourly)
		.select(($) => ({
			name: CH.rawExpr<string>("argMaxIfMerge(UserName)", T.string),
			email: CH.rawExpr<string>("argMaxIfMerge(UserEmail)", T.string),
			nameAt: CH.compileTypedFnCall("toFloat64", T.float64.schema, CH.max_($.UserNameAt)),
			emailAt: CH.compileTypedFnCall("toFloat64", T.float64.schema, CH.max_($.UserEmailAt)),
		}))
		.where(($) => [...activityWindow($, opts), $.UserId.eq(opts.userId)])
		.format("JSON")
}

export interface UserActivityTotalsOpts extends UserNamespaceScope {
	readonly userIds: readonly string[]
	/** Read each user's busiest route; off, `topRoute` is `''`. Its state dwarfs every other column. */
	readonly topRoutes?: boolean
}

export function userActivityTotalsQuery(opts: UserActivityTotalsOpts) {
	return from(Datasources.userActivityHourly)
		.select(($) => ({
			userId: $.UserId,
			requestCount: CH.sum($.RequestCount),
			failedRequestCount: CH.sum($.FailedRequestCount),
			errorSpanCount: CH.sum($.ErrorSpanCount),
			logCount: CH.sum($.LogCount),
			errorLogCount: CH.sum($.ErrorLogCount),
			firstSeen: CH.min_($.FirstSeen),
			lastSeen: CH.max_($.LastSeen),
			topRoute:
				opts.topRoutes === true
					? CH.rawExpr<string>(`tupleElement(arrayElement(${TOP_ROUTES_SQL}, 1), 1)`, T.string)
					: CH.lit(""),
			requestHours: CH.rawExpr<ReadonlyArray<number>>(
				`tupleElement(${REQUESTS_BY_HOUR_SQL}, 1)`,
				T.array(T.uint32),
			),
			requestHourCounts: CH.rawExpr<ReadonlyArray<number>>(
				`tupleElement(${REQUESTS_BY_HOUR_SQL}, 2)`,
				T.array(T.uint64),
			),
		}))
		.where(($) => [
			...activityWindow($, opts),
			opts.userIds.length > 0 ? CH.inList($.UserId, opts.userIds) : NEVER,
		])
		.groupBy("userId")
		.limit(opts.userIds.length)
		.format("JSON")
}

export interface UserRawReadOpts extends UserScopeOpts {
	/** The services `userActivitySlicesQuery` returned; `startTime`/`endTime` span its hours. */
	readonly serviceNames: readonly string[]
	/** The stretches inside the window that hold the rows, `[start, end)`; absent reads all of it. */
	readonly stretches?: ReadonlyArray<readonly [start: string, end: string]>
	readonly limit?: number
	readonly offset?: number
}

/** `user.id`, else `enduser.id`, as plain map equalities so the attribute-value bloom index applies. */
const traceUserCondition = ($: TraceColumns, userId: string) =>
	CH.or(
		$.SpanAttributes.get("user.id").eq(userId),
		CH.and($.SpanAttributes.get("user.id").eq(""), $.SpanAttributes.get("enduser.id").eq(userId)),
	)

const logUserCondition = ($: LogColumns, userId: string) =>
	CH.or(
		$.LogAttributes.get("user.id").eq(userId),
		CH.and($.LogAttributes.get("user.id").eq(""), $.LogAttributes.get("enduser.id").eq(userId)),
	)

const servicesCondition = (column: CH.Expr<string>, serviceNames: readonly string[]) =>
	serviceNames.length > 0 ? CH.inList(column, serviceNames) : NEVER

/** Plain ranges on the sort key's time, so the hours between two stretches are pruned, not filtered. */
const stretchCondition = (at: CH.Expr<DateTime.Utc>, stretches: UserRawReadOpts["stretches"]) =>
	stretches !== undefined && Arr.isReadonlyArrayNonEmpty(stretches)
		? Arr.reduce(
				Arr.tailNonEmpty(stretches),
				withinStretch(at, Arr.headNonEmpty(stretches)),
				(any, stretch) => any.or(withinStretch(at, stretch)),
			)
		: undefined

const withinStretch = (at: CH.Expr<DateTime.Utc>, [start, end]: readonly [string, string]) =>
	at.gte(exactDateTime64(start)).and(at.lt(exactDateTime64(end)))

export interface UserTraceOutput {
	readonly traceId: string
	readonly spanId: string
	readonly timestamp: DateTime.Utc
	readonly serviceName: string
	readonly spanName: string
	readonly spanKind: string
	readonly durationMs: number
	readonly statusCode: string
	readonly isRoot: number
	/** The HTTP attributes that name the request (`ROOT_SPAN_ATTR_KEYS`), `''` for an absent one. */
	readonly attributes: Readonly<Record<string, string>>
}

export interface UserTracesOpts extends UserRawReadOpts {
	readonly errorsOnly?: boolean
	/** Only failed requests and those at least this slow: the Activity timeline's notable ones. */
	readonly notableSlowerThanMs?: number
}

/** The user's entry-point spans (Server/Consumer or root), newest first. One per request, not per trace. */
export function userTracesQuery(opts: UserTracesOpts) {
	return from(Datasources.traces)
		.select(($) => ({
			traceId: $.TraceId,
			spanId: $.SpanId,
			timestamp: $.Timestamp,
			serviceName: $.ServiceName,
			spanName: displaySpanName($),
			spanKind: $.SpanKind,
			durationMs: $.Duration.div(1000000),
			statusCode: $.StatusCode,
			isRoot: CH.if_($.ParentSpanId.eq(""), CH.lit(1), CH.lit(0)),
			attributes: buildProjectedMapExpr(ROOT_SPAN_ATTR_KEYS, "SpanAttributes"),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			servicesCondition($.ServiceName, opts.serviceNames),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			stretchCondition($.Timestamp, opts.stretches),
			namespaceCondition($.ResourceAttributes.get("service.namespace"), opts),
			$.IsEntryPoint.eq(1),
			traceUserCondition($, opts.userId),
			opts.errorsOnly === true ? $.StatusCode.eq("Error") : undefined,
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(opts.notableSlowerThanMs), (notableSlowerThanMs) =>
					CH.or(
						$.StatusCode.eq("Error"),
						$.Duration.gte(Num.multiply(notableSlowerThanMs, 1_000_000)),
					),
				),
			),
		])
		.orderBy(["timestamp", "desc"], ["spanId", "asc"])
		.limit(opts.limit ?? 100)
		.offset(opts.offset ?? 0)
		.format("JSON")
}

export interface UserOperationOutput {
	readonly serviceName: string
	readonly spanName: string
	/** `GET`, `''` for a span that is not HTTP. */
	readonly method: string
	/** The host an outgoing request called, `''` for one the service served. */
	readonly host: string
	/** The endpoint: `http.route`, else `url.template`, else the path with its ids as `:id`. */
	readonly route: string
	readonly requestCount: number
	readonly errorCount: number
	readonly p50DurationMs: number | null
	readonly p95DurationMs: number | null
	readonly lastSeen: DateTime.Utc
}

const firstAttribute = (...keys: ReadonlyArray<string>) =>
	`coalesce(${Arr.join(
		Arr.map(keys, (key) => `nullIf(SpanAttributes['${key}'], '')`),
		", ",
	)}, '')`

const URL_SQL = firstAttribute("url.full", "http.url")
/** Legacy first, as `httpRequestMethodExpr` and the span filters read it, so a row and its link agree. */
const METHOD_SQL = `upper(${firstAttribute("http.method", "http.request.method")})`
const PATH_SQL = `coalesce(nullIf(SpanAttributes['url.path'], ''), nullIf(cutQueryString(SpanAttributes['http.target']), ''), nullIf(path(${URL_SQL}), ''), '')`

/** A path segment that is an id: a number, a uuid, long hex, or a prefixed id (`usr_2f9a...`). */
const ID_SEGMENT =
	"^([0-9]+|[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|[0-9a-fA-F]{16,}|[A-Za-z]+_[0-9A-Za-z]{10,})$"

/** Many SDKs name a span only `GET` or `HTTP GET`; the semantic conventions still carry its route. */
const ROUTE_SQL = `if(${METHOD_SQL} = '', '', coalesce(nullIf(SpanAttributes['http.route'], ''), nullIf(SpanAttributes['url.template'], ''), arrayStringConcat(arrayMap(s -> if(match(s, '${ID_SEGMENT}'), ':id', s), splitByChar('/', ${PATH_SQL})), '/')))`

/**
 * Named only on an outgoing request, whose path alone does not say which service it called.
 * `domainRFC`, as `domain` reads no host from a URL with credentials.
 */
const HOST_SQL = `if(${METHOD_SQL} = '' OR SpanKind != 'Client', '', coalesce(nullIf(domainRFC(${URL_SQL}), ''), ${firstAttribute("server.address", "net.peer.name")}))`

/** One name per endpoint: a span name can carry the concrete path, which would split its ids into rows. */
const ENDPOINT_NAME_SQL = `concat(${METHOD_SQL}, ' ', ${ROUTE_SQL})`

/** The user's requests grouped by endpoint (service, method, host and route; else span name), busiest first. */
export function userOperationsQuery(opts: UserRawReadOpts) {
	return (
		from(Datasources.traces)
			.select(($) => ({
				serviceName: $.ServiceName,
				spanName: CH.if_(
					CH.rawExpr<string>(ROUTE_SQL, T.string).eq(""),
					displaySpanName($),
					CH.rawExpr<string>(ENDPOINT_NAME_SQL, T.string),
				),
				method: CH.rawExpr<string>(METHOD_SQL, T.string),
				host: CH.rawExpr<string>(HOST_SQL, T.string),
				route: CH.rawExpr<string>(ROUTE_SQL, T.string),
				requestCount: CH.count(),
				errorCount: CH.countIf($.StatusCode.eq("Error")),
				p50DurationMs: CH.quantile(0.5)($.Duration).div(1_000_000),
				p95DurationMs: CH.quantile(0.95)($.Duration).div(1_000_000),
				lastSeen: CH.max_($.Timestamp),
			}))
			.where(($) => [
				$.OrgId.eq(orgIdParam),
				servicesCondition($.ServiceName, opts.serviceNames),
				$.Timestamp.gte(param.dateTime("startTime")),
				$.Timestamp.lte(param.dateTime("endTime")),
				stretchCondition($.Timestamp, opts.stretches),
				namespaceCondition($.ResourceAttributes.get("service.namespace"), opts),
				$.IsEntryPoint.eq(1),
				traceUserCondition($, opts.userId),
			])
			.groupBy("serviceName", "spanName", "method", "host", "route")
			// Every group key, so a tie at the limit keeps the same rows on each read.
			.orderBy(
				["requestCount", "desc"],
				["spanName", "asc"],
				["route", "asc"],
				["serviceName", "asc"],
				["method", "asc"],
				["host", "asc"],
			)
			.limit(opts.limit ?? 50)
			.format("JSON")
	)
}

export interface UserLogOutput {
	readonly timestamp: DateTime.Utc
	readonly serviceName: string
	readonly severityText: string
	readonly severityNumber: number
	readonly body: string
	readonly traceId: string
	readonly spanId: string
}

/** The user's log lines, newest first. `minSeverity` is an OTel SeverityNumber (13 = WARN). */
export function userLogsQuery(opts: UserRawReadOpts & { readonly minSeverity?: number }) {
	return from(Datasources.logs)
		.select(($) => ({
			timestamp: $.Timestamp,
			serviceName: $.ServiceName,
			severityText: $.SeverityText,
			severityNumber: $.SeverityNumber,
			body: $.Body,
			traceId: $.TraceId,
			spanId: $.SpanId,
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			// TimestampTime prunes partitions; Timestamp is in the sort key after OrgId.
			$.TimestampTime.gte(utcSecondsParam("startTime")),
			$.TimestampTime.lte(utcSecondsParam("endTime")),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			stretchCondition($.Timestamp, opts.stretches),
			servicesCondition($.ServiceName, opts.serviceNames),
			namespaceCondition($.ResourceAttributes.get("service.namespace"), opts),
			logUserCondition($, opts.userId),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(opts.minSeverity), (minSeverity) =>
					$.SeverityNumber.gte(minSeverity),
				),
			),
		])
		.orderBy(
			["timestamp", "desc"],
			["spanId", "asc"],
			["body", "asc"],
			["traceId", "asc"],
			["serviceName", "asc"],
			["severityNumber", "asc"],
			["severityText", "asc"],
		)
		.limit(opts.limit ?? 200)
		.offset(opts.offset ?? 0)
		.format("JSON")
}

// Issues read `error_events.UserId` (migration 0057), which only occurrences ingested since carry.

/** Only decimal UInt64 hashes live in the warehouse; alert/integration keys would abort `toUInt64`. */
const fingerprintHashesCondition = (column: CH.Expr<number>, hashes: readonly string[]) => {
	const usable = Arr.filter(hashes, (hash) => /^[0-9]+$/.test(hash))
	return usable.length > 0
		? CH.inExprList(
				column,
				Arr.map(usable, (hash) => CH.toUInt64(CH.lit(hash))),
			)
		: NEVER
}

export interface UserIssueOutput {
	readonly fingerprintHash: string
	readonly serviceName: string
	readonly exceptionType: string
	readonly exceptionMessage: string
	readonly errorLabel: string
	readonly hits: number
	readonly firstSeen: DateTime.Utc
	readonly lastSeen: DateTime.Utc
}

/**
 * One user's error scope. `error_events` has no namespace, so a namespace scope arrives as the
 * services the caller resolved for it; absent is every service. No rollup is read, so a cluster
 * without `user_activity_hourly` still scopes its issues.
 */
export interface UserIssueScope {
	readonly userId: string
	readonly serviceNames?: readonly string[]
}

const userErrorRows = (
	$: ColumnAccessor<typeof Datasources.errorEventsByTime.columns>,
	opts: UserIssueScope,
) => [
	$.OrgId.eq(orgIdParam),
	$.Timestamp.gte(utcSecondsParam("startTime")),
	$.Timestamp.lte(utcSecondsParam("endTime")),
	$.UserId.eq(opts.userId),
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(opts.serviceNames), (serviceNames) =>
			CH.inList($.ServiceName, serviceNames),
		),
	),
]

/** The issues (by FingerprintHash, as the errors queries key them) one user hit, most hits first. */
export function userIssuesQuery(opts: UserIssueScope & { readonly limit?: number }) {
	return from(Datasources.errorEventsByTime)
		.select(($) => ({
			fingerprintHash: CH.toString_($.FingerprintHash),
			serviceName: CH.argMax($.ServiceName, $.Timestamp),
			exceptionType: CH.argMax($.ExceptionType, $.Timestamp),
			exceptionMessage: CH.argMax($.ExceptionMessage, $.Timestamp),
			errorLabel: CH.argMax($.ErrorLabel, $.Timestamp),
			hits: CH.count(),
			firstSeen: CH.min_($.Timestamp),
			lastSeen: CH.max_($.Timestamp),
		}))
		.where(($) => userErrorRows($, opts))
		.groupBy("fingerprintHash")
		.orderBy(["hits", "desc"], ["lastSeen", "desc"])
		.limit(opts.limit ?? 50)
		.format("JSON")
}

export interface UserIssueTotalsOutput {
	readonly hits: number
	/** Distinct error fingerprints; not named for them, as identity-looking 64-bit columns must be strings. */
	readonly errorGroups: number
}

/** All of the user's error occurrences and distinct fingerprints, uncapped, for the profile totals. */
export function userIssueTotalsQuery(opts: UserIssueScope) {
	return from(Datasources.errorEventsByTime)
		.select(($) => ({ hits: CH.count(), errorGroups: CH.uniqExact($.FingerprintHash) }))
		.where(($) => userErrorRows($, opts))
		.format("JSON")
}

export interface IssueAffectedUsersOpts {
	/** The issue's own fingerprint plus any aliases it owns. */
	readonly fingerprintHashes: readonly string[]
	readonly limit?: number
}

export interface IssueAffectedUserOutput {
	readonly userId: string
	readonly hits: number
	readonly lastSeen: DateTime.Utc
}

/** The users an issue hit most, on `error_events`' (OrgId, FingerprintHash) prefix. */
export function issueAffectedUsersQuery(opts: IssueAffectedUsersOpts) {
	return from(Datasources.errorEvents)
		.select(($) => ({
			userId: $.UserId,
			hits: CH.count(),
			lastSeen: CH.max_($.Timestamp),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			fingerprintHashesCondition($.FingerprintHash, opts.fingerprintHashes),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			$.UserId.neq(""),
		])
		.groupBy("userId")
		.orderBy(["hits", "desc"], ["userId", "asc"])
		.limit(opts.limit ?? 20)
		.format("JSON")
}

export interface IssueAffectedUserCountOutput {
	readonly affectedUsers: number
	readonly hitsWithUser: number
	readonly hits: number
}

/** Distinct users an issue hit, and how many of its hits named a user at all (coverage). */
export function issueAffectedUserCountQuery(opts: Pick<IssueAffectedUsersOpts, "fingerprintHashes">) {
	return from(Datasources.errorEvents)
		.select(($) => ({
			affectedUsers: CH.uniqIf($.UserId, $.UserId.neq("")),
			hitsWithUser: CH.countIf($.UserId.neq("")),
			hits: CH.count(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			fingerprintHashesCondition($.FingerprintHash, opts.fingerprintHashes),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
		])
		.format("JSON")
}

/** A time param floored to its UTC day, the grain of `user_activity_daily`. */
export const utcDayFloor = <N extends string>(name: N) =>
	CH.compileTypedFnCall("toStartOfDay", T.dateTime.schema, CH.toDateTime(utcSecondsParam(name)))

export interface UserActivityDayOutput {
	/** The UTC day, `YYYY-MM-DD`. */
	readonly day: string
	readonly requestCount: number
	readonly failedRequestCount: number
	readonly errorLogCount: number
	readonly sessionCount: number
}

/**
 * One row per UTC day the user was active in the window, for the activity calendar. Reads the
 * daily rollup (migration 0070), which keeps a year; the window's ends snap to whole days.
 */
export function userActivityDaysQuery(opts: UserScopeOpts) {
	return from(Datasources.userActivityDaily)
		.select(($) => ({
			day: CH.rawExpr<string>("toString(toDate(Day))", T.string),
			requestCount: CH.sum($.RequestCount),
			failedRequestCount: CH.sum($.FailedRequestCount),
			errorLogCount: CH.sum($.ErrorLogCount),
			sessionCount: CH.rawExpr("uniqIfMerge(SessionIds)", T.uint64),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			namespaceCondition($.ServiceNamespace, opts),
			$.UserId.eq(opts.userId),
			$.Day.gte(utcDayFloor("startTime")),
			$.Day.lte(utcDayFloor("endTime")),
		])
		.groupBy("day")
		.orderBy(["day", "asc"])
		.format("JSON")
}
