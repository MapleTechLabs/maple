import { floor } from "@maple/math"
import {
	UsersActivitySeriesResponse,
	UsersLifecycleResponse,
	UsersRetentionResponse,
	UsersScopesResponse,
	type TenantContext,
	type UsersAnalyticsInterval,
	type UsersAnalyticsIntervalRequest,
	type UsersAnalyticsRequest,
	type UsersFacetsRequest,
} from "@maple/domain/http"
import { Number as Num, DateTime, Array as Arr, Effect, Order, String as Str } from "effect"
import { CH, formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { isMissingUserActiveDays } from "@maple/backend/services/warehouse/missing-table"

// The analytics view's reads (`/users?view=analytics`): active users, lifecycle, retention and the
// rail's scopes, over `ch/queries/user-analytics.ts`. Everything is counted in UTC days. A user is
// "new" the first time Maple ever saw them, which reaches back as far as `user_active_days` keeps.

const DAY_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

/** The furthest back "first seen" is read: the year `user_active_days` keeps whole. */
const HISTORY_DAYS = 366
/** The longest window a read answers; a longer one keeps its end and loses its oldest days. */
export const ANALYTICS_MAX_WINDOW_DAYS = 400
const TRAILING_DAYS = CH.USER_ACTIVE_TRAILING_DAYS
/** Services are resolved to namespaces over the window, and never over less than a month. */
const SCOPE_LOOKBACK_DAYS = 30

/** The periods a retention grid follows a cohort for, per interval. */
export const RETENTION_PERIODS = { day: 14, week: 12, month: 12 } as const satisfies Record<
	UsersAnalyticsInterval,
	number
>

// --- days and buckets, counted from 1970-01-01 ----------------------------------------------------

const epochDayOf = (ms: number): number => floor(Num.divideUnsafe(ms, DAY_MS))

/** `YYYY-MM-DD`. */
export const dayText = (epochDay: number): string =>
	Str.slice(0, 10)(formatWarehouseDateTime(Num.multiply(epochDay, DAY_MS)))

/** The first day of the interval a day falls in; a week starts on Monday. */
export const bucketStart = (interval: UsersAnalyticsInterval, epochDay: number): number => {
	switch (interval) {
		case "day":
			return epochDay
		case "week":
			// 1970-01-01 was a Thursday: index 3 of a Monday-first week.
			return Num.subtract(epochDay, Num.remainder(Num.sum(epochDay, 3), 7))
		case "month": {
			const date = DateTime.toDateUtc(DateTime.makeUnsafe(Num.multiply(epochDay, DAY_MS)))
			return epochDayOf(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1))
		}
	}
}

/** The start of the interval `steps` after the one starting on `bucket`. */
export const bucketShift = (interval: UsersAnalyticsInterval, bucket: number, steps: number): number => {
	switch (interval) {
		case "day":
			return Num.sum(bucket, steps)
		case "week":
			return Num.sum(bucket, Num.multiply(steps, 7))
		case "month": {
			const date = DateTime.toDateUtc(DateTime.makeUnsafe(Num.multiply(bucket, DAY_MS)))
			return epochDayOf(Date.UTC(date.getUTCFullYear(), Num.sum(date.getUTCMonth(), steps), 1))
		}
	}
}

const bucketsFrom = (interval: UsersAnalyticsInterval, bucket: number, last: number): ReadonlyArray<number> =>
	bucket > last ? [] : [bucket, ...bucketsFrom(interval, bucketShift(interval, bucket, 1), last)]

/** Every interval start from the one holding `startDay` to the one holding `endDay`. */
export const bucketsBetween = (
	interval: UsersAnalyticsInterval,
	startDay: number,
	endDay: number,
): ReadonlyArray<number> =>
	bucketsFrom(interval, bucketStart(interval, startDay), bucketStart(interval, endDay))

type Window = Readonly<{ startTime: string; endTime: string }>

/** The window's first and last UTC day; a window past the longest a read answers loses its oldest days. */
export const windowDays = (window: Window): Readonly<{ startDay: number; endDay: number }> => {
	const endDay = epochDayOf(parseWarehouseDateTime(window.endTime))
	const startDay = epochDayOf(parseWarehouseDateTime(window.startTime))
	return {
		startDay: Num.ReducerMin.combine(
			endDay,
			Num.ReducerMax.combine(startDay, Num.increment(Num.subtract(endDay, ANALYTICS_MAX_WINDOW_DAYS))),
		),
		endDay,
	}
}

// --- the scope ------------------------------------------------------------------------------------

type ScopeRequest = Readonly<{
	startTime: string
	endTime: string
	namespaces?: ReadonlyArray<string> | undefined
	services?: ReadonlyArray<string> | undefined
}>

/**
 * Each service's namespaces over the window, the busiest first. A service that emitted under a
 * namespace early in a long window and has been quiet since still resolves to it, so its events
 * stay in scope for the days it was live. A short window reaches back a month all the same.
 */
const readServiceNamespaces = Effect.fn("UsersAnalytics.serviceNamespaces")(function* (
	tenant: TenantContext,
	window: Window,
	/** The earliest day the caller's own read reaches; the window's first day when absent. */
	historyDay?: number,
) {
	const warehouse = yield* WarehouseQueryService
	const endMs = parseWarehouseDateTime(window.endTime)
	const startDay = historyDay ?? windowDays(window).startDay
	return yield* warehouse.compiledQuery(
		tenant,
		CH.compile(CH.usersServiceNamespacesQuery(), {
			orgId: tenant.orgId,
			startTime: formatWarehouseDateTime(
				Num.ReducerMin.combine(
					Num.multiply(startDay, DAY_MS),
					Num.subtract(endMs, Num.multiply(SCOPE_LOOKBACK_DAYS, DAY_MS)),
				),
			),
			endTime: window.endTime,
		}),
		{ profile: "list", context: "usersServiceNamespaces" },
	)
})

/**
 * The services a scoped product event may name: events carry a service and no namespace, so the
 * namespaces are resolved to the services that emit under them. `undefined` is every event.
 */
export const eventServicesOf = (
	namespaces: ReadonlyArray<string>,
	services: ReadonlyArray<string>,
	serviceNamespaces: ReadonlyArray<Readonly<{ service: string; namespace: string }>>,
): ReadonlyArray<string> | undefined => {
	if (namespaces.length === 0) return services.length === 0 ? undefined : services
	const under = Arr.dedupe(
		Arr.map(
			Arr.filter(serviceNamespaces, (row) => namespaces.includes(row.namespace)),
			(row) => row.service,
		),
	)
	return services.length === 0 ? under : Arr.filter(under, (service) => services.includes(service))
}

const resolveSources = Effect.fn("UsersAnalytics.sources")(function* (
	tenant: TenantContext,
	request: ScopeRequest,
	/**
	 * The earliest day the read reaches. A read that tells a first day looks a year back, and a
	 * service that went quiet before the window still decides who was seen before it.
	 */
	historyDay: number,
) {
	const namespaces = request.namespaces ?? []
	const services = request.services ?? []
	// Only a namespace needs resolving: unscoped reads every event, a bare service pick names its own.
	const serviceNamespaces =
		namespaces.length === 0 ? [] : yield* readServiceNamespaces(tenant, request, historyDay)
	const sources: CH.UserAnalyticsScope = {
		namespaces,
		services,
		eventServices: eventServicesOf(namespaces, services, serviceNamespaces),
	}
	yield* Effect.annotateCurrentSpan({
		orgId: tenant.orgId,
		"maple.users.namespaces": namespaces.length,
		"maple.users.services": services.length,
		"maple.users.event_services": sources.eventServices?.length ?? -1,
	})
	return sources
})

/** How a read's counts become estimates of every user, and the share of them it read. */
interface Sample {
	readonly whole: (count: number) => number
	/** The response's `sampleRate`; absent when every user was read. */
	readonly field: { readonly sampleRate: number } | undefined
}

const sampleOf = (buckets: number): Sample => {
	const scale = CH.userAnalyticsScale(buckets)
	return {
		whole: (count) => Num.round(Num.multiply(count, scale), 0),
		field: scale === 1 ? undefined : { sampleRate: Num.divideUnsafe(1, scale) },
	}
}

/**
 * Runs `read` over the share of the scope's users that a year of its rows allows: every user,
 * unless that is too many rows to fold. Every panel sizes the same year, so all of them count the
 * same users and their numbers add up. A cluster without `user_active_days` (migration 0079) has
 * no days to count and answers `empty`.
 */
const readSampled = <A, E, R>(
	tenant: TenantContext,
	scope: CH.UserAnalyticsScope,
	endDay: number,
	empty: A,
	read: (scope: CH.UserAnalyticsScope) => Effect.Effect<A, E, R>,
) =>
	Effect.gen(function* () {
		const warehouse = yield* WarehouseQueryService
		const sized = yield* warehouse.compiledQuery(
			tenant,
			CH.compile(
				CH.usersActiveRowsQuery(scope, {
					fromDay: Num.subtract(endDay, HISTORY_DAYS),
					toDay: endDay,
				}),
				{
					orgId: tenant.orgId,
				},
			),
			{ profile: "aggregation", context: "usersActiveRows" },
		)
		const buckets = CH.userAnalyticsBuckets(sized[0]?.rows ?? 0)
		yield* Effect.annotateCurrentSpan({ "maple.users.buckets": buckets })
		return { rows: yield* read({ ...scope, buckets }), sample: sampleOf(buckets) }
	}).pipe(
		Effect.catchIf(isMissingUserActiveDays, () =>
			Effect.succeed({ rows: empty, sample: sampleOf(CH.USER_ANALYTICS_BUCKETS) }),
		),
	)

// --- the reads ------------------------------------------------------------------------------------

const ANALYTICS_CONCURRENCY = 2

/** The window's active users per day, and how many days each user showed up on in its last 28. */
export const readUsersActivitySeries = Effect.fn("UsersAnalytics.activity")(function* (
	tenant: TenantContext,
	payload: UsersAnalyticsRequest,
) {
	const warehouse = yield* WarehouseQueryService
	const sources = yield* resolveSources(
		tenant,
		payload,
		Num.increment(Num.subtract(windowDays(payload).startDay, TRAILING_DAYS)),
	)
	const { startDay, endDay } = windowDays(payload)
	const params = { orgId: tenant.orgId }
	const empty: readonly [
		ReadonlyArray<CH.UsersActiveSeriesOutput>,
		ReadonlyArray<CH.UsersEngagementOutput>,
	] = [[], []]
	const {
		rows: [series, engagement],
		sample,
	} = yield* readSampled(tenant, sources, endDay, empty, (scope) =>
		Effect.all(
			[
				warehouse.compiledQuery(
					tenant,
					CH.compile(CH.usersActiveSeriesQuery(scope, { startDay, endDay }), params),
					{ profile: "aggregation", context: "usersActiveSeries" },
				),
				warehouse.compiledQuery(
					tenant,
					CH.compile(CH.usersEngagementQuery(scope, { endDay }), params),
					{ profile: "aggregation", context: "usersEngagement" },
				),
			],
			{ concurrency: ANALYTICS_CONCURRENCY },
		),
	)
	yield* Effect.annotateCurrentSpan({ "maple.users.active_days": series.length })
	return new UsersActivitySeriesResponse({
		days: Arr.map(CH.usersActiveSeries(series, { startDay, endDay }), (day) => ({
			day: day.day,
			daily: sample.whole(day.daily),
			weekly: sample.whole(day.weekly),
			monthly: sample.whole(day.monthly),
		})),
		engagement: Arr.map(engagement, (row) => ({ days: row.days, users: sample.whole(row.users) })),
		...sample.field,
	})
})

/** Each bucket's active users by what they were the bucket before, and the users who left. */
export const readUsersLifecycle = Effect.fn("UsersAnalytics.lifecycle")(function* (
	tenant: TenantContext,
	payload: UsersAnalyticsIntervalRequest,
) {
	const warehouse = yield* WarehouseQueryService
	const sources = yield* resolveSources(
		tenant,
		payload,
		Num.subtract(windowDays(payload).endDay, HISTORY_DAYS),
	)
	const { interval } = payload
	const { startDay, endDay } = windowDays(payload)
	yield* Effect.annotateCurrentSpan({ "maple.users.interval": interval })
	const empty: ReadonlyArray<CH.UsersLifecycleOutput> = []
	const { rows, sample } = yield* readSampled(tenant, sources, endDay, empty, (scope) =>
		warehouse.compiledQuery(
			tenant,
			CH.compile(
				CH.usersLifecycleQuery(scope, {
					interval,
					startDay,
					endDay,
					historyDay: Num.subtract(endDay, HISTORY_DAYS),
				}),
				{ orgId: tenant.orgId },
			),
			{ profile: "aggregation", context: "usersLifecycle" },
		),
	)
	const users = new Map(Arr.map(rows, (row) => [`${row.bucket}|${row.kind}`, row.users] as const))
	return new UsersLifecycleResponse({
		interval,
		buckets: Arr.map(bucketsBetween(interval, startDay, endDay), (start) => {
			const bucket = dayText(start)
			const of = (kind: CH.UserLifecycleKind): number =>
				sample.whole(users.get(`${bucket}|${kind}`) ?? 0)
			return {
				bucket,
				newUsers: of("new"),
				reactivated: of("reactivated"),
				retained: of("retained"),
				churnedNew: of("churned_new"),
				churnedReactivated: of("churned_reactivated"),
				churnedRetained: of("churned_retained"),
			}
		}),
		...sample.field,
	})
})

/** Each cohort's size and the users of it active again in each interval after, up to the window's end. */
export const readUsersRetention = Effect.fn("UsersAnalytics.retention")(function* (
	tenant: TenantContext,
	payload: UsersAnalyticsIntervalRequest,
) {
	const warehouse = yield* WarehouseQueryService
	const sources = yield* resolveSources(
		tenant,
		payload,
		Num.subtract(windowDays(payload).endDay, HISTORY_DAYS),
	)
	const { interval } = payload
	const periods = RETENTION_PERIODS[interval]
	const { startDay, endDay } = windowDays(payload)
	yield* Effect.annotateCurrentSpan({ "maple.users.interval": interval })
	const empty: ReadonlyArray<CH.UsersRetentionOutput> = []
	const { rows, sample } = yield* readSampled(tenant, sources, endDay, empty, (scope) =>
		warehouse.compiledQuery(
			tenant,
			CH.compile(
				CH.usersRetentionQuery(scope, {
					interval,
					startDay,
					endDay,
					periods,
					historyDay: Num.subtract(endDay, HISTORY_DAYS),
				}),
				{ orgId: tenant.orgId },
			),
			{ profile: "aggregation", context: "usersRetention" },
		),
	)
	const users = new Map(Arr.map(rows, (row) => [`${row.cohort}|${row.period}`, row.users] as const))
	const of = (cohort: string, period: number): number => sample.whole(users.get(`${cohort}|${period}`) ?? 0)
	return new UsersRetentionResponse({
		interval,
		cohorts: Arr.map(bucketsBetween(interval, startDay, endDay), (start) => {
			const cohort = dayText(start)
			return {
				cohort,
				size: of(cohort, 0),
				// A period that begins after the window's end has nothing read for it yet.
				retained: Arr.flatMap(Arr.range(1, periods), (period) =>
					bucketShift(interval, start, period) > endDay ? [] : [of(cohort, period)],
				),
			}
		}),
		...sample.field,
	})
})

/** The namespaces and services with active users in the window, for the analytics rail. */
export const readUsersScopes = Effect.fn("UsersAnalytics.scopes")(function* (
	tenant: TenantContext,
	payload: UsersFacetsRequest,
) {
	const warehouse = yield* WarehouseQueryService
	yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
	const mapped = yield* readServiceNamespaces(tenant, payload)
	// Rows arrive busiest first, so a service is labelled with the namespace it mostly emits under.
	const serviceNamespaces = Arr.map(
		Arr.dedupeWith(mapped, (a, b) => a.service === b.service),
		(row) => [row.service, row.namespace] as const,
	)
	const window = windowDays(payload)
	const empty: ReadonlyArray<CH.UsersScopesOutput> = []
	// Sized over every row, as the panels are when nothing is picked.
	const { rows, sample } = yield* readSampled(
		tenant,
		{ namespaces: [], services: [] },
		window.endDay,
		empty,
		(scope) =>
			warehouse.compiledQuery(
				tenant,
				CH.compileUnion(
					CH.usersScopesQuery({
						namespaces: payload.namespaces ?? [],
						serviceNamespaces,
						buckets: scope.buckets,
						...window,
					}),
					{ orgId: tenant.orgId },
				),
				{ profile: "aggregation", context: "usersScopes" },
			),
	)
	// The two halves of the union each arrive ranked, in no promised order between them.
	const ranked = Arr.sort(
		rows,
		Order.flip(Order.mapInput(Order.Number, (row: (typeof rows)[number]) => row.users)),
	)
	return new UsersScopesResponse({
		namespaces: Arr.flatMap(ranked, (row) =>
			row.kind === "namespace" ? [{ name: row.name, count: sample.whole(row.users) }] : [],
		),
		services: Arr.flatMap(ranked, (row) =>
			row.kind === "service"
				? [{ name: row.name, namespace: row.namespace, count: sample.whole(row.users) }]
				: [],
		),
		...sample.field,
	})
})
