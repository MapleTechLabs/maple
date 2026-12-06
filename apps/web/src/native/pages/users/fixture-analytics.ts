/**
 * The analytics view's reads over a made-up B2B app, for the lab and the tests: a user base that
 * grows a little each day, is quiet at weekends and keeps about a quarter of a cohort after three
 * months. Every number follows from the day it is for, so a window always reads the same.
 */
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Array as Arr, String as Str } from "effect"
import type {
	RetentionInterval,
	UsersActiveDay,
	UsersActivityData,
	UsersEngagementBucket,
	UsersLifecycleBucket,
	UsersLifecycleData,
	UsersRetentionCohort,
	UsersRetentionData,
	UsersScopesData,
} from "../../queries/users"
import { intervalAfter } from "./analytics"
import { USERS_NOW } from "./fixture-week"

const DAY_MS = 86_400_000

/** A read's window, and the namespaces and services it is narrowed to (none is the whole app). */
type Window = Readonly<{
	startTime: string
	endTime: string
	namespaces?: ReadonlyArray<string> | undefined
	services?: ReadonlyArray<string> | undefined
}>

/** The fixture app's services, and the share of all users each one sees. */
const SERVICES = [
	{ name: "storefront-api", namespace: "storefront", share: 0.66 },
	{ name: "web-app", namespace: "storefront", share: 0.58 },
	{ name: "mobile-app", namespace: "storefront", share: 0.31 },
	{ name: "checkout-api", namespace: "payments", share: 0.27 },
	{ name: "billing-worker", namespace: "payments", share: 0.12 },
	{ name: "export-service", namespace: "data", share: 0.08 },
] as const

/** The share of all users each namespace sees: less than its services' sum, as users reach several. */
const NAMESPACES = [
	{ name: "storefront", share: 0.86 },
	{ name: "payments", share: 0.31 },
	{ name: "data", share: 0.08 },
] as const

/** The share of users in any of `shares`, taking each as independent of the others. */
const anyOf = (shares: ReadonlyArray<number>): number =>
	1 - Arr.reduce(shares, 1, (none, share) => none * (1 - share))

/** The share of all users the scope keeps: its services when some are picked, else its namespaces. */
export const scopeShare = (scope: Pick<Window, "namespaces" | "services">): number => {
	const namespaces = scope.namespaces ?? []
	const services = scope.services ?? []
	const inNamespaces = <A extends { readonly namespace: string }>(entry: A): boolean =>
		namespaces.length === 0 || namespaces.includes(entry.namespace)
	if (services.length > 0)
		return anyOf(
			Arr.map(
				Arr.filter(SERVICES, (service) => services.includes(service.name) && inNamespaces(service)),
				(service) => service.share,
			),
		)
	if (namespaces.length === 0) return 1
	return anyOf(
		Arr.map(
			Arr.filter(NAMESPACES, (namespace) => namespaces.includes(namespace.name)),
			(namespace) => namespace.share,
		),
	)
}

/** The fixture app as `window`'s scope sees it. */
const scoped = (window: Window, scale: FixtureScale): FixtureScale => ({
	...scale,
	users: scale.users * scopeShare(window),
})

/**
 * How large the app is: the lab's worst case is a consumer app, a thousand times the demo one,
 * and too large to count whole, so its counts come from a share of its users.
 */
export type FixtureScale = Readonly<{ users: number; sampleRate: number }>
export const DEMO_SCALE: FixtureScale = { users: 1, sampleRate: 1 }
export const WORST_SCALE: FixtureScale = { users: 1_000, sampleRate: 1 / 32 }

/** A steady 0..1 for a whole number, so a day's wobble never changes between renders. */
const wobble = (seed: number): number => {
	const x = Math.sin(seed * 12.9898) * 43758.5453
	return x - Math.floor(x)
}

/** `value` moved up or down by at most `spread` (a fraction). */
const around = (value: number, spread: number, seed: number): number =>
	value * (1 + (wobble(seed) * 2 - 1) * spread)

const dayIndex = (ms: number): number => Math.floor(ms / DAY_MS)
const dayText = (ms: number): string => Str.slice(0, 10)(new Date(ms).toISOString())
const floorDay = (ms: number): number => dayIndex(ms) * DAY_MS

/** Monday of the UTC week `ms` falls in. */
const floorWeek = (ms: number): number => {
	const day = floorDay(ms)
	return day - ((new Date(day).getUTCDay() + 6) % 7) * DAY_MS
}

const floorMonth = (ms: number): number => {
	const date = new Date(ms)
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
}

const floorTo = (interval: RetentionInterval, ms: number): number =>
	interval === "day" ? floorDay(ms) : interval === "week" ? floorWeek(ms) : floorMonth(ms)

/** The share of the interval starting at `startMs` that has passed by the fixture clock. */
const elapsed = (startMs: number, endMs: number): number =>
	Math.min(1, Math.max(0, (USERS_NOW - startMs) / (endMs - startMs)))

/** Monthly actives on a day: 1,840 at the fixture clock, 0.4% fewer each day before it. */
const monthlyOn = (ms: number, scale: FixtureScale): number =>
	1_840 * scale.users * Math.exp(-0.004 * ((USERS_NOW - ms) / DAY_MS))

/** Weekdays carry the app; Saturday and Sunday see well under half of them. */
const WEEKDAY_SHARE = [0.38, 1.04, 1.1, 1.08, 1.05, 0.96, 0.42]

const activeDay = (ms: number, scale: FixtureScale): UsersActiveDay => {
	const monthly = monthlyOn(ms, scale)
	const seed = dayIndex(ms)
	const weekday = WEEKDAY_SHARE[new Date(ms).getUTCDay()] ?? 1
	return {
		day: dayText(ms),
		// A day still running has seen only part of its users.
		daily: Math.round(
			around(monthly * 0.31 * weekday, 0.05, seed) * Math.max(0.35, elapsed(ms, ms + DAY_MS)),
		),
		weekly: Math.round(around(monthly * 0.62, 0.02, seed + 0.5)),
		monthly: Math.round(monthly),
	}
}

/** How a bucket's active users split, per interval: the share who stay, and the share who are new. */
const LIFECYCLE = {
	day: { stay: 0.74, fresh: 0.035 },
	week: { stay: 0.8, fresh: 0.12 },
	month: { stay: 0.84, fresh: 0.24 },
} as const satisfies Record<RetentionInterval, unknown>

/** Everyone active in the bucket starting at `ms`; a bucket still running has seen only some. */
const activeInBucket = (interval: RetentionInterval, ms: number, scale: FixtureScale): number => {
	if (interval === "day") return activeDay(ms, scale).daily
	const end = intervalAfter(interval, ms, 1)
	const whole = monthlyOn(end - DAY_MS, scale) * (interval === "week" ? 0.62 : 1)
	return Math.round(whole * Math.max(0.2, elapsed(ms, end)))
}

type Composition = Readonly<{ newUsers: number; reactivated: number; retained: number }>

/** Who a bucket's active users were: retained from the one before, new, or back after a gap. */
const composition = (interval: RetentionInterval, ms: number, scale: FixtureScale): Composition => {
	const active = activeInBucket(interval, ms, scale)
	const before = activeInBucket(interval, intervalAfter(interval, ms, -1), scale)
	const seed = dayIndex(ms)
	const retained = Math.round(around(Math.min(active, before) * LIFECYCLE[interval].stay, 0.04, seed))
	const newUsers = Math.min(
		active - retained,
		Math.round(around(active * LIFECYCLE[interval].fresh, 0.3, seed + 0.4)),
	)
	return { newUsers, retained, reactivated: Math.max(0, active - retained - newUsers) }
}

/** New users leave soonest, retained ones last. */
const CHURN_WEIGHT = { newUsers: 1.7, reactivated: 1.2, retained: 0.8 } as const

const lifecycleBucket = (
	interval: RetentionInterval,
	ms: number,
	scale: FixtureScale,
): UsersLifecycleBucket => {
	const now = composition(interval, ms, scale)
	const earlier = composition(interval, intervalAfter(interval, ms, -1), scale)
	const churned = Math.max(0, earlier.newUsers + earlier.reactivated + earlier.retained - now.retained)
	const weights = {
		newUsers: earlier.newUsers * CHURN_WEIGHT.newUsers,
		reactivated: earlier.reactivated * CHURN_WEIGHT.reactivated,
		retained: earlier.retained * CHURN_WEIGHT.retained,
	}
	const total = weights.newUsers + weights.reactivated + weights.retained
	const churnedNew = total === 0 ? 0 : Math.round((churned * weights.newUsers) / total)
	const churnedReactivated = total === 0 ? 0 : Math.round((churned * weights.reactivated) / total)
	return {
		bucket: dayText(ms),
		...now,
		churnedNew,
		churnedReactivated,
		churnedRetained: Math.max(0, churned - churnedNew - churnedReactivated),
	}
}

/** Most users show up on a handful of days; a second hump sits at every working day. */
const engagement = (scale: FixtureScale): ReadonlyArray<UsersEngagementBucket> => {
	const weights = Arr.makeBy(
		28,
		(index) => Math.exp(-(index + 1) / 4) + 0.09 * Math.exp(-((index + 1 - 19) ** 2) / 14),
	)
	const total = Arr.reduce(weights, 0, (sum, weight) => sum + weight)
	return Arr.map(weights, (weight, index) => ({
		days: index + 1,
		users: Math.round((weight / total) * monthlyOn(USERS_NOW, scale)),
	}))
}

const startsFrom = (ms: number, end: number, next: (ms: number) => number): ReadonlyArray<number> =>
	ms > end ? [] : [ms, ...startsFrom(next(ms), end, next)]

/** Every interval start from the one holding the window's first instant to the one holding its end. */
const starts = (window: Window, floor: (ms: number) => number, next: (ms: number) => number) =>
	startsFrom(floor(toEpochMs(window.startTime)), Math.min(toEpochMs(window.endTime), USERS_NOW), next)

/** `getUsersActivity` over the fixture app. */
export const fixtureActivity = (window: Window, scale: FixtureScale = DEMO_SCALE): UsersActivityData => ({
	days: Arr.map(
		starts(window, floorDay, (ms) => ms + DAY_MS),
		(ms) => activeDay(ms, scoped(window, scale)),
	),
	engagement: engagement(scoped(window, scale)),
	sampleRate: scale.sampleRate,
})

/** `getUsersScopes` over the fixture app: the namespaces and services under the org pin. */
export const fixtureScopes = (window: Window, scale: FixtureScale = DEMO_SCALE): UsersScopesData => {
	const pinned = window.namespaces ?? []
	const isIn = (namespace: string): boolean => pinned.length === 0 || pinned.includes(namespace)
	const users = monthlyOn(USERS_NOW, scale)
	return {
		namespaces: Arr.map(
			Arr.filter(NAMESPACES, (namespace) => isIn(namespace.name)),
			(namespace) => ({ name: namespace.name, count: Math.round(users * namespace.share) }),
		),
		services: Arr.map(
			Arr.filter(SERVICES, (service) => isIn(service.namespace)),
			(service) => ({
				name: service.name,
				namespace: service.namespace,
				count: Math.round(users * service.share),
			}),
		),
	}
}

/** A window nobody was identified in: the view's on-ramp. */
export const fixtureNoActivity = (window: Window): UsersActivityData => ({
	days: Arr.map(
		starts(window, floorDay, (ms) => ms + DAY_MS),
		(ms) => ({ day: dayText(ms), daily: 0, weekly: 0, monthly: 0 }),
	),
	engagement: [],
	sampleRate: 1,
})

/** `getUsersLifecycle` over the fixture app: one bucket per interval the window touches. */
export const fixtureLifecycle = (
	window: Window,
	interval: RetentionInterval,
	scale: FixtureScale = DEMO_SCALE,
): UsersLifecycleData => ({
	interval,
	buckets: Arr.map(
		starts(
			window,
			(ms) => floorTo(interval, ms),
			(ms) => intervalAfter(interval, ms, 1),
		),
		(ms) => lifecycleBucket(interval, ms, scoped(window, scale)),
	),
})

/** How a cohort's return curve falls, per interval. */
const CURVE = {
	day: { first: 0.34, decay: 0.35, periods: 14 },
	week: { first: 0.46, decay: 0.28, periods: 12 },
	month: { first: 0.58, decay: 0.22, periods: 12 },
} as const satisfies Record<RetentionInterval, unknown>

const cohort = (interval: RetentionInterval, startMs: number, scale: FixtureScale): UsersRetentionCohort => {
	const curve = CURVE[interval]
	const seed = dayIndex(startMs)
	// A cohort is the users first seen in its interval: the same people the lifecycle read calls
	// new there, so the two panels never disagree on how many they were.
	const size = composition(interval, startMs, scale).newUsers
	// Newer cohorts hold a little better: the product got stickier over the window.
	const lift = 1 - Math.min(0.2, ((USERS_NOW - startMs) / DAY_MS) * 0.0018)
	const retained = Arr.flatMap(Arr.range(1, curve.periods), (period) => {
		const from = intervalAfter(interval, startMs, period)
		if (from > USERS_NOW) return []
		const to = intervalAfter(interval, startMs, period + 1)
		const returnsOn = interval === "day" ? (WEEKDAY_SHARE[new Date(from).getUTCDay()] ?? 1) : 1
		const rate = around(curve.first * period ** -curve.decay * lift, 0.07, seed + period * 0.37)
		return [Math.min(size, Math.round(size * rate * Math.min(1, returnsOn) * elapsed(from, to)))]
	})
	return { cohort: dayText(startMs), size, retained }
}

/** `getUsersRetention` over the fixture app: one cohort per interval the window starts in. */
export const fixtureRetention = (
	window: Window,
	interval: RetentionInterval,
	scale: FixtureScale = DEMO_SCALE,
): UsersRetentionData => ({
	interval,
	cohorts: Arr.map(
		starts(
			window,
			(ms) => floorTo(interval, ms),
			(ms) => intervalAfter(interval, ms, 1),
		),
		(ms) => cohort(interval, ms, scoped(window, scale)),
	),
})
