// User analytics (`/users?view=analytics`) against a real ClickHouse engine (chDB).
//
// The rows go into `user_activity_daily` and `product_events`, and the schema's own views fold them
// into `user_active_days`, which is all the queries read. Every expectation comes from the
// reference below, a plain TypeScript reading of the same rows: a user is active on a day when the
// rollup or an event names them on it, "new" is the bucket they were first EVER seen in, and a
// cohort is the users first ever seen in its interval. The compiled SQL has to agree day for day
// and bucket for bucket, including on who is NOT new in a window because their first day was
// before it. The history spans four months, so every read crosses a month's end.

import { floor } from "@maple/math"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OrgId } from "@maple/domain"
import * as CH from "@maple/query-engine/ch"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import {
	DateTime,
	Number as Num,
	Array as Arr,
	Option,
	Order,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { describeWithChdb } from "./libchdb-test-support"
import { seeded } from "./funnel-scenarios-support"

const ORG = "org_user_analytics"
const OTHER_ORG = "org_someone_else"
const DAY_MS = 86_400_000
/** The history's length in days; it ends yesterday, so nothing is past the tables' TTL. */
const HISTORY_DAYS = 120
/** Day 0 as days since the epoch. */
const DAY_ZERO = floor(DateTime.nowUnsafe().epochMilliseconds / DAY_MS) - HISTORY_DAYS

const dayText = (day: number): string =>
	Str.slice(0, 10)(DateTime.formatIso(DateTime.makeUnsafe((DAY_ZERO + day) * DAY_MS)))
const dayOfText = (text: string): number => Num.round(Date.parse(`${text}T00:00:00Z`) / DAY_MS, 0) - DAY_ZERO

// The rows

type Source = "rollup" | "event"
interface ActiveRow {
	readonly org: string
	readonly userId: string
	readonly day: number
	readonly source: Source
	/** Empty for a browser event, which names no service. */
	readonly service: string
	/** The rollup's own; an event has none. */
	readonly namespace: string
}

const SERVICES = [
	{ service: "web-api", namespace: "storefront" },
	{ service: "checkout", namespace: "payments" },
	{ service: "ledger", namespace: "payments" },
] as const
const SERVICE_NAMESPACES = Arr.map(SERVICES, (entry) => [entry.service, entry.namespace] as const)

/** A user base with every shape: daily regulars, weekly visitors, people who leave and return. */
const history = (seed: number): ReadonlyArray<ActiveRow> => {
	const rng = seeded(seed)
	return Arr.flatMap(Arr.range(0, 79), (index) => {
		const userId = `user_${index}`
		const firstDay = rng.int(HISTORY_DAYS - 2)
		const lastDay = rng.chance(0.3) ? firstDay + rng.int(HISTORY_DAYS - firstDay) : HISTORY_DAYS - 1
		const eagerness = rng.pick([0.05, 0.15, 0.4, 0.85])
		const place = rng.pick(SERVICES)
		return Arr.flatMap(Arr.range(firstDay, lastDay), (day): ReadonlyArray<ActiveRow> => {
			if (day !== firstDay && !rng.chance(eagerness)) return []
			const viaRollup = rng.chance(0.6)
			const viaEvent = !viaRollup || rng.chance(0.4)
			const other = rng.pick(SERVICES)
			return [
				...(viaRollup
					? [
							{
								org: ORG,
								userId,
								day,
								source: "rollup" as const,
								...(rng.chance(0.8) ? place : other),
							},
						]
					: []),
				...(viaEvent
					? [
							{
								org: ORG,
								userId,
								day,
								source: "event" as const,
								// Half the events come from a browser and name no service.
								service: rng.chance(0.5) ? "" : place.service,
								namespace: "",
							},
						]
					: []),
			]
		})
	})
}

/** Another org's users on the same days: no read may count them. */
const strangers: ReadonlyArray<ActiveRow> = Arr.flatMap(Arr.range(0, HISTORY_DAYS - 1), (day) => [
	{
		org: OTHER_ORG,
		userId: "stranger",
		day,
		source: "rollup",
		service: "web-api",
		namespace: "storefront",
	},
	{ org: OTHER_ORG, userId: "stranger", day, source: "event", service: "", namespace: "" },
])

const quote = (value: string): string => `'${value}'`

const insert = (db: Chdb, rows: ReadonlyArray<ActiveRow>): void => {
	const rollup = Arr.filter(rows, (row) => row.source === "rollup")
	const events = Arr.filter(rows, (row) => row.source === "event")
	Arr.forEach(Arr.chunksOf(rollup, 2_000), (chunk) =>
		db.exec(
			`INSERT INTO user_activity_daily (OrgId, ServiceNamespace, UserId, Day, ServiceName, RequestCount) VALUES ${Arr.join(
				Arr.map(
					chunk,
					(row) =>
						`(${quote(row.org)}, ${quote(row.namespace)}, ${quote(row.userId)}, ${quote(`${dayText(row.day)} 00:00:00`)}, ${quote(row.service)}, 1)`,
				),
				", ",
			)}`,
		),
	)
	// The table is partitioned by day, and one insert may touch a hundred partitions at most.
	Arr.forEach(Rec.values(Arr.groupBy(events, (row) => String(row.day))), (chunk) =>
		db.exec(
			`INSERT INTO product_events (OrgId, Timestamp, Source, SessionId, Seq, VisitorId, UserId, Kind, EventName, ServiceName) VALUES ${Arr.join(
				Arr.map(
					chunk,
					(row, index) =>
						// Late in the day, so a query reading days in the wrong zone would move them.
						`(${quote(row.org)}, ${quote(`${dayText(row.day)} 23:${Str.padStart(2, "0")(String(index % 60))}:00.000000`)}, 'server', ${quote(`s_${row.userId}_${row.day}`)}, ${index}, '', ${quote(row.userId)}, 'custom', 'did_something', ${quote(row.service)})`,
				),
				", ",
			)}`,
		),
	)
}

// The reference

interface Scope {
	readonly namespaces?: ReadonlyArray<string>
	readonly services?: ReadonlyArray<string>
	/** How many of the table's buckets the SQL reads; the reference is handed those users' rows. */
	readonly buckets?: number
}

/** The services a scoped event may name: the picked ones, under the namespaces in effect. */
const eventServicesOf = (scope: Scope): ReadonlyArray<string> | undefined => {
	const namespaces = scope.namespaces ?? []
	const services = scope.services ?? []
	if (namespaces.length === 0 && services.length === 0) return undefined
	return Arr.map(
		Arr.filter(
			SERVICES,
			(entry) =>
				(namespaces.length === 0 || namespaces.includes(entry.namespace)) &&
				(services.length === 0 || services.includes(entry.service)),
		),
		(entry) => entry.service,
	)
}

const sqlScope = (scope: Scope): CH.UserAnalyticsScope => ({
	namespaces: scope.namespaces ?? [],
	services: scope.services ?? [],
	eventServices: eventServicesOf(scope),
	buckets: scope.buckets,
})

const inScope = (row: ActiveRow, scope: Scope): boolean => {
	if (row.org !== ORG) return false
	if (row.source === "rollup")
		return (
			((scope.namespaces ?? []).length === 0 || (scope.namespaces ?? []).includes(row.namespace)) &&
			((scope.services ?? []).length === 0 || (scope.services ?? []).includes(row.service))
		)
	const eventServices = eventServicesOf(scope)
	return eventServices === undefined || eventServices.includes(row.service)
}

/** Each user's active days under the scope, oldest first. */
const activeDaysOf = (
	rows: ReadonlyArray<ActiveRow>,
	scope: Scope,
): ReadonlyMap<string, ReadonlyArray<number>> => {
	const byUser = new Map<string, Set<number>>()
	Arr.forEach(rows, (row) => {
		if (!inScope(row, scope)) return
		byUser.set(row.userId, (byUser.get(row.userId) ?? new Set()).add(row.day))
	})
	return new Map(
		Arr.map([...byUser], ([userId, days]) => [userId, Arr.sort([...days], Order.Number)] as const),
	)
}

type Interval = CH.UserAnalyticsInterval

/** The first day of the interval a day falls in. */
const bucketOf = (interval: Interval, day: number): number => {
	const epochDay = DAY_ZERO + day
	switch (interval) {
		case "day":
			return day
		case "week":
			// 1970-01-01 was a Thursday: index 3 of a Monday-first week.
			return day - ((epochDay + 3) % 7)
		case "month": {
			const date = DateTime.toDateUtc(DateTime.makeUnsafe(epochDay * DAY_MS))
			return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / DAY_MS - DAY_ZERO
		}
	}
}

const shift = (interval: Interval, bucket: number, steps: number): number => {
	if (interval === "day") return bucket + steps
	if (interval === "week") return bucket + steps * 7
	const date = DateTime.toDateUtc(DateTime.makeUnsafe((DAY_ZERO + bucket) * DAY_MS))
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + steps, 1) / DAY_MS - DAY_ZERO
}

const bucketsOf = (interval: Interval, days: ReadonlyArray<number>): ReadonlyArray<number> =>
	Arr.dedupe(Arr.map(days, (day) => bucketOf(interval, day)))

const count = <K>(keys: ReadonlyArray<K>): ReadonlyMap<K, number> => {
	const counts = new Map<K, number>()
	Arr.forEach(keys, (key) => counts.set(key, (counts.get(key) ?? 0) + 1))
	return counts
}

const referenceSeries = (rows: ReadonlyArray<ActiveRow>, scope: Scope, startDay: number, endDay: number) =>
	Arr.map(Arr.range(startDay, endDay), (day) => {
		const users = [...activeDaysOf(rows, scope).values()]
		const within = (span: number) =>
			Arr.filter(users, (days) => Arr.some(days, (active) => active <= day && active > day - span))
				.length
		return { day: dayText(day), daily: within(1), weekly: within(7), monthly: within(28) }
	})

const referenceEngagement = (rows: ReadonlyArray<ActiveRow>, scope: Scope, endDay: number) =>
	Arr.sort(
		Arr.map(
			[
				...count(
					Arr.filter(
						Arr.map(
							[...activeDaysOf(rows, scope).values()],
							(days) => Arr.filter(days, (day) => day <= endDay && day > endDay - 28).length,
						),
						(days) => days > 0,
					),
				),
			],
			([days, users]) => ({ days, users }),
		),
		Order.mapInput(Order.Number, (row: { readonly days: number }) => row.days),
	)

const referenceLifecycle = (
	rows: ReadonlyArray<ActiveRow>,
	scope: Scope,
	interval: Interval,
	startDay: number,
	endDay: number,
) => {
	const first = bucketOf(interval, startDay)
	const last = bucketOf(interval, endDay)
	const entries = Arr.flatMap([...activeDaysOf(rows, scope).values()], (days) => {
		const buckets = bucketsOf(interval, days)
		const born = buckets[0]
		const kindIn = (bucket: number): string =>
			bucket === born
				? "new"
				: buckets.includes(shift(interval, bucket, -1))
					? "retained"
					: "reactivated"
		return Arr.flatMap(buckets, (bucket) => {
			const next = shift(interval, bucket, 1)
			return [
				`${dayText(bucket)}|${kindIn(bucket)}|${bucket}`,
				...(buckets.includes(next) ? [] : [`${dayText(next)}|churned_${kindIn(bucket)}|${next}`]),
			]
		})
	})
	const inWindow = Arr.filter(entries, (entry) => {
		const bucket = Number(Str.split("|")(entry)[2])
		return bucket >= first && bucket <= last
	})
	return new Map(
		Arr.map(
			[...count(Arr.map(inWindow, (entry) => Arr.join(Arr.take(Str.split("|")(entry), 2), "|")))],
			(pair) => pair,
		),
	)
}

const referenceRetention = (
	rows: ReadonlyArray<ActiveRow>,
	scope: Scope,
	interval: Interval,
	startDay: number,
	endDay: number,
	periods: number,
) => {
	const first = bucketOf(interval, startDay)
	const last = bucketOf(interval, endDay)
	const periodsApart = (cohort: number, bucket: number): number => {
		if (interval === "day") return bucket - cohort
		if (interval === "week") return (bucket - cohort) / 7
		const from = DateTime.toDateUtc(DateTime.makeUnsafe((DAY_ZERO + cohort) * DAY_MS))
		const to = DateTime.toDateUtc(DateTime.makeUnsafe((DAY_ZERO + bucket) * DAY_MS))
		return (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + to.getUTCMonth() - from.getUTCMonth()
	}
	return count(
		Arr.flatMap([...activeDaysOf(rows, scope).values()], (days) => {
			const buckets = bucketsOf(interval, days)
			const cohort = buckets[0]
			if (cohort === undefined || cohort < first || cohort > last) return []
			return Arr.flatMap(buckets, (bucket) => {
				const period = periodsApart(cohort, bucket)
				return period <= periods ? [`${dayText(cohort)}|${period}`] : []
			})
		}),
	)
}

const referenceScopes = (rows: ReadonlyArray<ActiveRow>, startDay: number, endDay: number, pin?: string) => {
	const places = Arr.flatMap(rows, (row) => {
		if (row.org !== ORG || row.day < startDay || row.day > endDay || row.service === "") return []
		const namespace =
			row.source === "rollup"
				? row.namespace
				: Option.getOrElse(
						Option.map(
							Arr.findFirst(SERVICES, (entry) => entry.service === row.service),
							(entry): string => entry.namespace,
						),
						() => "",
					)
		return pin === undefined || namespace === pin
			? [{ userId: row.userId, service: row.service, namespace }]
			: []
	})
	const users = (keys: ReadonlyArray<string>) => new Set(keys).size
	const names = (pick: (place: (typeof places)[number]) => string) => Arr.dedupe(Arr.map(places, pick))
	return new Map<string, number>([
		...Arr.map(
			names((place) => place.namespace),
			(namespace) =>
				[
					`namespace|${namespace}|`,
					users(
						Arr.map(
							Arr.filter(places, (place) => place.namespace === namespace),
							(place) => place.userId,
						),
					),
				] as const,
		),
		...Arr.map(
			names((place) => `${place.service}|${place.namespace}`),
			(key) =>
				[
					`service|${key}`,
					users(
						Arr.map(
							Arr.filter(places, (place) => `${place.service}|${place.namespace}` === key),
							(place) => place.userId,
						),
					),
				] as const,
		),
	])
}

// The compiled SQL

const run = (db: Chdb, sql: string): string => db.query(normalizeSqlForClickHouseClient(sql))

const PARAMS = { orgId: OrgId.make(ORG) }

const decodeSeries = decodeJsonEachRow(CH.usersActiveSeriesRowSchema)
const decodeEngagement = decodeJsonEachRow(CH.usersEngagementRowSchema)
const decodeLifecycle = decodeJsonEachRow(CH.usersLifecycleRowSchema)
const decodeRetention = decodeJsonEachRow(CH.usersRetentionRowSchema)
const decodeScopes = decodeJsonEachRow(CH.usersScopesRowSchema)
const decodeStoredDays = decodeJsonEachRow(Schema.Struct({ userId: Schema.String, day: Schema.String }))
const decodeUserBuckets = decodeJsonEachRow(Schema.Struct({ userId: Schema.String, bucket: Schema.String }))
const decodeIds = decodeJsonEachRow(Schema.Struct({ id: Schema.String }))
const decodeActiveRows = decodeJsonEachRow(CH.usersActiveRowsRowSchema)

/** Every day of the window with its three counts: the query's changes, summed. */
const sqlSeries = (db: Chdb, scope: Scope, startDay: number, endDay: number) => {
	const days = { startDay: DAY_ZERO + startDay, endDay: DAY_ZERO + endDay }
	return CH.usersActiveSeries(
		decodeSeries(run(db, CH.compileUnsafe(CH.usersActiveSeriesQuery(sqlScope(scope), days), PARAMS).sql)),
		days,
	)
}

const sqlEngagement = (db: Chdb, scope: Scope, endDay: number) =>
	decodeEngagement(
		run(
			db,
			CH.compileUnsafe(CH.usersEngagementQuery(sqlScope(scope), { endDay: DAY_ZERO + endDay }), PARAMS)
				.sql,
		),
	)

const sqlLifecycle = (db: Chdb, scope: Scope, interval: Interval, startDay: number, endDay: number) =>
	new Map(
		Arr.map(
			decodeLifecycle(
				run(
					db,
					CH.compileUnsafe(
						CH.usersLifecycleQuery(sqlScope(scope), {
							interval,
							startDay: DAY_ZERO + startDay,
							endDay: DAY_ZERO + endDay,
							historyDay: DAY_ZERO,
						}),
						PARAMS,
					).sql,
				),
			),
			(row): readonly [string, number] => [`${row.bucket}|${row.kind}`, row.users],
		),
	)

const sqlRetention = (
	db: Chdb,
	scope: Scope,
	interval: Interval,
	startDay: number,
	endDay: number,
	periods: number,
) =>
	new Map(
		Arr.map(
			decodeRetention(
				run(
					db,
					CH.compileUnsafe(
						CH.usersRetentionQuery(sqlScope(scope), {
							interval,
							startDay: DAY_ZERO + startDay,
							endDay: DAY_ZERO + endDay,
							periods,
							historyDay: DAY_ZERO,
						}),
						PARAMS,
					).sql,
				),
			),
			(row) => [`${row.cohort}|${row.period}`, row.users] as const,
		),
	)

const sqlScopes = (db: Chdb, startDay: number, endDay: number, pin?: string) =>
	new Map(
		Arr.map(
			decodeScopes(
				run(
					db,
					CH.compileUnionUnsafe(
						CH.usersScopesQuery({
							namespaces: pin === undefined ? [] : [pin],
							serviceNamespaces: SERVICE_NAMESPACES,
							startDay: DAY_ZERO + startDay,
							endDay: DAY_ZERO + endDay,
						}),
						PARAMS,
					).sql,
				),
			),
			(row) => [`${row.kind}|${row.name}|${row.namespace}`, row.users] as const,
		),
	)

const sorted = <V>(map: ReadonlyMap<string, V>) =>
	Arr.sort(
		[...map],
		Order.mapInput(Order.String, (pair: readonly [string, V]) => pair[0]),
	)

// The window most checks read: the last five weeks of the history.
const START = HISTORY_DAYS - 36
const END = HISTORY_DAYS - 1

const SCOPES: ReadonlyArray<readonly [string, Scope]> = [
	["every source", {}],
	["one namespace", { namespaces: ["payments"] }],
	["one service", { services: ["checkout"] }],
	["a service under its namespace", { namespaces: ["payments"], services: ["ledger"] }],
	["a service outside the namespace", { namespaces: ["storefront"], services: ["ledger"] }],
]

const INTERVALS: ReadonlyArray<Interval> = ["day", "week", "month"]

describeWithChdb("user analytics", () => {
	let root: string | undefined
	let db: Chdb
	const rows = history(7)

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-user-analytics-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		insert(db, [...rows, ...strangers])
	})

	afterAll(() => {
		db?.close()
		if (root !== undefined) rmSync(root, { recursive: true, force: true })
	})

	test.each(SCOPES)("counts daily, weekly and monthly actives: %s", (_name, scope) => {
		const expected = referenceSeries(rows, scope, START, END)
		expect(sqlSeries(db, scope, START, END)).toEqual(expected)
		// The scope outside its namespace holds nobody; every other one must have something to count.
		expect(Arr.some(expected, (day) => day.monthly > 0)).toBe(scope.namespaces?.[0] !== "storefront")
	})

	test.each(SCOPES)("spreads users by days active: %s", (_name, scope) => {
		expect(sqlEngagement(db, scope, END)).toEqual(referenceEngagement(rows, scope, END))
	})

	test.each(
		Arr.flatMap(INTERVALS, (interval) =>
			Arr.map(SCOPES, ([name, scope]) => [interval, name, scope] as const),
		),
	)("splits each %s into new, reactivated, retained and churned: %s", (interval, _name, scope) => {
		expect(sorted(sqlLifecycle(db, scope, interval, START, END))).toEqual(
			sorted(referenceLifecycle(rows, scope, interval, START, END)),
		)
	})

	test("a lifecycle bucket's parts add up to its active users", () => {
		const lifecycle = sqlLifecycle(db, {}, "day", START, END)
		const series = sqlSeries(db, {}, START, END)
		Arr.forEach(series, (day) => {
			const part = (kind: string) => lifecycle.get(`${day.day}|${kind}`) ?? 0
			expect(part("new") + part("reactivated") + part("retained")).toBe(day.daily)
		})
	})

	test("nobody active before the window is new in it", () => {
		const firstDays = Arr.map([...activeDaysOf(rows, {}).values()], (days) => days[0] ?? 0)
		const bornInWindow = Arr.filter(firstDays, (day) => day >= START && day <= END).length
		const lifecycle = sqlLifecycle(db, {}, "day", START, END)
		const newUsers = Arr.reduce([...lifecycle], 0, (sum, [key, users]) =>
			Str.endsWith("|new")(key) ? sum + users : sum,
		)
		expect(newUsers).toBe(bornInWindow)
		expect(bornInWindow).toBeLessThan(firstDays.length)
	})

	test.each(
		Arr.flatMap(INTERVALS, (interval) =>
			Arr.map(SCOPES, ([name, scope]) => [interval, name, scope] as const),
		),
	)("follows each %s cohort: %s", (interval, _name, scope) => {
		const periods = interval === "day" ? 14 : 8
		expect(sorted(sqlRetention(db, scope, interval, START - 30, END, periods))).toEqual(
			sorted(referenceRetention(rows, scope, interval, START - 30, END, periods)),
		)
	})

	test("a cohort's size is the users first ever seen in it", () => {
		const retention = sqlRetention(db, {}, "week", 0, END, 8)
		const cohortSizes = Arr.reduce([...retention], 0, (sum, [key, users]) =>
			Str.endsWith("|0")(key) ? sum + users : sum,
		)
		expect(cohortSizes).toBe(activeDaysOf(rows, {}).size)
	})

	test("lists the namespaces and services users were active in", () => {
		expect(sorted(sqlScopes(db, START, END))).toEqual(sorted(referenceScopes(rows, START, END)))
		expect(sorted(sqlScopes(db, START, END, "payments"))).toEqual(
			sorted(referenceScopes(rows, START, END, "payments")),
		)
	})

	test("reads nobody when no row is in scope", () => {
		const nowhere = { namespaces: ["storefront"], services: ["ledger"] }
		expect(Arr.filter(sqlSeries(db, nowhere, START, END), (day) => day.monthly > 0)).toEqual([])
		expect(sqlEngagement(db, nowhere, END)).toEqual([])
		expect(sqlLifecycle(db, nowhere, "week", START, END).size).toBe(0)
		expect(sqlRetention(db, nowhere, "week", START, END, 8).size).toBe(0)
	})

	test("reads a share of the users, each with every one of their days", () => {
		const half = CH.USER_ANALYTICS_BUCKETS / 2
		const bucketOfUser = new Map(
			Arr.map(
				decodeUserBuckets(
					db.query(
						`SELECT DISTINCT UserId AS userId, toString(Bucket) AS bucket FROM user_active_days WHERE OrgId = '${ORG}' FORMAT JSONEachRow`,
					),
				),
				(row) => [row.userId, Number(row.bucket)] as const,
			),
		)
		const shared = Arr.filter(rows, (row) => (bucketOfUser.get(row.userId) ?? half) < half)
		const users = (list: ReadonlyArray<ActiveRow>) => new Set(Arr.map(list, (row) => row.userId)).size
		// A real share: some users in it, some left out.
		expect(users(shared)).toBeGreaterThan(0)
		expect(users(shared)).toBeLessThan(users(rows))

		const scope = { buckets: half }
		expect(sqlSeries(db, scope, START, END)).toEqual(referenceSeries(shared, {}, START, END))
		expect(sqlEngagement(db, scope, END)).toEqual(referenceEngagement(shared, {}, END))
		expect(sorted(sqlLifecycle(db, scope, "week", START, END))).toEqual(
			sorted(referenceLifecycle(shared, {}, "week", START, END)),
		)
		expect(sorted(sqlRetention(db, scope, "week", START - 30, END, 8))).toEqual(
			sorted(referenceRetention(shared, {}, "week", START - 30, END, 8)),
		)
	})

	test("sizes an org by the rows of its first bucket", () => {
		const SIZED_ORG = "org_sized"
		const ids = (inFirstBucket: boolean, count: number) =>
			Arr.map(
				decodeIds(
					db.query(
						`SELECT concat('sized_', toString(number)) AS id FROM numbers(1000000) WHERE (cityHash64(id) % ${CH.USER_ANALYTICS_BUCKETS} = 0) = ${inFirstBucket ? 1 : 0} LIMIT ${count} FORMAT JSONEachRow`,
					),
				),
				(row) => row.id,
			)
		const place = { org: SIZED_ORG, day: END, source: "rollup" as const, ...SERVICES[0] }
		insert(db, [
			...Arr.map(ids(true, 3), (userId) => ({ ...place, userId })),
			...Arr.map(ids(false, 5), (userId) => ({ ...place, userId })),
		])
		const sized = (scope: CH.UserAnalyticsScope) =>
			decodeActiveRows(
				run(
					db,
					CH.compileUnsafe(
						CH.usersActiveRowsQuery(scope, { fromDay: DAY_ZERO, toDay: DAY_ZERO + END }),
						{ orgId: OrgId.make(SIZED_ORG) },
					).sql,
				),
			)[0]?.rows
		expect(sized({ namespaces: [], services: [] })).toBe(3)
		// A scope nobody is in holds no rows to size.
		expect(sized({ namespaces: ["payments"], services: [], eventServices: [] })).toBe(0)
	})

	test("holds the periods it follows a cohort for to the most it reports", () => {
		const followed = sqlRetention(db, {}, "day", 0, END, 500)
		const periods = Arr.map([...followed.keys()], (key) => Number(Str.split("|")(key)[1]))
		expect(Num.ReducerMax.combineAll(periods)).toBe(CH.USER_RETENTION_MAX_PERIODS)
	})

	test("stores a day's events on their UTC day", () => {
		// Every event sits in the last hour of its day; a view folding days in another zone would move it.
		const stored = decodeStoredDays(
			db.query(
				`SELECT UserId AS userId, toString(arrayJoin(arrayMap(i -> toDate(Month, 'UTC') + toUInt16(i), bitPositionsToArray(groupBitOr(Days))))) AS day FROM user_active_days WHERE OrgId = '${ORG}' AND Origin = 'events' GROUP BY UserId, Month FORMAT JSONEachRow`,
			),
		)
		const events = Arr.filter(rows, (row) => row.source === "event")
		expect(
			Arr.sort(
				Arr.dedupe(Arr.map(stored, (row) => `${row.userId}|${dayOfText(row.day)}`)),
				Order.String,
			),
		).toEqual(Arr.sort(Arr.dedupe(Arr.map(events, (row) => `${row.userId}|${row.day}`)), Order.String))
		expect(events.length).toBeGreaterThan(0)
	})
})
