// Analytics over identified end users (`/users?view=analytics`): who was active each day, who
// came back, and who left.
//
// Every read starts from the same rows: one per (user, UTC day) the user was active on, from
// `user_activity_daily` (spans and logs carrying `user.id`) and `product_events` (events with a
// `user_id`). A user is active on a day when either holds a row for it. Both keep a year, which is
// as far back as "first seen" can reach.
//
// "New" means first seen EVER, not first seen in the window: reading the first day inside the
// window instead would count every existing user as new on its first day, and put them all in
// the window's first cohort.
//
// The per-user arrays are raw SQL (`groupUniqArrayIf`, zipped `arrayMap`), which the builder cannot
// express. Every column the raw strings name is one the same query projects, and the only values
// written into them are whole numbers: days counted from 1970-01-01, and a period count.

import * as CH from "@maple-dev/effect-orm/expr"
import { from, fromQuery, fromUnion, param, unionAll } from "@maple-dev/effect-orm/clickhouse"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { Array as Arr, Schema } from "effect"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { CHNumber } from "../schema"
import { orgIdParam } from "../tables"
import { utcDayFloor } from "./user-activity"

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
	/** Read `user_activity_daily`; off on a cluster without migration 0070. */
	readonly dailyRollup: boolean
}

/** Whether any source can hold a user under this scope; when not, every analytics read is empty. */
export const hasUserAnalyticsSources = (scope: UserAnalyticsScope): boolean =>
	scope.dailyRollup || scope.eventServices === undefined || scope.eventServices.length > 0

export type UserAnalyticsInterval = "day" | "week" | "month"

/** The most periods a retention grid follows a cohort for. */
export const USER_RETENTION_MAX_PERIODS = 26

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
			return `(${bucket} + ${steps * 7})`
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

const DAY_OF_ROLLUP = "toDate(Day, 'UTC')"
const DAY_OF_EVENT = "toDate(Timestamp, 'UTC')"

/** The rollup's (user, day) rows from the `historyStart` param's day to the `endTime` param's. */
const rollupDays = (scope: UserAnalyticsScope) =>
	from(Datasources.userActivityDaily)
		.select(($) => ({
			userId: $.UserId,
			day: CH.untypedExpr<string>(DAY_OF_ROLLUP),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Day.gte(utcDayFloor("historyStart")),
			$.Day.lte(utcDayFloor("endTime")),
			$.UserId.neq(""),
			scope.namespaces.length === 0 ? undefined : CH.inList($.ServiceNamespace, scope.namespaces),
			scope.services.length === 0 ? undefined : CH.inList($.ServiceName, scope.services),
		])
		.groupBy("userId", "day")

/** The events' (user, day) rows over the same span, for the events in scope. */
const eventDays = (scope: UserAnalyticsScope) =>
	from(Datasources.productEvents)
		.select(($) => ({
			userId: $.UserId,
			day: CH.untypedExpr<string>(DAY_OF_EVENT),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("historyStart")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.UserId.neq(""),
			scope.eventServices === undefined
				? undefined
				: scope.eventServices.length === 0
					? CH.rawCond("1 = 0")
					: CH.inList($.ServiceName, scope.eventServices),
		])
		.groupBy("userId", "day")

const readsEvents = (scope: UserAnalyticsScope): boolean =>
	scope.eventServices === undefined || scope.eventServices.length > 0

/**
 * One row per (user, day) and source: a user active in both sources on a day is two rows, so
 * readers count distinct users or days, never rows. A scope with no source at all reads no rows.
 */
const activeDays = (scope: UserAnalyticsScope) => {
	if (scope.dailyRollup && readsEvents(scope))
		return fromUnion(unionAll(rollupDays(scope), eventDays(scope)), "active_days")
	return scope.dailyRollup
		? fromQuery(rollupDays(scope), "active_days")
		: fromQuery(eventDays(scope), "active_days")
}

// --- active users ---------------------------------------------------------------------------------

export interface UsersActiveSeriesOpts {
	/** The series' first and last UTC day, counted from 1970-01-01. */
	readonly startDay: number
	readonly endDay: number
}

export const usersActiveSeriesRowSchema = Schema.Struct({
	/** The UTC day, `YYYY-MM-DD`. */
	day: Schema.String,
	/** Users active that day, and in the 7 and 28 days ending on it. */
	daily: CHNumber,
	weekly: CHNumber,
	monthly: CHNumber,
})
export type UsersActiveSeriesOutput = typeof usersActiveSeriesRowSchema.Type

/** How many days an active day counts toward: its own and the 27 after it. */
const TRAILING_DAYS = 28

/**
 * `{ day, daily, weekly, monthly }` per day in the series, oldest first; a day nobody counts
 * toward is not a row. Each active day is spread over the 28 days it counts toward, so the
 * `historyStart` param must sit 27 days before `startDay` for the first days to read whole.
 */
export function usersActiveSeriesQuery(scope: UserAnalyticsScope, opts: UsersActiveSeriesOpts) {
	const spread = activeDays(scope).select(($) => ({
		userId: $.userId,
		ago: CH.rawExpr<number>(`arrayJoin(range(${TRAILING_DAYS}))`, T.uint8),
		countedOn: CH.untypedExpr<string>("day + ago"),
	}))
	return fromQuery(spread, "spread")
		.select(() => ({
			day: CH.rawExpr<string>("toString(countedOn)", T.string),
			daily: CH.rawExpr<number>("uniqIf(userId, ago = 0)", T.uint64),
			weekly: CH.rawExpr<number>("uniqIf(userId, ago < 7)", T.uint64),
			monthly: CH.rawExpr<number>("uniq(userId)", T.uint64),
		}))
		.where(() => [
			CH.rawCond(
				`countedOn >= ${dateLiteral(opts.startDay)} AND countedOn <= ${dateLiteral(opts.endDay)}`,
			),
		])
		.groupBy("day")
		.orderBy(["day", "asc"])
		.format("JSON")
}

// --- engagement -----------------------------------------------------------------------------------

export const usersEngagementRowSchema = Schema.Struct({
	/** A count of active days, 1..28. */
	days: CHNumber,
	/** The users active on exactly that many days. */
	users: CHNumber,
})
export type UsersEngagementOutput = typeof usersEngagementRowSchema.Type

/**
 * `{ days, users }`: how many users were active on exactly `days` days between the `historyStart`
 * and `endTime` params' days (the caller spans 28). A day count nobody has is not a row.
 */
export function usersEngagementQuery(scope: UserAnalyticsScope) {
	const perUser = activeDays(scope)
		.select(($) => ({
			userId: $.userId,
			days: CH.rawExpr<number>("uniqExact(day)", T.uint64),
		}))
		.groupBy("userId")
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
 * were in the one they were last active in. The `historyStart` param bounds "first ever".
 *
 * Per user, the buckets are read from two before the window's first: the one before it decides
 * who churned in the first, and the one before that what they were then.
 */
export function usersLifecycleQuery(scope: UserAnalyticsScope, opts: UsersLifecycleOpts) {
	const { interval } = opts
	const firstBucket = bucketOf(interval, dateLiteral(opts.startDay))
	const lastBucket = bucketOf(interval, dateLiteral(opts.endDay))
	const leadIn = bucketShift(interval, firstBucket, -2)
	const perUser = activeDays(scope)
		.select(($) => ({
			userId: $.userId,
			firstDay: CH.untypedExpr<string>("min(day)"),
			buckets: CH.untypedExpr(
				`arraySort(groupUniqArrayIf(${bucketOf(interval, "day")}, day >= ${leadIn}))`,
			),
		}))
		.groupBy("userId")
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
 * not one either, so the reader fills zeros. The `historyStart` param bounds "first ever".
 */
export function usersRetentionQuery(scope: UserAnalyticsScope, opts: UsersRetentionOpts) {
	const periods = Number.isInteger(opts.periods)
		? Math.min(USER_RETENTION_MAX_PERIODS, Math.max(1, opts.periods))
		: 1
	const { interval } = opts
	const firstCohort = bucketOf(interval, dateLiteral(opts.startDay))
	const lastCohort = bucketOf(interval, dateLiteral(opts.endDay))
	const perUser = activeDays(scope)
		.select(($) => ({
			userId: $.userId,
			firstDay: CH.untypedExpr<string>("min(day)"),
			// A return before the first cohort cannot follow any cohort, and would only grow the array.
			buckets: CH.untypedExpr(`groupUniqArrayIf(${bucketOf(interval, "day")}, day >= ${firstCohort})`),
		}))
		.groupBy("userId")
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
	readonly dailyRollup: boolean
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

/** Where each user was active in the window: one row per (user, service, namespace) and source. */
const activePlaces = (opts: UsersScopesOpts) => {
	const events = from(Datasources.productEvents)
		.select(($) => ({
			userId: $.UserId,
			service: CH.toString_($.ServiceName),
			namespace: namespaceOfService($.ServiceName, opts),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.UserId.neq(""),
			// A browser event names no service, so it belongs to none of them.
			$.ServiceName.neq(""),
		])
		.groupBy("userId", "service", "namespace")
	if (!opts.dailyRollup) return fromQuery(events, "places")
	const rollup = from(Datasources.userActivityDaily)
		.select(($) => ({
			userId: $.UserId,
			service: CH.toString_($.ServiceName),
			namespace: CH.toString_($.ServiceNamespace),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Day.gte(utcDayFloor("startTime")),
			$.Day.lte(utcDayFloor("endTime")),
			$.UserId.neq(""),
		])
		.groupBy("userId", "service", "namespace")
	return fromUnion(unionAll(rollup, events), "places")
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
		.where(($) => [$.namespace.neq(""), inPin($.namespace)])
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
		.where(($) => [$.service.neq(""), inPin($.namespace)])
		.groupBy("name", "namespace")
		.orderBy(["users", "desc"])
		.limit(SCOPES_MAX)
	return unionAll(namespaces, services).format("JSON")
}
