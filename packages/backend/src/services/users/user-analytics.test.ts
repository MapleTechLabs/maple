import { RoleName, ServiceNamespace } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Layer, Schema, String as Str } from "effect"
import {
	OrgId,
	UserId,
	UsersAnalyticsIntervalRequest,
	UsersAnalyticsRequest,
	UsersFacetsRequest,
	type TenantContext,
} from "@maple/domain/http"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import {
	compiledQueryAnswering,
	makeWarehouseServiceStub,
} from "@maple/backend/testing/warehouse-test-support"
import {
	bucketsBetween,
	dayText,
	eventServicesOf,
	readUsersActivitySeries,
	readUsersLifecycle,
	readUsersRetention,
	readUsersScopes,
} from "./user-analytics"

const asRole = Schema.decodeSync(RoleName)

const tenant: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_user_analytics"),
	userId: Schema.decodeSync(UserId)("user_member"),
	roles: [asRole("org:admin")],
	permissions: Policy.grantsOf([asRole("org:admin")]),
	authMode: "self_hosted",
}

type Ran = Array<Readonly<{ context: string; sql: string }>>
type Rows = ReadonlyMap<string, ReadonlyArray<Record<string, unknown>>>

const warehouse = (rows: Rows, ran: Ran = []) =>
	Layer.succeed(
		WarehouseQueryService,
		makeWarehouseServiceStub({
			compiledQuery: compiledQueryAnswering((compiled, options) => {
				const context = options?.context ?? ""
				ran.push({ context, sql: compiled.sql })
				return rows.get(context) ?? []
			}),
		}),
	)

const namespacesOf = (names: ReadonlyArray<string>) =>
	Arr.map(names, (name) => Schema.decodeSync(ServiceNamespace)(name))

// Wed Nov 4 2026, a little after noon: the week of Nov 2 and November itself are still running.
const WINDOW = { startTime: "2026-10-26 00:00:00", endTime: "2026-11-04 13:04:00" }

const sqlOf = (ran: Ran, context: string): string =>
	Arr.join(
		Arr.map(
			Arr.filter(ran, (query) => query.context === context),
			(query) => query.sql,
		),
		"\n",
	)

describe("days and buckets", () => {
	// Day 20,761 is Wed Nov 4 2026.
	const NOV_4 = 20_761

	it("lists every bucket a window touches, the partial ones at both ends too", () => {
		assert.deepStrictEqual(Arr.map(bucketsBetween("week", NOV_4 - 9, NOV_4), dayText), [
			"2026-10-26",
			"2026-11-02",
		])
		assert.deepStrictEqual(Arr.map(bucketsBetween("month", NOV_4 - 9, NOV_4), dayText), [
			"2026-10-01",
			"2026-11-01",
		])
	})
})

describe("eventServicesOf", () => {
	const map = [
		{ service: "web", namespace: "storefront" },
		{ service: "checkout", namespace: "payments" },
		{ service: "ledger", namespace: "payments" },
	]

	it("resolves a namespace to the services that emit under it", () => {
		assert.deepStrictEqual(eventServicesOf(["payments"], [], map), ["checkout", "ledger"])
		assert.deepStrictEqual(eventServicesOf(["payments"], ["ledger"], map), ["ledger"])
	})

	it("reads no event for a service outside the namespace", () => {
		assert.deepStrictEqual(eventServicesOf(["storefront"], ["ledger"], map), [])
	})
})

describe("readUsersActivitySeries", () => {
	const rows: Rows = new Map([
		[
			"usersActiveSeries",
			[
				{ day: "2026-10-27", daily: "3", weeklyChange: "5", monthlyChange: "9" },
				{ day: "2026-11-03", daily: "4", weeklyChange: "-2", monthlyChange: "1" },
			],
		],
		[
			"usersEngagement",
			[
				{ days: "1", users: "5" },
				{ days: "12", users: "2" },
			],
		],
	])

	it.effect("narrows events to the services under a picked namespace", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const scoped: Rows = new Map([
				...rows,
				[
					"usersServiceNamespaces",
					[
						{ service: "checkout", namespace: "payments", spans: "9" },
						{ service: "web", namespace: "storefront", spans: "4" },
					],
				],
			])
			yield* readUsersActivitySeries(
				tenant,
				new UsersAnalyticsRequest({ ...WINDOW, namespaces: namespacesOf(["payments"]) }),
			).pipe(Effect.provide(warehouse(scoped, ran)))
			const sql = sqlOf(ran, "usersActiveSeries")
			assert.isTrue(Str.includes("ServiceNamespace IN ('payments')")(sql))
			assert.isTrue(Str.includes("ServiceName IN ('checkout')")(sql))
			assert.isFalse(Str.includes("'web'")(sql))
		}),
	)

	it.effect("resolves a namespace's services as far back as the read looks, and a month at the least", () =>
		Effect.gen(function* () {
			const quarter: Ran = []
			yield* readUsersActivitySeries(
				tenant,
				new UsersAnalyticsRequest({
					startTime: "2026-08-04 00:00:00",
					endTime: WINDOW.endTime,
					namespaces: namespacesOf(["payments"]),
				}),
			).pipe(Effect.provide(warehouse(rows, quarter)))
			// A service live in August and quiet since still resolves to its namespace. The series
			// counts the 27 days before its first, so the services are resolved from there.
			assert.isTrue(Str.includes("2026-07-08")(sqlOf(quarter, "usersServiceNamespaces")))

			const day: Ran = []
			yield* readUsersActivitySeries(
				tenant,
				new UsersAnalyticsRequest({
					startTime: "2026-11-03 00:00:00",
					endTime: WINDOW.endTime,
					namespaces: namespacesOf(["payments"]),
				}),
			).pipe(Effect.provide(warehouse(rows, day)))
			// Thirty days before Nov 4, further than the 27 days a one-day series reaches back.
			assert.isTrue(Str.includes("2026-10-05")(sqlOf(day, "usersServiceNamespaces")))
		}),
	)

	it.effect("counts every user of an org small enough, and says nothing of a sample", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const sized: Rows = new Map([...rows, ["usersActiveRows", [{ rows: "120" }]]])
			const response = yield* readUsersActivitySeries(tenant, new UsersAnalyticsRequest(WINDOW)).pipe(
				Effect.provide(warehouse(sized, ran)),
			)
			assert.isFalse(Str.includes("Bucket <")(sqlOf(ran, "usersActiveSeries")))
			assert.isUndefined(response.sampleRate)
			assert.strictEqual(response.days[1]?.daily, 3)
		}),
	)

	it.effect("counts a share of an org too large to fold, and scales every count from it", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			// 50,000 rows in one bucket is about 50 million in all: a 32nd of the users fits.
			const sized: Rows = new Map([...rows, ["usersActiveRows", [{ rows: "50000" }]]])
			const response = yield* readUsersActivitySeries(tenant, new UsersAnalyticsRequest(WINDOW)).pipe(
				Effect.provide(warehouse(sized, ran)),
			)
			assert.isTrue(Str.includes("Bucket < 32")(sqlOf(ran, "usersActiveSeries")))
			assert.isTrue(Str.includes("Bucket < 32")(sqlOf(ran, "usersEngagement")))
			assert.strictEqual(response.sampleRate, 1 / 32)
			assert.deepStrictEqual(response.days[1], {
				day: "2026-10-27",
				daily: 96,
				weekly: 160,
				monthly: 288,
			})
			assert.deepStrictEqual(response.engagement, [
				{ days: 1, users: 160 },
				{ days: 12, users: 64 },
			])
		}),
	)

	it.effect("sizes an org over the year a first day is told from, whatever the window", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			yield* readUsersActivitySeries(tenant, new UsersAnalyticsRequest(WINDOW)).pipe(
				Effect.provide(warehouse(rows, ran)),
			)
			// Day 20,395 is 366 days before the window's last: the same year lifecycle and retention read.
			assert.isTrue(Str.includes("toStartOfMonth(toDate(20395))")(sqlOf(ran, "usersActiveRows")))
			assert.isTrue(Str.includes("Bucket = 0")(sqlOf(ran, "usersActiveRows")))
		}),
	)

	it.effect("resolves no services when nothing is scoped to a namespace", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			yield* readUsersActivitySeries(
				tenant,
				new UsersAnalyticsRequest({ ...WINDOW, services: ["checkout"] }),
			).pipe(Effect.provide(warehouse(rows, ran)))
			assert.isFalse(Arr.some(ran, (query) => query.context === "usersServiceNamespaces"))
		}),
	)
})

describe("readUsersLifecycle", () => {
	it.effect("resolves a namespace's services over that same year, so nobody seen earlier is new", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			yield* readUsersLifecycle(
				tenant,
				new UsersAnalyticsIntervalRequest({
					...WINDOW,
					interval: "day",
					namespaces: namespacesOf(["payments"]),
				}),
			).pipe(Effect.provide(warehouse(new Map(), ran)))
			// A service that went quiet before the window still decides who was first seen before it.
			assert.isTrue(Str.includes("2025-11-03")(sqlOf(ran, "usersServiceNamespaces")))
		}),
	)
})

describe("readUsersRetention", () => {
	it.effect("reports only the periods that have begun by the window's end", () =>
		Effect.gen(function* () {
			const rows: Rows = new Map([
				[
					"usersRetention",
					[
						{ cohort: "2026-10-19", period: "0", users: "10" },
						{ cohort: "2026-10-19", period: "1", users: "4" },
						{ cohort: "2026-10-26", period: "0", users: "20" },
					],
				],
			])
			const response = yield* readUsersRetention(
				tenant,
				new UsersAnalyticsIntervalRequest({
					startTime: "2026-10-19 00:00:00",
					endTime: WINDOW.endTime,
					interval: "week",
				}),
			).pipe(Effect.provide(warehouse(rows)))
			assert.deepStrictEqual(response.cohorts, [
				// Two weeks have begun since: one somebody came back in, one nobody has yet.
				{ cohort: "2026-10-19", size: 10, retained: [4, 0] },
				{ cohort: "2026-10-26", size: 20, retained: [0] },
				// The week still running has no later week to come back in.
				{ cohort: "2026-11-02", size: 0, retained: [] },
			])
		}),
	)
})

describe("readUsersScopes", () => {
	it.effect("splits the namespaces from the services, most users first", () =>
		Effect.gen(function* () {
			const rows: Rows = new Map([
				["usersServiceNamespaces", [{ service: "checkout", namespace: "payments", spans: "9" }]],
				[
					"usersScopes",
					[
						{ kind: "service", name: "ledger", namespace: "payments", users: "3" },
						{ kind: "namespace", name: "payments", namespace: "", users: "12" },
						{ kind: "service", name: "checkout", namespace: "payments", users: "11" },
						{ kind: "namespace", name: "storefront", namespace: "", users: "40" },
					],
				],
			])
			const response = yield* readUsersScopes(tenant, new UsersFacetsRequest(WINDOW)).pipe(
				Effect.provide(warehouse(rows)),
			)
			assert.deepStrictEqual(response.namespaces, [
				{ name: "storefront", count: 40 },
				{ name: "payments", count: 12 },
			])
			assert.deepStrictEqual(response.services, [
				{ name: "checkout", namespace: "payments", count: 11 },
				{ name: "ledger", namespace: "payments", count: 3 },
			])
		}),
	)
})
