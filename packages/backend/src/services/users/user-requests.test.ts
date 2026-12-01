import * as Policy from "@maple/domain/policy"
import { RoleName } from "@maple/domain/http"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { Array as Arr, Effect, Layer, Option, Order, Schema, String as Str } from "effect"
import {
	OrgId,
	ServiceNamespace,
	UserDetailRequest,
	UserId,
	UsersListRequest,
	WarehouseConfigError,
	WarehouseSchemaDriftError,
	type TenantContext,
} from "@maple/domain/http"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { compiledQueryReading, makeWarehouseServiceStub } from "@maple/backend/testing/warehouse-test-support"
import { readUserActivity, readUserLogs, readUserProfile, readUserTraces, readUsersList } from "./users-reads"

const asRole = Schema.decodeSync(RoleName)

// The users pages' span and log reads: rollup slices first, a raw read only where they point, and
// a cluster without `user_activity_hourly` (migration 0056) answering empty instead of failing.

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const ORG = Schema.decodeSync(OrgId)("org_user_requests")
const USER = Schema.decodeSync(UserId)("user_member")
const tenant: TenantContext = {
	orgId: ORG,
	userId: USER,
	roles: [asRole("org:admin")],
	permissions: Policy.grantsOf([asRole("org:admin")]),
	authMode: "self_hosted",
}

type Fixture = ReadonlyMap<string, ReadonlyArray<Record<string, unknown>>>
type Ran = Array<Readonly<{ context: string; sql: string }>>

const missingRollup = new WarehouseConfigError({
	message: "Code: 60. Table default.user_activity_hourly does not exist",
	pipeName: "usersList",
	clickhouseType: "UNKNOWN_TABLE",
})

/** A warehouse answering by query context; without the rollup, any SQL naming it fails like BYO. */
/** The warehouse double beside an empty database, which the issue lookups read. */
const warehouse = (fixture: Fixture, ran: Ran, hasRollup = true) =>
	Layer.merge(createTestDb(createdDbs).layer, warehouseStub(fixture, ran, hasRollup))

const warehouseStub = (fixture: Fixture, ran: Ran, hasRollup: boolean) =>
	Layer.succeed(
		WarehouseQueryService,
		makeWarehouseServiceStub({
			compiledQuery: compiledQueryReading((compiled, options) => {
				const context = options?.context ?? ""
				ran.push({ context, sql: compiled.sql })
				if (!hasRollup && Str.includes("user_activity_hourly")(compiled.sql))
					return Effect.fail(missingRollup)
				return Effect.succeed(fixture.get(context) ?? [])
			}),
		}),
	)

const request = new UserDetailRequest({
	startTime: "2026-11-01 00:00:00",
	endTime: "2026-11-02 00:00:00",
	userId: "user_42",
	namespaces: [Schema.decodeSync(ServiceNamespace)("storefront")],
})

/** One service's rollup row, active in a single hour; a bound with no count reads the epoch, as minIf does. */
const slice = (hour: string, serviceName: string, requestCount: number, logCount: number) => {
	const requestHour = requestCount > 0 ? hour : "1970-01-01 00:00:00"
	const logHour = logCount > 0 ? hour : "1970-01-01 00:00:00"
	return {
		serviceName,
		serviceNamespace: "storefront",
		spanCount: String(requestCount * 3),
		requestCount: String(requestCount),
		logCount: String(logCount),
		firstRequestHour: requestHour,
		lastRequestHour: requestHour,
		firstLogHour: logHour,
		lastLogHour: logHour,
	}
}

const fixture: Fixture = new Map<string, ReadonlyArray<Record<string, unknown>>>([
	[
		"userActivitySlices",
		[slice("2026-11-01 14:00:00", "checkout", 4, 0), slice("2026-11-01 09:00:00", "worker", 0, 7)],
	],
	[
		"userTraces",
		[
			{
				traceId: "a1b2",
				spanId: "s1",
				timestamp: "2026-11-01 14:12:00.000000000",
				serviceName: "checkout",
				spanName: "POST /checkout",
				spanKind: "Server",
				durationMs: "812.5",
				statusCode: "Error",
				isRoot: "1",
			},
		],
	],
	[
		"userOperations",
		[
			{
				serviceName: "checkout",
				spanName: "POST /checkout",
				requestCount: "4",
				errorCount: "1",
				p50DurationMs: "120",
				p95DurationMs: "812.5",
				lastSeen: "2026-11-01 14:12:00.000000000",
			},
		],
	],
	[
		"userLogs",
		[
			{
				timestamp: "2026-11-01 09:30:00.000000000",
				serviceName: "worker",
				severityText: "",
				severityNumber: "17",
				body: "charge failed",
				traceId: "",
				spanId: "",
			},
		],
	],
])

describe("readUserTraces", () => {
	it.effect("reads raw spans only from the services and hours the rollup saw requests in", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const response = yield* readUserTraces(tenant, request).pipe(
				Effect.provide(warehouse(fixture, ran)),
			)
			assert.deepStrictEqual(
				Arr.sort(
					Arr.map(ran, (query) => query.context),
					Order.String,
				),
				["userActivitySlices", "userOperations", "userTraces"],
			)
			const raw = Arr.findFirst(ran, (query) => query.context === "userTraces").pipe(
				Option.map((query) => query.sql),
				Option.getOrElse(() => ""),
			)
			assert.include(raw, "traces.ServiceName IN ('checkout')")
			assert.include(raw, "traces.Timestamp >= '2026-11-01 14:00:00'")
			assert.include(raw, "traces.Timestamp <= '2026-11-01 15:00:00'")
			assert.deepStrictEqual(
				Arr.map(response.traces, (trace) => [
					trace.traceId,
					trace.spanName,
					trace.status,
					trace.durationMs,
				]),
				[["a1b2", "POST /checkout", "Error", 812.5]],
			)
			assert.deepStrictEqual(response.operations, [
				{
					service: "checkout",
					spanName: "POST /checkout",
					requests: 4,
					errors: 1,
					p50Ms: 120,
					p95Ms: 812.5,
					lastSeenMs: Date.UTC(2026, 10, 1, 14, 12),
				},
			])
		}),
	)

	it.effect("never scans raw spans when the rollup holds no request from the user", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const empty = new Map([["userActivitySlices", [slice("2026-11-01 09:00:00", "worker", 0, 7)]]])
			const response = yield* readUserTraces(tenant, request).pipe(
				Effect.provide(warehouse(empty, ran)),
			)
			assert.deepStrictEqual(
				Arr.map(ran, (query) => query.context),
				["userActivitySlices"],
			)
			assert.deepStrictEqual(response.traces, [])
		}),
	)

	it.effect("answers empty on a cluster without the rollup, with no raw scan", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const response = yield* readUserTraces(tenant, request).pipe(
				Effect.provide(warehouse(fixture, ran, false)),
			)
			assert.deepStrictEqual(response.traces, [])
			assert.deepStrictEqual(response.operations, [])
			assert.isFalse(Arr.some(ran, (query) => query.context === "userTraces"))
		}),
	)
})

describe("readUserLogs", () => {
	it.effect("reads raw logs only where the rollup saw log lines, naming the level of a bare number", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const response = yield* readUserLogs(tenant, request).pipe(
				Effect.provide(warehouse(fixture, ran)),
			)
			assert.include(ran[1]?.sql ?? "", "logs.ServiceName IN ('worker')")
			assert.deepStrictEqual(
				Arr.map(response.logs, (log) => [log.severity, log.service, log.body]),
				[["ERROR", "worker", "charge failed"]],
			)
		}),
	)
})

const scopeRows: ReadonlyArray<readonly [string, ReadonlyArray<Record<string, unknown>>]> = [
	["usersServiceNamespaces", [{ service: "web", namespace: "storefront", spans: "5" }]],
	["mcpServices", []],
]

describe("a cluster without user_activity_hourly", () => {
	it.effect("lists users from the other sources instead of failing the directory", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				...scopeRows,
				[
					"usersList",
					[
						{
							userId: "user_42",
							name: "Ada",
							email: "",
							groupId: "",
							groupIds: [],
							namespaces: ["storefront"],
							firstSeen: "2026-11-01 08:00:00.000000000",
							lastSeen: "2026-11-01 09:00:00.000000000",
							lastSeenKey: "2026-11-01 09:00:00.000000000",
							sessions: "2",
							errors: "1",
							requests: "0",
							mcpSpans: "0",
							events: "3",
							spans: "0",
							logLines: "0",
							classifiedRequests: "0",
							mcpRequests: "0",
							webRequests: "0",
							mobileRequests: "0",
						},
					],
				],
			])
			const response = yield* readUsersList(
				tenant,
				new UsersListRequest({ startTime: request.startTime, endTime: request.endTime }),
			).pipe(Effect.provide(warehouse(rows, ran, false)))
			// The page's floor read hit the missing rollup first; the list ran once, without it.
			assert.include(
				Arr.findFirst(ran, (query) => query.context === "usersRecentFloor").pipe(
					Option.match({ onNone: () => "", onSome: (query) => query.sql }),
				),
				"FROM user_activity_hourly",
			)
			const lists = Arr.filter(ran, (query) => query.context === "usersList")
			assert.strictEqual(lists.length, 1)
			assert.notInclude(lists[0]?.sql ?? "", "user_activity_hourly")
			assert.deepStrictEqual(
				Arr.map(response.users, (user) => [user.userId, user.topRoute, user.activity]),
				[["user_42", null, []]],
			)
		}),
	)

	it.effect("leaves the profile's request figures unknown rather than zero", () =>
		Effect.gen(function* () {
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				...scopeRows,
				[
					"userEventsSummary",
					[
						{
							events: "3",
							distinctEvents: "2",
							firstSeen: "2026-11-01 08:00:00.000000000",
							lastSeen: "2026-11-01 09:00:00.000000000",
							lastSeenKey: "2026-11-01 09:00:00.000000000",
						},
					],
				],
			])
			const response = yield* readUserProfile(tenant, request).pipe(
				Effect.provide(warehouse(rows, [], false)),
			)
			assert.strictEqual(response.profile?.events, 3)
			assert.isNull(response.profile?.requests)
			assert.isNull(response.profile?.p95Ms)
			assert.isNull(response.profile?.traces)
			assert.deepStrictEqual(response.profile?.activity, [])
		}),
	)

	it.effect("keeps the activity timeline without its notable requests", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const response = yield* readUserActivity(tenant, request).pipe(
				Effect.provide(warehouse(new Map(scopeRows), ran, false)),
			)
			assert.deepStrictEqual(response.activity, [])
			assert.isFalse(Arr.some(ran, (query) => Str.startsWith("userNotable")(query.context)))
		}),
	)
})

describe("readUserActivity", () => {
	it.effect("puts the user's failed requests and error logs on the timeline", () =>
		Effect.gen(function* () {
			const notable = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				...scopeRows,
				["userActivitySlices", fixture.get("userActivitySlices") ?? []],
				["userNotableTraces", fixture.get("userTraces") ?? []],
				["userNotableLogs", fixture.get("userLogs") ?? []],
			])
			const ran: Ran = []
			const response = yield* readUserActivity(tenant, request).pipe(
				Effect.provide(warehouse(notable, ran)),
			)
			assert.deepStrictEqual(
				Arr.map(response.activity, (item) => [item.kind, item.tone, item.traceId]),
				[
					["request", "crit", "a1b2"],
					["log", "crit", null],
				],
			)
			assert.include(
				Option.match(
					Arr.findFirst(ran, (query) => query.context === "userNotableTraces"),
					{
						onNone: () => "",
						onSome: (query) => query.sql,
					},
				),
				"(traces.StatusCode = 'Error' OR traces.Duration >= 2000000000)",
			)
		}),
	)
})

const listRow = (userId: string, name: string) => ({
	userId,
	name,
	email: "",
	groupId: "",
	groupIds: [],
	namespaces: [],
	firstSeen: "2026-11-01 08:00:00.000000000",
	lastSeen: "2026-11-01 09:00:00.000000000",
	lastSeenKey: "2026-11-01 09:00:00.000000000",
	sessions: "0",
	errors: "0",
	requests: "3",
	mcpSpans: "3",
	events: "0",
	spans: "3",
	logLines: "0",
	classifiedRequests: "0",
	mcpRequests: "0",
	webRequests: "0",
	mobileRequests: "0",
})

describe("the directory's MCP-only users", () => {
	it.effect("take a missing name or email from their MCP spans, read only for rows missing one", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				["usersServiceNamespaces", []],
				["mcpServices", [{ service: "docs-mcp", serverSpans: "4" }]],
				[
					"usersList",
					[
						listRow("user_42", ""),
						listRow("user_7", "Grace"),
						{ ...listRow("user_9", "Linus"), email: "linus@example.com" },
					],
				],
				[
					"usersMcpNames",
					[
						{ userId: "user_42", name: "Ada", email: "ada@example.com" },
						{ userId: "user_7", name: "Grace Hopper", email: "grace@example.com" },
					],
				],
			])
			const response = yield* readUsersList(
				tenant,
				new UsersListRequest({ startTime: request.startTime, endTime: request.endTime }),
			).pipe(Effect.provide(warehouse(rows, ran)))
			assert.deepStrictEqual(
				Arr.map(response.users, (user) => [user.userId, user.name, user.email]),
				[
					["user_42", "Ada", "ada@example.com"],
					// The replay's name stays; only the missing email comes from MCP.
					["user_7", "Grace", "grace@example.com"],
					["user_9", "Linus", "linus@example.com"],
				],
			)
			const names = Option.match(
				Arr.findFirst(ran, (query) => query.context === "usersMcpNames"),
				{
					onNone: () => "",
					onSome: (query) => query.sql,
				},
			)
			assert.include(names, "traces.ServiceName IN ('docs-mcp')")
			assert.include(names, "IN ('user_42', 'user_7')")
			assert.notInclude(names, "user_9")
		}),
	)
})

describe("the directory's group names", () => {
	it.effect("names each listed group once, and leaves a group no replay named as its id", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				["usersServiceNamespaces", []],
				["mcpServices", []],
				[
					"usersList",
					[
						{ ...listRow("user_1", "Ada"), groupId: "grp_acme", groupIds: ["grp_acme"] },
						{ ...listRow("user_2", "Grace"), groupId: "grp_acme", groupIds: ["grp_acme"] },
						{ ...listRow("user_3", "Linus"), groupId: "grp_unnamed", groupIds: ["grp_unnamed"] },
						listRow("user_4", "Ken"),
					],
				],
				["usersGroupNames", [{ groupId: "grp_acme", groupName: "Acme Inc." }]],
			])
			const response = yield* readUsersList(
				tenant,
				new UsersListRequest({ startTime: request.startTime, endTime: request.endTime }),
			).pipe(Effect.provide(warehouse(rows, ran)))
			assert.deepStrictEqual(
				Arr.map(response.users, (user) => [user.userId, user.groupId, user.groupName]),
				[
					["user_1", "grp_acme", "Acme Inc."],
					["user_2", "grp_acme", "Acme Inc."],
					["user_3", "grp_unnamed", null],
					["user_4", null, null],
				],
			)
			const lookups = Arr.filter(ran, (query) => query.context === "usersGroupNames")
			assert.strictEqual(lookups.length, 1)
			assert.include(lookups[0]?.sql ?? "", "IN ('grp_acme', 'grp_unnamed')")
		}),
	)

	it.effect("lists the users with their group ids when the name lookup fails", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				["usersServiceNamespaces", []],
				["mcpServices", []],
				["usersList", [{ ...listRow("user_1", "Ada"), groupId: "grp_acme", groupIds: ["grp_acme"] }]],
			])
			const failingNames = Layer.succeed(
				WarehouseQueryService,
				makeWarehouseServiceStub({
					compiledQuery: compiledQueryReading((compiled, options) => {
						const context = options?.context ?? ""
						ran.push({ context, sql: compiled.sql })
						if (context === "usersGroupNames")
							return Effect.fail(
								new WarehouseConfigError({
									message: "Code: 159. Timeout",
									pipeName: context,
								}),
							)
						return Effect.succeed(rows.get(context) ?? [])
					}),
				}),
			)
			const response = yield* readUsersList(
				tenant,
				new UsersListRequest({ startTime: request.startTime, endTime: request.endTime }),
			).pipe(Effect.provide(failingNames))
			assert.deepStrictEqual(
				Arr.map(response.users, (user) => [user.groupId, user.groupName]),
				[["grp_acme", null]],
			)
		}),
	)

	it.effect("skips the lookup when no listed user has a group", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				["usersServiceNamespaces", []],
				["mcpServices", []],
				["usersList", [listRow("user_4", "Ken")]],
			])
			yield* readUsersList(
				tenant,
				new UsersListRequest({ startTime: request.startTime, endTime: request.endTime }),
			).pipe(Effect.provide(warehouse(rows, ran)))
			assert.isFalse(Arr.some(ran, (query) => query.context === "usersGroupNames"))
		}),
	)
})

describe("searching the directory on the rollup", () => {
	it.effect("finds an MCP-only user by the name its spans carry", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				["usersServiceNamespaces", []],
				["mcpServices", [{ service: "docs-mcp", serverSpans: "4" }]],
				["usersMcpNameSearch", [{ userId: "user_42" }]],
				["usersList", [listRow("user_42", "")]],
				["usersMcpNames", [{ userId: "user_42", name: "Ada Lovelace", email: "" }]],
			])
			const response = yield* readUsersList(
				tenant,
				new UsersListRequest({
					startTime: request.startTime,
					endTime: request.endTime,
					search: "lovelace",
				}),
			).pipe(Effect.provide(warehouse(rows, ran)))
			assert.deepStrictEqual(
				Arr.map(response.users, (user) => [user.userId, user.name]),
				[["user_42", "Ada Lovelace"]],
			)
			const searches = Arr.filter(ran, (query) => query.context === "usersMcpNameSearch")
			assert.strictEqual(searches.length, 1)
			assert.include(searches[0]?.sql ?? "", "traces.ServiceName IN ('docs-mcp')")
			assert.include(
				Option.match(
					Arr.findFirst(ran, (query) => query.context === "usersList"),
					{
						onNone: () => "",
						onSome: (query) => query.sql,
					},
				),
				"signals.userId IN ('user_42')",
			)
		}),
	)

	it.effect("runs no name search without a search term", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				["usersServiceNamespaces", []],
				["mcpServices", [{ service: "docs-mcp", serverSpans: "4" }]],
				["usersList", [listRow("user_7", "Grace")]],
			])
			yield* readUsersList(
				tenant,
				new UsersListRequest({ startTime: request.startTime, endTime: request.endTime }),
			).pipe(Effect.provide(warehouse(rows, ran)))
			assert.strictEqual(Arr.filter(ran, (query) => query.context === "usersList").length, 1)
			assert.isFalse(Arr.some(ran, (query) => query.context === "usersMcpNameSearch"))
		}),
	)
})

describe("readUserProfile", () => {
	it.effect("takes the top route and the request spark from the one summary read", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				...scopeRows,
				[
					"userActivitySummary",
					[
						{
							spanCount: "9",
							errorSpanCount: "0",
							requestCount: "4",
							failedRequestCount: "1",
							traceCount: "4",
							sessionCount: "0",
							p50DurationMs: "20",
							p95DurationMs: "80",
							logCount: "0",
							warnLogCount: "0",
							errorLogCount: "0",
							topRoutes: ["POST /checkout"],
							topRouteCounts: ["4"],
							requestHours: [String(Date.UTC(2026, 10, 1, 14) / 1000)],
							requestHourCounts: ["4"],
							firstSeen: "2026-11-01 14:00:00",
							lastSeen: "2026-11-01 14:30:00",
						},
					],
				],
			])
			const response = yield* readUserProfile(tenant, request).pipe(
				Effect.provide(warehouse(rows, ran)),
			)
			assert.strictEqual(response.profile?.topRoute, "POST /checkout")
			assert.deepStrictEqual(response.profile?.activity, [0, 0, 0, 0, 4, 0, 0])
			assert.isFalse(Arr.some(ran, (query) => query.context === "userActivityTotals"))
		}),
	)
})

describe("a directory page over a large org", () => {
	const bounded = (fixture: ReadonlyArray<readonly [string, ReadonlyArray<Record<string, unknown>>]>) =>
		new Map<string, ReadonlyArray<Record<string, unknown>>>([
			["usersServiceNamespaces", []],
			["mcpServices", [{ service: "docs-mcp", serverSpans: "4" }]],
			...fixture,
		])
	const list = (
		payload: Partial<ConstructorParameters<typeof UsersListRequest>[0]>,
		ran: Ran,
		rows: Fixture,
	) =>
		readUsersList(
			tenant,
			new UsersListRequest({ startTime: request.startTime, endTime: request.endTime, ...payload }),
		).pipe(Effect.provide(warehouse(rows, ran)))
	const floor = {
		floor: "2026-11-01 23:40:00.000000000",
		resume: "2026-11-01 23:40:00.000000001",
		rows: "20000",
	}

	it.effect("aggregates only the users active after the newest rows' floor", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const page = Arr.makeBy(3, (i) => listRow(`user_${i}`, ""))
			const response = yield* list(
				{ limit: 2 },
				ran,
				bounded([
					["usersRecentFloor", [floor]],
					["usersList", page],
				]),
			)
			const lists = Arr.filter(ran, (query) => query.context === "usersList")
			assert.strictEqual(lists.length, 1)
			assert.include(lists[0]?.sql ?? "", "> '2026-11-01 23:40:00.000000000'")
			assert.deepStrictEqual(
				Arr.map(response.users, (user) => user.userId),
				["user_0", "user_1"],
			)
			assert.strictEqual(response.next?.userId, "user_1")
		}),
	)

	it.effect("widens once when the floor leaves the page short, and still offers the next page", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const response = yield* list(
				{ limit: 5 },
				ran,
				bounded([
					["usersRecentFloor", [{ ...floor, rows: "200000" }]],
					["usersList", [listRow("user_0", "")]],
				]),
			)
			const floors = Arr.filter(ran, (query) => query.context === "usersRecentFloor")
			assert.deepStrictEqual(
				Arr.map(floors, (query) => Str.includes("LIMIT 200000")(query.sql)),
				[false, true],
			)
			assert.strictEqual(Arr.filter(ran, (query) => query.context === "usersList").length, 2)
			// More users rank below the floor, so the page carries a cursor though it is short.
			assert.strictEqual(response.next?.userId, "user_0")
		}),
	)

	it.effect("resumes just above the floor when no user ranks above it", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const resume = "2026-11-01 23:40:00.000000001"
			const response = yield* list(
				{ limit: 5, hasErrors: true },
				ran,
				bounded([
					["usersMatching", [{ users: "900000" }]],
					["usersRecentFloor", [{ ...floor, resume, rows: "200000" }]],
					["usersList", []],
				]),
			)
			assert.deepStrictEqual(response.users, [])
			assert.strictEqual(response.next?.lastSeen, resume)
		}),
	)

	it.effect("reads every user when the window holds fewer rows than the floor needs", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const response = yield* list(
				{},
				ran,
				bounded([
					["usersRecentFloor", [{ ...floor, rows: "12" }]],
					["usersList", [listRow("user_0", "")]],
				]),
			)
			const lists = Arr.filter(ran, (query) => query.context === "usersList")
			assert.notInclude(lists[0]?.sql ?? "", "'2026-11-01 23:40:00.000000000'")
			assert.isUndefined(response.next)
		}),
	)

	it.effect("reads all the users a selective filter matches, without a floor", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			yield* list(
				{ hasErrors: true },
				ran,
				bounded([
					["usersMatching", [{ users: "49" }]],
					["usersList", [listRow("user_0", "")]],
				]),
			)
			assert.isFalse(Arr.some(ran, (query) => query.context === "usersRecentFloor"))
			const lists = Arr.filter(ran, (query) => query.context === "usersList")
			assert.strictEqual(lists.length, 1)
		}),
	)

	it.effect("falls back to the floor when the filter matches too many users to read", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			yield* list(
				{ search: "a" },
				ran,
				bounded([
					["usersMatching", [{ users: "900000" }]],
					["usersRecentFloor", [floor]],
					["usersList", Arr.makeBy(201, (i) => listRow(`user_${i}`, "a"))],
				]),
			)
			const lists = Arr.filter(ran, (query) => query.context === "usersList")
			assert.include(lists[0]?.sql ?? "", "> '2026-11-01 23:40:00.000000000'")
		}),
	)
})

const missingIdentity = new WarehouseSchemaDriftError({
	message: "Code: 47. Unknown expression identifier `UserEmail` in scope SELECT ...",
	pipeName: "usersList",
	clickhouseType: "UNKNOWN_IDENTIFIER",
})

/** A cluster with the rollup but without migration 0065: any SQL reading its identity states fails. */
const withoutIdentity = (fixture: Fixture, ran: Ran) =>
	Layer.merge(createTestDb(createdDbs).layer, withoutIdentityStub(fixture, ran))

const withoutIdentityStub = (fixture: Fixture, ran: Ran) =>
	Layer.succeed(
		WarehouseQueryService,
		makeWarehouseServiceStub({
			compiledQuery: compiledQueryReading((compiled, options) => {
				const context = options?.context ?? ""
				ran.push({ context, sql: compiled.sql })
				if (Str.includes("(UserEmail)")(compiled.sql)) return Effect.fail(missingIdentity)
				return Effect.succeed(fixture.get(context) ?? [])
			}),
		}),
	)

describe("users named by their spans and logs", () => {
	it.effect("lists the email the rollup kept for a user no replay or MCP span named", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				...scopeRows,
				["usersList", [{ ...listRow("user_42", ""), email: "ada@example.com" }]],
			])
			const response = yield* readUsersList(
				tenant,
				new UsersListRequest({ startTime: request.startTime, endTime: request.endTime }),
			).pipe(Effect.provide(warehouse(rows, ran)))
			assert.deepStrictEqual(
				Arr.map(response.users, (user) => [user.userId, user.email]),
				[["user_42", "ada@example.com"]],
			)
			const lists = Arr.filter(ran, (query) => query.context === "usersList")
			assert.include(lists[0]?.sql ?? "", "argMaxIfMerge(UserEmail)")
		}),
	)

	it.effect("lists users without the rollup's identity on a cluster missing migration 0065", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				...scopeRows,
				["usersList", [listRow("user_42", "")]],
			])
			const response = yield* readUsersList(
				tenant,
				new UsersListRequest({ startTime: request.startTime, endTime: request.endTime }),
			).pipe(Effect.provide(withoutIdentity(rows, ran)))
			assert.deepStrictEqual(
				Arr.map(response.users, (user) => user.userId),
				["user_42"],
			)
			const lists = Arr.filter(ran, (query) => query.context === "usersList")
			// The first attempt asked for the identity and was refused.
			assert.isTrue(Arr.some(ran, (query) => Str.includes("(UserEmail)")(query.sql)))
			assert.notInclude(lists.at(-1)?.sql ?? "", "(UserEmail)")
			// The channels survive the retry: only the identity is dropped.
			assert.include(lists.at(-1)?.sql ?? "", "WebRequestCount")
		}),
	)

	it.effect("gives the profile the email the rollup kept, and none on a cluster missing 0065", () =>
		Effect.gen(function* () {
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				...scopeRows,
				[
					"userEventsSummary",
					[
						{
							events: "1",
							distinctEvents: "1",
							firstSeen: "2026-11-01 08:00:00.000000000",
							lastSeen: "2026-11-01 09:00:00.000000000",
						},
					],
				],
				[
					"userActivityIdentity",
					[{ name: "Ada", email: "ada@example.com", nameAt: "1762000000", emailAt: "1762000000" }],
				],
			])
			const named = yield* readUserProfile(tenant, request).pipe(Effect.provide(warehouse(rows, [])))
			assert.deepStrictEqual([named.profile?.name, named.profile?.email], ["Ada", "ada@example.com"])
			const old = yield* readUserProfile(tenant, request).pipe(
				Effect.provide(withoutIdentity(rows, [])),
			)
			assert.deepStrictEqual([old.profile?.name, old.profile?.email], [null, null])
		}),
	)

	it.effect("gives the profile the newest name and email across replays and spans, as the list does", () =>
		Effect.gen(function* () {
			const replay = {
				name: "Ada",
				email: "ada@old.example",
				nameAt: "1762000000",
				emailAt: "1761990000",
				groupId: "",
				groupName: "",
				traitKeys: [],
				traitValues: [],
				traitsAt: "2026-11-01 08:00:00",
				country: "",
				sessions: "1",
				recordedMs: "0",
				errors: "0",
				firstSeen: "2026-11-01 08:00:00",
				lastSeen: "2026-11-01 09:00:00",
			}
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				...scopeRows,
				["userReplayProfile", [replay]],
				[
					"userActivityIdentity",
					[{ name: "ada", email: "ada@new.example", nameAt: "1761900000", emailAt: "1762000000" }],
				],
			])
			const response = yield* readUserProfile(tenant, request).pipe(Effect.provide(warehouse(rows, [])))
			// The spans' email is newer than the replay's; the replay's name is newer than the spans'.
			assert.deepStrictEqual(
				[response.profile?.name, response.profile?.email],
				["Ada", "ada@new.example"],
			)
		}),
	)
})
