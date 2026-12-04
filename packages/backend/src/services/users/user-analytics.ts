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
import { Array as Arr, Effect, Order, String as Str } from "effect"
import { CH, formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { isMissingUserActivityDaily } from "@maple/backend/services/warehouse/missing-table"

// The analytics view's reads (`/users?view=analytics`): active users, lifecycle, retention and the
// rail's scopes, over `ch/queries/user-analytics.ts`. Everything is counted in UTC days. A user is
// "new" the first time either source ever saw them, which reaches back as far as both are kept.

const DAY_MS = 24 * 60 * 60 * 1000

/** Both sources keep a year: the furthest back "first seen" can be read. */
const HISTORY_DAYS = 366
/** The longest window a read answers; a longer one keeps its end and loses its oldest days. */
export const ANALYTICS_MAX_WINDOW_DAYS = 400
/** A day counts toward the 28 days ending on it and after it. */
const TRAILING_DAYS = 28
/** Services are resolved to namespaces over the window, and never over less than a month. */
const SCOPE_LOOKBACK_DAYS = 30

/** The periods a retention grid follows a cohort for, per interval. */
export const RETENTION_PERIODS = { day: 14, week: 12, month: 12 } as const satisfies Record<
	UsersAnalyticsInterval,
	number
>

// --- days and buckets, counted from 1970-01-01 ----------------------------------------------------

const epochDayOf = (ms: number): number => Math.floor(ms / DAY_MS)

/** `YYYY-MM-DD`. */
export const dayText = (epochDay: number): string =>
	Str.slice(0, 10)(formatWarehouseDateTime(epochDay * DAY_MS))

/** The day's first instant as a warehouse time. */
const dayStartTime = (epochDay: number): string => formatWarehouseDateTime(epochDay * DAY_MS)

/** The first day of the interval a day falls in; a week starts on Monday. */
export const bucketStart = (interval: UsersAnalyticsInterval, epochDay: number): number => {
	switch (interval) {
		case "day":
			return epochDay
		case "week":
			// 1970-01-01 was a Thursday: index 3 of a Monday-first week.
			return epochDay - ((epochDay + 3) % 7)
		case "month": {
			const date = new Date(epochDay * DAY_MS)
			return epochDayOf(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1))
		}
	}
}

/** The start of the interval `steps` after the one starting on `bucket`. */
export const bucketShift = (interval: UsersAnalyticsInterval, bucket: number, steps: number): number => {
	switch (interval) {
		case "day":
			return bucket + steps
		case "week":
			return bucket + steps * 7
		case "month": {
			const date = new Date(bucket * DAY_MS)
			return epochDayOf(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + steps, 1))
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
		startDay: Math.min(endDay, Math.max(startDay, endDay - ANALYTICS_MAX_WINDOW_DAYS + 1)),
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

type Sources = Omit<CH.UserAnalyticsScope, "dailyRollup">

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
				Math.min(startDay * DAY_MS, endMs - SCOPE_LOOKBACK_DAYS * DAY_MS),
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
	const sources: Sources = {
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

/**
 * A read over both sources, again over the events alone on a cluster without `user_activity_daily`
 * (migration 0070); `empty` when that leaves no source that could hold a user.
 */
const withDailyRollup = <A, E, R>(
	sources: Sources,
	empty: A,
	read: (scope: CH.UserAnalyticsScope) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
	read({ ...sources, dailyRollup: true }).pipe(
		Effect.catchIf(isMissingUserActivityDaily, () => {
			const eventsOnly: CH.UserAnalyticsScope = { ...sources, dailyRollup: false }
			return CH.hasUserAnalyticsSources(eventsOnly) ? read(eventsOnly) : Effect.succeed(empty)
		}),
	)

// --- the reads ------------------------------------------------------------------------------------

const ANALYTICS_CONCURRENCY = 2

/** The window's active users per day, and how many days each user showed up on in its last 28. */
export const readUsersActivitySeries = Effect.fn("UsersAnalytics.activity")(function* (
	tenant: TenantContext,
	payload: UsersAnalyticsRequest,
) {
	const warehouse = yield* WarehouseQueryService
	const sources = yield* resolveSources(tenant, payload, windowDays(payload).startDay - TRAILING_DAYS + 1)
	const { startDay, endDay } = windowDays(payload)
	const read = (scope: CH.UserAnalyticsScope) =>
		Effect.all(
			[
				warehouse.compiledQuery(
					tenant,
					CH.compile(CH.usersActiveSeriesQuery(scope, { startDay, endDay }), {
						orgId: tenant.orgId,
						// Each day counts the 27 before it too.
						historyStart: dayStartTime(startDay - TRAILING_DAYS + 1),
						endTime: payload.endTime,
					}),
					{ profile: "aggregation", context: "usersActiveSeries" },
				),
				warehouse.compiledQuery(
					tenant,
					CH.compile(CH.usersEngagementQuery(scope), {
						orgId: tenant.orgId,
						historyStart: dayStartTime(endDay - TRAILING_DAYS + 1),
						endTime: payload.endTime,
					}),
					{ profile: "aggregation", context: "usersEngagement" },
				),
			],
			{ concurrency: ANALYTICS_CONCURRENCY },
		)
	const [series, engagement] = yield* withDailyRollup(sources, [[], []], read)
	const byDay = new Map(Arr.map(series, (row) => [row.day, row] as const))
	yield* Effect.annotateCurrentSpan({ "maple.users.active_days": series.length })
	return new UsersActivitySeriesResponse({
		days: Arr.makeBy(endDay - startDay + 1, (index) => {
			const day = dayText(startDay + index)
			const row = byDay.get(day)
			return {
				day,
				daily: row?.daily ?? 0,
				weekly: row?.weekly ?? 0,
				monthly: row?.monthly ?? 0,
			}
		}),
		engagement: Arr.map(engagement, (row) => ({ days: row.days, users: row.users })),
	})
})

/** Each bucket's active users by what they were the bucket before, and the users who left. */
export const readUsersLifecycle = Effect.fn("UsersAnalytics.lifecycle")(function* (
	tenant: TenantContext,
	payload: UsersAnalyticsIntervalRequest,
) {
	const warehouse = yield* WarehouseQueryService
	const sources = yield* resolveSources(tenant, payload, windowDays(payload).endDay - HISTORY_DAYS)
	const { interval } = payload
	const { startDay, endDay } = windowDays(payload)
	yield* Effect.annotateCurrentSpan({ "maple.users.interval": interval })
	const rows = yield* withDailyRollup(sources, [], (scope) =>
		warehouse.compiledQuery(
			tenant,
			CH.compile(CH.usersLifecycleQuery(scope, { interval, startDay, endDay }), {
				orgId: tenant.orgId,
				historyStart: dayStartTime(endDay - HISTORY_DAYS),
				endTime: payload.endTime,
			}),
			{ profile: "aggregation", context: "usersLifecycle" },
		),
	)
	const users = new Map(Arr.map(rows, (row) => [`${row.bucket}|${row.kind}`, row.users] as const))
	return new UsersLifecycleResponse({
		interval,
		buckets: Arr.map(bucketsBetween(interval, startDay, endDay), (start) => {
			const bucket = dayText(start)
			const of = (kind: CH.UserLifecycleKind): number => users.get(`${bucket}|${kind}`) ?? 0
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
	})
})

/** Each cohort's size and the users of it active again in each interval after, up to the window's end. */
export const readUsersRetention = Effect.fn("UsersAnalytics.retention")(function* (
	tenant: TenantContext,
	payload: UsersAnalyticsIntervalRequest,
) {
	const warehouse = yield* WarehouseQueryService
	const sources = yield* resolveSources(tenant, payload, windowDays(payload).endDay - HISTORY_DAYS)
	const { interval } = payload
	const periods = RETENTION_PERIODS[interval]
	const { startDay, endDay } = windowDays(payload)
	yield* Effect.annotateCurrentSpan({ "maple.users.interval": interval })
	const rows = yield* withDailyRollup(sources, [], (scope) =>
		warehouse.compiledQuery(
			tenant,
			CH.compile(CH.usersRetentionQuery(scope, { interval, startDay, endDay, periods }), {
				orgId: tenant.orgId,
				historyStart: dayStartTime(endDay - HISTORY_DAYS),
				endTime: payload.endTime,
			}),
			{ profile: "aggregation", context: "usersRetention" },
		),
	)
	const users = new Map(Arr.map(rows, (row) => [`${row.cohort}|${row.period}`, row.users] as const))
	return new UsersRetentionResponse({
		interval,
		cohorts: Arr.map(bucketsBetween(interval, startDay, endDay), (start) => {
			const cohort = dayText(start)
			return {
				cohort,
				size: users.get(`${cohort}|0`) ?? 0,
				// A period that begins after the window's end has nothing read for it yet.
				retained: Arr.flatMap(Arr.range(1, periods), (period) =>
					bucketShift(interval, start, period) > endDay
						? []
						: [users.get(`${cohort}|${period}`) ?? 0],
				),
			}
		}),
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
	const read = (dailyRollup: boolean) =>
		warehouse.compiledQuery(
			tenant,
			CH.compileUnion(
				CH.usersScopesQuery({
					namespaces: payload.namespaces ?? [],
					serviceNamespaces,
					dailyRollup,
				}),
				{ orgId: tenant.orgId, startTime: payload.startTime, endTime: payload.endTime },
			),
			{ profile: "aggregation", context: "usersScopes" },
		)
	const rows = yield* read(true).pipe(Effect.catchIf(isMissingUserActivityDaily, () => read(false)))
	// The two halves of the union each arrive ranked, in no promised order between them.
	const ranked = Arr.sort(
		rows,
		Order.flip(Order.mapInput(Order.Number, (row: (typeof rows)[number]) => row.users)),
	)
	return new UsersScopesResponse({
		namespaces: Arr.flatMap(ranked, (row) =>
			row.kind === "namespace" ? [{ name: row.name, count: row.users }] : [],
		),
		services: Arr.flatMap(ranked, (row) =>
			row.kind === "service" ? [{ name: row.name, namespace: row.namespace, count: row.users }] : [],
		),
	})
})
