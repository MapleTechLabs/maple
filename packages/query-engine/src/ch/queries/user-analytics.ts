// Analytics over identified end users (`/users?view=analytics`): who was active each day, who
// came back, and who left.
//
// Every read is over `user_active_days`: one row per user, month, service and origin, whose `Days`
// bitmask holds the UTC days of that month the user was active on. Spans and logs carrying
// `user.id` arrive as 'telemetry' rows and product events with a `user_id` as 'events' rows; a user
// is active on a day when either holds its bit. A year of one user is a dozen rows per service, so
// a read that looks a year back for "first seen" costs users times months, not days or events.
//
// An org can still hold tens of millions of users. The table spreads users over 1024 buckets by a
// hash of the id, and a scope's `buckets` reads the first few: that share of the users, each with
// every one of its days, so each count is that share of the whole and every rate stays a rate.
// `usersActiveRowsQuery` sizes an org from one bucket and `userAnalyticsBuckets` picks the share.
//
// "New" means first seen EVER, not first seen in the window: reading the first day inside the
// window instead would count every existing user as new on its first day, and put them all in
// the window's first cohort.
//
// The per-user arrays are raw SQL (`bitPositionsToArray`, zipped `arrayMap`), which the builder
// cannot express. Every column the raw strings name is one the same query projects, and the only
// values written into them are whole numbers: days counted from 1970-01-01, and a period count.

import { floor, log2 } from "@maple/math"
import * as CH from "@maple-dev/effect-orm/expr"
import { type ColumnAccessor, from, fromQuery, unionAll } from "@maple-dev/effect-orm/clickhouse"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { Number as Num, Array as Arr, Schema, String as Str } from "effect"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { formatWarehouseDateTime } from "../../datetime"
import { CHNumber } from "../schema"
import { orgIdParam } from "../tables"

const { telemetry: TELEMETRY, events: EVENTS } = Datasources.USER_ACTIVE_DAYS_ORIGINS

/** The buckets the table spreads users over. */
export const USER_ANALYTICS_BUCKETS = Datasources.USER_ACTIVE_DAYS_BUCKETS

/** Where the users' activity may come from. */
export interface UserAnalyticsScope {
	/** The namespaces in effect (the org pin, else the rail's picks); empty is every namespace. */
	readonly namespaces: ReadonlyArray<string>
	/** The picked services; empty is every service under `namespaces`. */
	readonly services: ReadonlyArray<string>
	/**
	 * The services a product event may name and be in scope: events carry a service and no
	 * namespace, so the caller resolves the namespaces to services. `undefined` is every event,
	 * browser events (which name no service) included; an empty list is none.
	 */
	readonly eventServices?: ReadonlyArray<string> | undefined
	/**
	 * How many of the table's buckets to read, from the first: that share of the users. Absent,
	 * or all of them, reads every user. The reader scales its counts by {@link userAnalyticsScale}.
	 */
	readonly buckets?: number | undefined
}

/** `buckets` held to a whole number of the table's buckets; anything else reads them all. */
const bucketsRead = (buckets: number | undefined): number =>
	buckets !== undefined && Number.isInteger(buckets) && buckets >= 1 && buckets < USER_ANALYTICS_BUCKETS
		? buckets
		: USER_ANALYTICS_BUCKETS

/** What a count read from `buckets` buckets is multiplied by to estimate the whole. */
export const userAnalyticsScale = (buckets: number | undefined): number =>
	Num.divideUnsafe(USER_ANALYTICS_BUCKETS, bucketsRead(buckets))

/** The stored rows a read may fold before it reads a share of the users instead. */
export const USER_ANALYTICS_MAX_ROWS = 2_000_000

/**
 * How many buckets a read takes of an org whose first bucket holds `sampleRows` rows: all of
 * them while the whole stays under {@link USER_ANALYTICS_MAX_ROWS}, else the largest power of two
 * that does. A power of two, so an org growing a little keeps its share from one read to the next.
 */
export const userAnalyticsBuckets = (sampleRows: number): number => {
	const rows = Num.multiply(Num.ReducerMax.combine(0, sampleRows), USER_ANALYTICS_BUCKETS)
	if (rows <= USER_ANALYTICS_MAX_ROWS) return USER_ANALYTICS_BUCKETS
	const share = Num.divideUnsafe(Num.multiply(USER_ANALYTICS_BUCKETS, USER_ANALYTICS_MAX_ROWS), rows)
	return Num.ReducerMax.combine(1, 2 ** floor(log2(share)))
}

export type UserAnalyticsInterval = "day" | "week" | "month"

/** The most periods a retention grid follows a cohort for. */
export const USER_RETENTION_MAX_PERIODS = 26

/** How many days an active day counts toward a trailing count: its own and the 27 after it. */
export const USER_ACTIVE_TRAILING_DAYS = 28

/** The last day a ClickHouse `Date` holds, counted from 1970-01-01. */
const LAST_EPOCH_DAY = 65_535

/**
 * A day counted from 1970-01-01 as a ClickHouse `Date`: `toDate` reads a number under 65536 as
 * exactly that. Anything but such a whole number reads as day 0, so no caller can write SQL here.
 */
const dateLiteral = (epochDay: number): string =>
	`toDate(${Number.isInteger(epochDay) && epochDay >= 0 && epochDay <= LAST_EPOCH_DAY ? epochDay : 0})`

/** The interval a `Date` falls in, as the `Date` it starts on (a week starts on Monday). */
const bucketOf = (interval: UserAnalyticsInterval, day: string): string => {
	switch (interval) {
		case "day":
			return day
		case "week":
			return `toStartOfWeek(${day}, 1)`
		case "month":
			return `toStartOfMonth(${day})`
	}
}

/** The start of the interval `steps` after (or before) the one starting at `bucket`. */
const bucketShift = (interval: UserAnalyticsInterval, bucket: string, steps: number): string => {
	switch (interval) {
		case "day":
			return `(${bucket} + ${steps})`
		case "week":
			return `(${bucket} + ${Num.multiply(steps, 7)})`
		case "month":
			return `addMonths(${bucket}, ${steps})`
	}
}

/** Whole intervals from one bucket to a later one. */
const periodsBetween = (interval: UserAnalyticsInterval, from: string, to: string): string => {
	switch (interval) {
		case "day":
			return `dateDiff('day', ${from}, ${to})`
		case "week":
			return `intDiv(dateDiff('day', ${from}, ${to}), 7)`
		case "month":
			return `dateDiff('month', ${from}, ${to})`
	}
}

/** An array of `Date`s as the intervals they fall in; a user's days repeat an interval, so readers fold them. */
const bucketsOf = (interval: UserAnalyticsInterval, days: string): string =>
	interval === "day" ? days : `arrayMap(d -> ${bucketOf(interval, "d")}, ${days})`

/** A row's active days from `fromDay` to `toDay`, as `Date`s. Bit `i` of `Days` is the month's day `i + 1`. */
const daysOfRow = (fromDay: number, toDay: number): string =>
	`arrayFilter(d -> d >= ${dateLiteral(fromDay)} AND d <= ${dateLiteral(toDay)}, arrayMap(i -> toDate(Month, 'UTC') + toUInt16(i), bitPositionsToArray(Days)))`

/** The months holding `fromDay` to `toDay`: the partitions and the key prefix a read touches. */
const monthsBetween = (fromDay: number, toDay: number): CH.Condition =>
	CH.rawCond(
		`Month >= toDateTime(toStartOfMonth(${dateLiteral(fromDay)}), 'UTC') AND Month <= toDateTime(${dateLiteral(toDay)}, 'UTC')`,
	)

type ActiveDaysColumns = ColumnAccessor<typeof Datasources.userActiveDays.columns>

/** The share of the users a scope reads; no condition when that is all of them. */
const inBuckets = (buckets: number | undefined) =>
	bucketsRead(buckets) === USER_ANALYTICS_BUCKETS
		? undefined
		: CH.rawCond(`Bucket < ${bucketsRead(buckets)}`)

/** The rows in scope: a telemetry row by its own namespace and service, an event row by its service. */
const inScope = ($: ActiveDaysColumns, scope: UserAnalyticsScope) => {
	if (scope.namespaces.length === 0 && scope.services.length === 0 && scope.eventServices === undefined)
		return undefined
	const telemetry = CH.and(
		$.Origin.eq(TELEMETRY),
		scope.namespaces.length === 0 ? undefined : CH.inList($.ServiceNamespace, scope.namespaces),
		scope.services.length === 0 ? undefined : CH.inList($.ServiceName, scope.services),
	)
	if (scope.eventServices !== undefined && scope.eventServices.length === 0) return telemetry
	return CH.or(
		telemetry,
		CH.and(
			$.Origin.eq(EVENTS),
			scope.eventServices === undefined ? undefined : CH.inList($.ServiceName, scope.eventServices),
		),
	)
}

/**
 * One row per stored row with a day from `fromDay` to `toDay`: the user, hashed (a read only tells
 * users apart), and those days. A user active on two services is two rows, so readers fold the
 * days per user and never count rows.
 */
const activeRows = (scope: UserAnalyticsScope, fromDay: number, toDay: number) => {
	const rows = from(Datasources.userActiveDays)
		.select(() => ({
			userKey: CH.untypedExpr("cityHash64(UserId)"),
			activeDays: CH.untypedExpr(daysOfRow(fromDay, toDay)),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			monthsBetween(fromDay, toDay),
			inScope($, scope),
			inBuckets(scope.buckets),
		])
	return fromQuery(rows, "active_rows")
}

// --- sizing ---------------------------------------------------------------------------------------

export interface UsersActiveRowsOpts {
	/** The first and last UTC day a read would reach, counted from 1970-01-01. */
	readonly fromDay: number
	readonly toDay: number
}

export const usersActiveRowsRowSchema = Schema.Struct({ rows: CHNumber })
export type UsersActiveRowsOutput = typeof usersActiveRowsRowSchema.Type

/**
 * `{ rows }`: the stored rows of the scope's first bucket over the months a read would touch, a
 * 1024th of what that read would fold. It seeks one bucket per service, so it is cheap on any org.
 * `scope.buckets` is not read: this is what decides it ({@link userAnalyticsBuckets}).
 */
export function usersActiveRowsQuery(scope: UserAnalyticsScope, opts: UsersActiveRowsOpts) {
	return from(Datasources.userActiveDays)
		.select(() => ({ rows: CH.count() }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			monthsBetween(opts.fromDay, opts.toDay),
			inScope($, scope),
			CH.rawCond("Bucket = 0"),
		])
		.format("JSON")
}

const HAS_DAYS = CH.rawCond("notEmpty(activeDays)")

// --- active users ---------------------------------------------------------------------------------

export interface UsersActiveSeriesOpts {
	/** The series' first and last UTC day, counted from 1970-01-01. */
	readonly startDay: number
	readonly endDay: number
}

export const usersActiveSeriesRowSchema = Schema.Struct({
	/** The UTC day, `YYYY-MM-DD`. */
	day: Schema.String,
	/** Users active that day. */
	daily: CHNumber,
	/** How the count of users active in the 7 and the 28 days ending on a day moves on this one. */
	weeklyChange: CHNumber,
	monthlyChange: CHNumber,
})
export type UsersActiveSeriesOutput = typeof usersActiveSeriesRowSchema.Type

/** A user's unbroken stretches of counting toward a `span`-day trailing count, as its starts and ends. */
const trailingEdges = (span: number, start: string, slot: 3 | 4): ReadonlyArray<string> => {
	const tuple = (day: string, change: number) =>
		`(${day}, toInt8(0), ${slot === 3 ? `toInt8(${change}), toInt8(0)` : `toInt8(0), toInt8(${change})`})`
	return [
		`arrayMap(d -> ${tuple(`greatest(d, ${start})`, 1)}, arrayFilter((d, p) -> d - p >= ${span}, ds, before))`,
		`arrayMap(d -> ${tuple(`greatest(d + ${span}, ${start})`, -1)}, arrayFilter((d, n) -> n - d >= ${span}, ds, after))`,
	]
}

/**
 * `{ day, daily, weeklyChange, monthlyChange }` per day something moves on, oldest first. The
 * trailing counts come as changes, summed from `startDay` by {@link usersActiveSeries}: a user
 * counts toward one from an active day to `span - 1` days after its last, so each such stretch is
 * +1 where it starts and -1 the day after it ends. A stretch already running on `startDay` starts
 * there, which is why the read begins 27 days earlier.
 */
export function usersActiveSeriesQuery(scope: UserAnalyticsScope, opts: UsersActiveSeriesOpts) {
	const start = dateLiteral(opts.startDay)
	const perUser = activeRows(
		scope,
		Num.increment(Num.subtract(opts.startDay, USER_ACTIVE_TRAILING_DAYS)),
		opts.endDay,
	)
		.select(($) => ({
			userKey: $.userKey,
			ds: CH.untypedExpr("arraySort(groupUniqArrayArray(activeDays))"),
		}))
		.where(() => [HAS_DAYS])
		.groupBy("userKey")
	// Each array is zipped into the lambdas, never captured: a captured array is copied per element.
	const changes = fromQuery(perUser, "per_user").select(() => ({
		before: CH.untypedExpr("arrayPushFront(arrayPopBack(ds), toDate(0))"),
		after: CH.untypedExpr(`arrayPushBack(arrayPopFront(ds), toDate(${LAST_EPOCH_DAY}))`),
		change: CH.untypedExpr(
			`arrayJoin(arrayConcat(${Arr.join(
				[
					`arrayMap(d -> (d, toInt8(1), toInt8(0), toInt8(0)), arrayFilter(d -> d >= ${start}, ds))`,
					...trailingEdges(7, start, 3),
					...trailingEdges(USER_ACTIVE_TRAILING_DAYS, start, 4),
				],
				", ",
			)}))`,
		),
	}))
	return fromQuery(changes, "changes")
		.select(() => ({
			day: CH.rawExpr<string>("toString(change.1)", T.string),
			daily: CH.rawExpr<number>("sum(change.2)", T.int64),
			weeklyChange: CH.rawExpr<number>("sum(change.3)", T.int64),
			monthlyChange: CH.rawExpr<number>("sum(change.4)", T.int64),
		}))
		.where(() => [CH.rawCond(`change.1 <= ${dateLiteral(opts.endDay)}`)])
		.groupBy("day")
		.orderBy(["day", "asc"])
		.format("JSON")
}

const DAY_MS = 86_400_000

/**
 * Every day from `startDay` to `endDay` with its three counts, from {@link usersActiveSeriesQuery}'s
 * rows: the trailing counts are the changes summed up to the day.
 */
export const usersActiveSeries = (
	rows: ReadonlyArray<UsersActiveSeriesOutput>,
	opts: UsersActiveSeriesOpts,
): ReadonlyArray<{
	readonly day: string
	readonly daily: number
	readonly weekly: number
	readonly monthly: number
}> => {
	const byDay = new Map(Arr.map(rows, (row) => [row.day, row] as const))
	const days = Arr.makeBy(
		Num.ReducerMax.combine(0, Num.increment(Num.subtract(opts.endDay, opts.startDay))),
		(index) =>
			Str.slice(0, 10)(formatWarehouseDateTime(Num.multiply(Num.sum(opts.startDay, index), DAY_MS))),
	)
	return Arr.mapAccum(days, { weekly: 0, monthly: 0 }, (running, day) => {
		const row = byDay.get(day)
		const next = {
			weekly: Num.sum(running.weekly, row?.weeklyChange ?? 0),
			monthly: Num.sum(running.monthly, row?.monthlyChange ?? 0),
		}
		return [next, { day, daily: row?.daily ?? 0, ...next }] as const
	})[1]
}

// --- engagement -----------------------------------------------------------------------------------

export const usersEngagementRowSchema = Schema.Struct({
	/** A count of active days, 1..28. */
	days: CHNumber,
	/** The users active on exactly that many days. */
	users: CHNumber,
})
export type UsersEngagementOutput = typeof usersEngagementRowSchema.Type

export interface UsersEngagementOpts {
	/** The last of the 28 UTC days counted, from 1970-01-01. */
	readonly endDay: number
}

/**
 * `{ days, users }`: how many users were active on exactly `days` of the 28 days ending on
 * `endDay`. A day count nobody has is not a row.
 */
export function usersEngagementQuery(scope: UserAnalyticsScope, opts: UsersEngagementOpts) {
	const perUser = activeRows(
		scope,
		Num.increment(Num.subtract(opts.endDay, USER_ACTIVE_TRAILING_DAYS)),
		opts.endDay,
	)
		.select(($) => ({
			userKey: $.userKey,
			days: CH.rawExpr<number>("length(groupUniqArrayArray(activeDays))", T.uint64),
		}))
		.where(() => [HAS_DAYS])
		.groupBy("userKey")
	return fromQuery(perUser, "per_user")
		.select(($) => ({ days: $.days, users: CH.count() }))
		.groupBy("days")
		.orderBy(["days", "asc"])
		.format("JSON")
}

// --- lifecycle ------------------------------------------------------------------------------------

export interface UsersLifecycleOpts {
	readonly interval: UserAnalyticsInterval
	/** The window's first and last UTC day, counted from 1970-01-01; buckets holding either are read whole. */
	readonly startDay: number
	readonly endDay: number
	/** The earliest day "first ever seen" looks back to. */
	readonly historyDay: number
}

export const USER_LIFECYCLE_KINDS = [
	"new",
	"reactivated",
	"retained",
	"churned_new",
	"churned_reactivated",
	"churned_retained",
] as const
export type UserLifecycleKind = (typeof USER_LIFECYCLE_KINDS)[number]

export const usersLifecycleRowSchema = Schema.Struct({
	/** The bucket's first day, `YYYY-MM-DD`. */
	bucket: Schema.String,
	kind: Schema.Literals(USER_LIFECYCLE_KINDS),
	users: CHNumber,
})
export type UsersLifecycleOutput = typeof usersLifecycleRowSchema.Type

/**
 * `{ bucket, kind, users }` per bucket of the window. An active user is `new` in the bucket they
 * were first ever seen in, `retained` when also active the bucket before, else `reactivated`. A
 * user active in one bucket and not the next is `churned_*` in that next bucket, by what they
 * were in the one they were last active in.
 *
 * Per user, the buckets are read from two before the window's first: the one before it decides
 * who churned in the first, and the one before that what they were then.
 */
export function usersLifecycleQuery(scope: UserAnalyticsScope, opts: UsersLifecycleOpts) {
	const { interval } = opts
	const firstBucket = bucketOf(interval, dateLiteral(opts.startDay))
	const lastBucket = bucketOf(interval, dateLiteral(opts.endDay))
	const leadIn = bucketShift(interval, firstBucket, -2)
	const perUser = activeRows(scope, opts.historyDay, opts.endDay)
		.select(($) => ({
			userKey: $.userKey,
			firstDay: CH.untypedExpr<string>("min(arrayMin(activeDays))"),
			buckets: CH.untypedExpr(
				`arraySort(groupUniqArrayArray(${bucketsOf(interval, `arrayFilter(d -> d >= ${leadIn}, activeDays)`)}))`,
			),
		}))
		.where(() => [HAS_DAYS])
		.groupBy("userKey")
		// A user last active before the lead-in has nothing to say about the window.
		.having(() => [CH.rawCond("notEmpty(buckets)")])
	// Each array is zipped into the lambdas, never captured: a captured array is copied per element.
	const entries = fromQuery(perUser, "per_user").select(() => ({
		bornIn: CH.untypedExpr(bucketOf(interval, "firstDay")),
		before: CH.untypedExpr("arrayPushFront(arrayPopBack(buckets), toDate('1970-01-01'))"),
		after: CH.untypedExpr("arrayPushBack(arrayPopFront(buckets), toDate('2149-06-06'))"),
		kinds: CH.untypedExpr(
			`arrayMap((b, p) -> multiIf(b = bornIn, 'new', p = ${bucketShift(interval, "b", -1)}, 'retained', 'reactivated'), buckets, before)`,
		),
		entry: CH.untypedExpr(
			`arrayJoin(arrayConcat(arrayZip(buckets, kinds), arrayFilter(t -> t.2 != '', arrayMap((b, k, n) -> if(n = ${bucketShift(interval, "b", 1)}, (b, ''), (${bucketShift(interval, "b", 1)}, concat('churned_', k))), buckets, kinds, after))))`,
		),
	}))
	return fromQuery(entries, "entries")
		.select(() => ({
			bucket: CH.rawExpr<string>("toString(entry.1)", T.string),
			kind: CH.rawExpr<string>("entry.2", T.string),
			users: CH.count(),
		}))
		.where(() => [CH.rawCond(`entry.1 >= ${firstBucket} AND entry.1 <= ${lastBucket}`)])
		.groupBy("bucket", "kind")
		.orderBy(["bucket", "asc"], ["kind", "asc"])
		.format("JSON")
}

// --- retention ------------------------------------------------------------------------------------

export interface UsersRetentionOpts {
	readonly interval: UserAnalyticsInterval
	/** The cohort window's first and last UTC day, counted from 1970-01-01; the buckets holding them are cohorts. */
	readonly startDay: number
	readonly endDay: number
	/** Intervals after the cohort's own to report, held to 1..26. */
	readonly periods: number
	/** The earliest day "first ever seen" looks back to. */
	readonly historyDay: number
}

export const usersRetentionRowSchema = Schema.Struct({
	/** The cohort interval's first day, `YYYY-MM-DD`. */
	cohort: Schema.String,
	/** 0 for the cohort itself; n for the n-th interval after it. */
	period: CHNumber,
	users: CHNumber,
})
export type UsersRetentionOutput = typeof usersRetentionRowSchema.Type

/**
 * `{ cohort, period, users }`, ordered by cohort then period. A cohort is the users first ever
 * seen in its interval; period 0 is its size and period n the users of it active again n
 * intervals later. A cohort with nobody in it is not a row, and a period nobody came back in is
 * not one either, so the reader fills zeros.
 */
export function usersRetentionQuery(scope: UserAnalyticsScope, opts: UsersRetentionOpts) {
	const periods = Number.isInteger(opts.periods)
		? Num.ReducerMin.combine(USER_RETENTION_MAX_PERIODS, Num.ReducerMax.combine(1, opts.periods))
		: 1
	const { interval } = opts
	const firstCohort = bucketOf(interval, dateLiteral(opts.startDay))
	const lastCohort = bucketOf(interval, dateLiteral(opts.endDay))
	const perUser = activeRows(scope, opts.historyDay, opts.endDay)
		.select(($) => ({
			userKey: $.userKey,
			firstDay: CH.untypedExpr<string>("min(arrayMin(activeDays))"),
			// A return before the first cohort cannot follow any cohort, and would only grow the array.
			buckets: CH.untypedExpr(
				`groupUniqArrayArray(${bucketsOf(interval, `arrayFilter(d -> d >= ${firstCohort}, activeDays)`)})`,
			),
		}))
		.where(() => [HAS_DAYS])
		.groupBy("userKey")
	const cohorted = fromQuery(perUser, "per_user")
		.select(() => ({
			cohortDay: CH.untypedExpr(bucketOf(interval, "firstDay")),
			period: CH.rawExpr<number>(
				`arrayJoin(arrayConcat([0], arrayDistinct(arrayFilter(p -> p >= 1 AND p <= ${periods}, arrayMap(b -> ${periodsBetween(interval, "cohortDay", "b")}, buckets)))))`,
				T.int64,
			),
		}))
		.where(() => [CH.rawCond(`cohortDay >= ${firstCohort} AND cohortDay <= ${lastCohort}`)])
	return fromQuery(cohorted, "cohorted")
		.select(($) => ({
			cohort: CH.rawExpr<string>("toString(cohortDay)", T.string),
			period: $.period,
			users: CH.count(),
		}))
		.groupBy("cohort", "period")
		.orderBy(["cohort", "asc"], ["period", "asc"])
		.format("JSON")
}

// --- scopes ---------------------------------------------------------------------------------------

export interface UsersScopesOpts {
	/** The org pin; empty is every namespace. */
	readonly namespaces: ReadonlyArray<string>
	/** Each event service's namespace, labelling event rows; a service absent here has none. */
	readonly serviceNamespaces: ReadonlyArray<readonly [service: string, namespace: string]>
	/** The window's first and last UTC day, counted from 1970-01-01. */
	readonly startDay: number
	readonly endDay: number
	/** How many of the table's buckets to read, as {@link UserAnalyticsScope.buckets}. */
	readonly buckets?: number | undefined
}

export const usersScopesRowSchema = Schema.Struct({
	kind: Schema.Literals(["namespace", "service"]),
	name: Schema.String,
	/** A service's namespace; empty on a namespace row and for a service that names none. */
	namespace: Schema.String,
	users: CHNumber,
})
export type UsersScopesOutput = typeof usersScopesRowSchema.Type

const SCOPES_MAX = 200

/** A service's namespace from the caller's map, `''` for a service it does not know. */
const namespaceOfService = (service: CH.Expr<string>, opts: UsersScopesOpts): CH.Expr<string> =>
	opts.serviceNamespaces.length === 0
		? CH.lit("")
		: CH.compileTypedFnCall(
				"transform",
				T.string.schema,
				service,
				CH.arrayOf(...Arr.map(opts.serviceNamespaces, ([service]) => CH.lit(service))),
				CH.arrayOf(...Arr.map(opts.serviceNamespaces, ([, namespace]) => CH.lit(namespace))),
				CH.lit(""),
			)

/** Where each user was active in the window: one row per stored row with a day in it. */
const activePlaces = (opts: UsersScopesOpts) => {
	const rows = from(Datasources.userActiveDays)
		.select(($) => ({
			userId: $.UserId,
			service: CH.toString_($.ServiceName),
			namespace: CH.if_(
				$.Origin.eq(EVENTS),
				namespaceOfService(CH.toString_($.ServiceName), opts),
				CH.toString_($.ServiceNamespace),
			),
			activeDays: CH.untypedExpr(daysOfRow(opts.startDay, opts.endDay)),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			monthsBetween(opts.startDay, opts.endDay),
			// A browser event names no service, so it belongs to none of them.
			CH.not(CH.and($.Origin.eq(EVENTS), $.ServiceName.eq(""))),
			inBuckets(opts.buckets),
		])
	return fromQuery(rows, "places")
}

/**
 * The namespaces and services with active users in the window, most users first: what the
 * analytics rail offers. Under a pin, only that namespace and its services.
 */
export function usersScopesQuery(opts: UsersScopesOpts) {
	const inPin = (namespace: CH.Expr<string>) =>
		opts.namespaces.length === 0 ? undefined : CH.inList(namespace, opts.namespaces)
	const namespaces = activePlaces(opts)
		.select(($) => ({
			kind: CH.lit("namespace"),
			name: $.namespace,
			namespace: CH.lit(""),
			users: CH.uniq($.userId),
		}))
		.where(($) => [HAS_DAYS, $.namespace.neq(""), inPin($.namespace)])
		.groupBy("name")
		.orderBy(["users", "desc"])
		.limit(SCOPES_MAX)
	const services = activePlaces(opts)
		.select(($) => ({
			kind: CH.lit("service"),
			name: $.service,
			namespace: $.namespace,
			users: CH.uniq($.userId),
		}))
		.where(($) => [HAS_DAYS, $.service.neq(""), inPin($.namespace)])
		.groupBy("name", "namespace")
		.orderBy(["users", "desc"])
		.limit(SCOPES_MAX)
	return unionAll(namespaces, services).format("JSON")
}
