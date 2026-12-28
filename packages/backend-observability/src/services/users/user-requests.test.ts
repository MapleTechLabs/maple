import * as Policy from "@maple/domain/policy"
import { RoleName } from "@maple/domain/http"
import { assert, describe, it } from "@effect/vitest"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { Array as Arr, Effect, Layer, Option, Schema, String as Str } from "effect"
import {
	OrgId,
	ServiceNamespace,
	UserDetailRequest,
	UserRowsRequest,
	UserId,
	UsersGroupsRequest,
	UsersListRequest,
	WarehouseConfigError,
	WarehouseSchemaDriftError,
	type TenantContext,
} from "@maple/domain/http"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import {
	compiledQueryReading,
	makeWarehouseServiceStub,
} from "@maple/backend-core/warehouse/warehouse-test-support"
import {
	readUserActivity,
	readUserEvents,
	readUserOverview,
	readUserProfile,
	readUserTraces,
	readUsersGroups,
	readUsersList,
} from "./users-reads"

const asRole = Schema.decodeSync(RoleName)

// The users pages' span and log reads: rollup slices first, a raw read only where they point, and
// a cluster without `user_activity_hourly` (migration 0056) answering empty instead of failing.

const freshDb = useFreshTestDb()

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
	Layer.merge(freshDb().layer, warehouseStub(fixture, ran, hasRollup))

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

const rowsRequest = (offset?: number) =>
	new UserRowsRequest({
		...request,
		...Option.match(Option.fromUndefinedOr(offset), {
			onNone: () => undefined,
			onSome: (offset) => ({ offset }),
		}),
	})

/** One service's rollup row, active in a single hour whose requests and logs all count as notable. */
const slice = (hour: string, serviceName: string, requestCount: number, logCount: number) => ({
	serviceName,
	serviceNamespace: "storefront",
	spanCount: String(requestCount * 3),
	requestCount: String(requestCount),
	logCount: String(logCount),
	hours: [Date.parse(`${hour}Z`) / 1000],
	hourRequests: [requestCount],
	hourFailedRequests: [requestCount],
	hourSlowestMs: [0],
	hourLogs: [logCount],
	hourWarnLogs: [logCount],
})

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
				attributes: { "http.route": "/checkout", "url.path": "" },
			},
		],
	],
	[
		"userOperations",
		[
			{
				serviceName: "checkout",
				spanName: "POST /checkout",
				method: "POST",
				host: "",
				route: "/checkout",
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
	it.effect("answers empty on a cluster without the rollup, with no raw scan", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const response = yield* readUserTraces(tenant, rowsRequest()).pipe(
				Effect.provide(warehouse(fixture, ran, false)),
			)
			assert.deepStrictEqual(response.traces, [])
			assert.deepStrictEqual(response.operations, [])
			assert.isFalse(Arr.some(ran, (query) => query.context === "userTraces"))
		}),
	)

	it.effect("pages the requests, and reads the endpoint summary with the first page only", () =>
		Effect.gen(function* () {
			const row = (fixture.get("userTraces") ?? [])[0] ?? {}
			const full = new Map([...fixture, ["userTraces", Arr.makeBy(101, () => row)] as const])
			const first: Ran = []
			const page = yield* readUserTraces(tenant, rowsRequest()).pipe(
				Effect.provide(warehouse(full, first)),
			)
			assert.strictEqual(page.traces.length, 100)
			assert.isTrue(page.hasMore)
			assert.deepStrictEqual(page.traces[0]?.attributes, { "http.route": "/checkout" })
			assert.strictEqual(page.operations[0]?.route, "/checkout")
			const next: Ran = []
			const last = yield* readUserTraces(tenant, rowsRequest(100)).pipe(
				Effect.provide(warehouse(fixture, next)),
			)
			assert.isFalse(last.hasMore)
			assert.isFalse(Arr.some(next, (query) => query.context === "userOperations"))
			assert.include(
				Arr.join(
					Arr.map(
						Arr.filter(next, (query) => query.context === "userTraces"),
						(query) => query.sql,
					),
					"",
				),
				"OFFSET 100",
			)
		}),
	)
})

describe("the hours a raw read opens", () => {
	const contexts = (ran: Ran, context: string) => Arr.filter(ran, (query) => query.context === context)
	const slices = [
		slice("2026-11-01 14:00:00", "checkout", 300, 0),
		slice("2026-11-01 02:00:00", "worker", 9, 0),
	]

	it.effect("reads the newest hours that fill the page, and older ones only when it falls short", () =>
		Effect.gen(function* () {
			const row = (fixture.get("userTraces") ?? [])[0] ?? {}
			const read = (count: number, ran: Ran) =>
				readUserTraces(tenant, rowsRequest()).pipe(
					Effect.provide(
						warehouse(
							new Map<string, ReadonlyArray<Record<string, unknown>>>([
								["userActivitySlices", slices],
								["userTraces", Arr.makeBy(count, () => row)],
							]),
							ran,
						),
					),
				)
			const full: Ran = []
			yield* read(101, full)
			assert.strictEqual(contexts(full, "userTraces").length, 1)
			assert.notInclude(contexts(full, "userTraces")[0]?.sql ?? "", "worker")
			const short: Ran = []
			const response = yield* read(40, short)
			assert.strictEqual(contexts(short, "userTraces").length, 2)
			assert.include(contexts(short, "userTraces")[1]?.sql ?? "", "worker")
			assert.isFalse(response.hasMore)
			assert.isUndefined(response.operationsSinceMs)
		}),
	)

	it.effect("totals a machine user's endpoints from the hours it can scan, and says since when", () =>
		Effect.gen(function* () {
			const busy = [
				slice("2026-11-01 14:00:00", "checkout", 200_000, 0),
				slice("2026-11-01 13:00:00", "checkout", 200_000, 0),
			]
			const response = yield* readUserTraces(tenant, rowsRequest()).pipe(
				Effect.provide(warehouse(new Map([...fixture, ["userActivitySlices", busy] as const]), [])),
			)
			assert.strictEqual(response.operationsSinceMs, Date.UTC(2026, 10, 1, 14))
		}),
	)

	it.effect("skips the notable and MCP reads when the rollup shows none for the user", () =>
		Effect.gen(function* () {
			const calm = {
				...slice("2026-11-01 14:00:00", "checkout", 5, 5),
				hourFailedRequests: [0],
				hourWarnLogs: [0],
			}
			const read = (coverage: ReadonlyArray<Record<string, unknown>>, ran: Ran) =>
				readUserActivity(tenant, request).pipe(
					Effect.provide(
						warehouse(
							new Map<string, ReadonlyArray<Record<string, unknown>>>([
								["userActivityCoverage", coverage],
								[
									"usersServiceNamespaces",
									[{ service: "docs-mcp", namespace: "storefront", spans: "5" }],
								],
								["mcpServices", [{ service: "docs-mcp", serverSpans: "4" }]],
								["userActivitySlices", [calm]],
							]),
							ran,
						),
					),
				)
			const ran: Ran = []
			yield* read([{ hour: "2026-10-31 09:00:00" }], ran)
			const uncovered: Ran = []
			yield* read([], uncovered)
			// The rollup began inside the window: a server it lacks may hold older sessions.
			assert.isNotEmpty(
				Arr.flatMap(["userMcpActivity", "userMcpSessionList"], (context) =>
					contexts(uncovered, context),
				),
			)
			assert.deepStrictEqual(
				Arr.flatMap(
					["userNotableTraces", "userNotableLogs", "userMcpActivity", "userMcpSessionList"],
					(context) => contexts(ran, context),
				),
				[],
			)
		}),
	)
})

const scopeRows: ReadonlyArray<readonly [string, ReadonlyArray<Record<string, unknown>>]> = [
	["usersServiceNamespaces", [{ service: "web", namespace: "storefront", spans: "5" }]],
	["mcpServices", []],
]

describe("readUserEvents", () => {
	it.effect("keeps each event's properties, page, session and trace", () =>
		Effect.gen(function* () {
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				...scopeRows,
				[
					"userEvents",
					[
						{
							timestamp: "2026-11-01 09:30:00.000000000",
							name: "plan_upgraded",
							source: "browser",
							service: "web",
							pagePath: "/billing",
							host: "app.example.com",
							sessionId: "s1",
							recorded: "false",
							traceId: "t1",
							seq: "3",
							propertyKeys: ["plan"],
							propertyValues: ["pro"],
						},
					],
				],
			])
			const response = yield* readUserEvents(tenant, rowsRequest()).pipe(
				Effect.provide(warehouse(rows, [])),
			)
			assert.isFalse(response.hasMore)
			assert.deepInclude(response.events[0], {
				pagePath: "/billing",
				properties: [{ key: "plan", value: "pro" }],
				sessionId: "s1",
				isRecorded: false,
				traceId: "t1",
			})
		}),
	)
})

it.effect("a failed coverage check keeps the profile, with the MCP requests from before the rollup", () =>
	Effect.gen(function* () {
		const mcp = {
			name: "",
			email: "",
			nameAt: "0",
			emailAt: "0",
			requests: "10",
			calls: "10",
			firstSeen: "2026-11-01 02:00:00.000000000",
			lastSeen: "2026-11-01 14:00:00.000000000",
			services: ["docs-mcp"],
			serviceRequests: ["10"],
		}
		const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
			["usersServiceNamespaces", [{ service: "docs-mcp", namespace: "storefront", spans: "5" }]],
			["mcpServices", [{ service: "docs-mcp", serverSpans: "4" }]],
			["userActivitySlices", [slice("2026-11-01 14:00:00", "docs-mcp", 1, 0)]],
			["userMcpSummary", [mcp]],
		])
		const stub = Layer.succeed(
			WarehouseQueryService,
			makeWarehouseServiceStub({
				compiledQuery: compiledQueryReading((_compiled, options) =>
					options?.context === "userActivityCoverage"
						? Effect.fail(
								new WarehouseConfigError({
									message: "Timeout exceeded",
									pipeName: "coverage",
								}),
							)
						: Effect.succeed(rows.get(options?.context ?? "") ?? []),
				),
			}),
		)
		const { profile } = yield* readUserProfile(tenant, request).pipe(
			Effect.provide(Layer.merge(freshDb().layer, stub)),
		)
		assert.strictEqual(profile?.mcpRequests, 10)
		assert.deepStrictEqual(profile?.services, [
			{ service: "docs-mcp", namespace: "storefront", signals: 10 },
		])
	}),
)

describe("readUserActivity", () => {
	it.effect("stops at the scan bound and says where, unless the caller cannot continue", () =>
		Effect.gen(function* () {
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				...scopeRows,
				[
					"userActivitySlices",
					[
						{ ...slice("2026-11-01 14:00:00", "checkout", 200_000, 0), hourFailedRequests: [1] },
						{ ...slice("2026-11-01 09:00:00", "worker", 5, 0), hourFailedRequests: [1] },
					],
				],
			])
			const bounded: Ran = []
			const page = yield* readUserActivity(tenant, request).pipe(
				Effect.provide(warehouse(rows, bounded)),
			)
			const whole: Ran = []
			const all = yield* readUserActivity(tenant, request, { readsEveryRequest: true }).pipe(
				Effect.provide(warehouse(rows, whole)),
			)
			const reads = (ran: Ran) =>
				Arr.some(
					ran,
					({ context, sql }) => context === "userNotableTraces" && Str.includes("worker")(sql),
				)
			assert.deepStrictEqual([page.activity.length, page.olderThan], [0, "2026-11-01 14:00:00"])
			assert.isFalse(reads(bounded))
			assert.isUndefined(all.olderThan)
			assert.isTrue(reads(whole))
		}),
	)

	it.effect("reads every request for an overview that cannot continue", () =>
		Effect.gen(function* () {
			const rows = new Map<string, ReadonlyArray<Record<string, unknown>>>([
				...scopeRows,
				[
					"userActivitySlices",
					[
						{ ...slice("2026-11-01 14:00:00", "checkout", 200_000, 0), hourFailedRequests: [1] },
						{ ...slice("2026-11-01 09:00:00", "worker", 5, 0), hourFailedRequests: [1] },
					],
				],
			])
			const stopsAt = (options?: { readonly readsEveryRequest: boolean }) =>
				readUserOverview(tenant, request, options).pipe(
					Effect.provide(Layer.merge(freshDb().layer, warehouse(rows, []))),
					Effect.map(({ activity }) => activity.olderThan),
				)
			assert.strictEqual(yield* stopsAt(), "2026-11-01 14:00:00")
			assert.isUndefined(yield* stopsAt({ readsEveryRequest: true }))
		}),
	)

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
			new UsersListRequest({
				startTime: "2026-10-26 00:00:00",
				endTime: "2026-11-02 00:00:00",
				...payload,
			}),
		).pipe(Effect.provide(warehouse(rows, ran)))
	const floor = {
		floor: "2026-11-01 23:40:00.000000000",
		resume: "2026-11-01 23:40:00.000000001",
		rows: "20000",
	}

	it.effect("aggregates only the users active after the newest rows' floor", () =>
		Effect.gen(function* () {
			{
				const ran: Ran = []
				const page = Arr.makeBy(3, (i) => listRow(`user_${i}`, ""))
				const response = yield* list(
					{ limit: 2 },
					ran,
					bounded([
						["usersRecentFloor", [{ ...floor, rows: "200000" }]],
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
			}
			{
				// widens once when the floor leaves the page short, and still offers the next page
				const ran: Ran = []
				const response = yield* list(
					{ limit: 5, hasErrors: true },
					ran,
					bounded([
						["usersMatching", [{ users: "900000" }]],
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
			}
			{
				// resumes just above the floor when no user ranks above it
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
			}
			{
				// reads every user when the window holds fewer rows than the floor needs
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
			}
			{
				// reads all the users a selective filter matches, without a floor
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
			}
			{
				// falls back to the floor when the filter matches too many users to read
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
			}
		}),
	)
})

describe("an unfiltered first page", () => {
	const contexts = (ran: Ran, context: string) => Arr.filter(ran, (query) => query.context === context)
	const recentIds = (count: number) =>
		Arr.makeBy(count, (i) => ({ userId: `user_${i}`, lastSeen: "2026-11-01 23:59:00.000000000" }))
	const list = (startTime: string, rows: Fixture, ran: Ran, topRoutes = false) =>
		readUsersList(tenant, new UsersListRequest({ startTime, endTime: "2026-11-02 00:00:00", limit: 2 }), {
			topRoutes,
		}).pipe(Effect.provide(warehouse(rows, ran)))
	const rowsOf = (count: number): Fixture =>
		new Map<string, ReadonlyArray<Record<string, unknown>>>([
			["usersServiceNamespaces", []],
			["mcpServices", [{ service: "docs-mcp", serverSpans: "4" }]],
			["usersRecentIds", recentIds(count)],
			["usersList", Arr.makeBy(count, (i) => listRow(`user_${i}`, ""))],
		])

	it.effect("reads only the users the last hour names, and no raw MCP spans", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const response = yield* list("2026-10-26 00:00:00", rowsOf(3), ran)
			assert.deepStrictEqual(
				Arr.map(response.users, (user) => user.userId),
				["user_0", "user_1"],
			)
			assert.strictEqual(response.next?.userId, "user_1")
			const [ids, ...more] = contexts(ran, "usersRecentIds")
			assert.include(ids?.sql ?? "", "> '2026-11-01 23:00:00'")
			assert.deepStrictEqual(more, [])
			assert.include(contexts(ran, "usersList")[0]?.sql ?? "", "IN ('user_0', 'user_1', 'user_2')")
			assert.deepStrictEqual(contexts(ran, "usersRecentFloor"), [])
			assert.deepStrictEqual(contexts(ran, "usersMcpNames"), [])
			const totals = contexts(ran, "userActivityTotals")
			assert.strictEqual(totals.length, 1)
			assert.notInclude(totals[0]?.sql ?? "", "TopRoutes")
		}),
	)

	it.effect("widens to a day, then ranks the whole window, when too few users were just seen", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			yield* list("2026-10-26 00:00:00", rowsOf(2), ran)
			assert.deepStrictEqual(
				Arr.map(contexts(ran, "usersRecentIds"), (query) =>
					Str.includes("> '2026-11-01 00:00:00'")(query.sql),
				),
				[false, true],
			)
			assert.strictEqual(contexts(ran, "usersRecentFloor").length, 1)
		}),
	)

	it.effect("answers a day's window whole, however few users it holds", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const response = yield* list("2026-11-01 00:00:00", rowsOf(1), ran)
			assert.strictEqual(response.users.length, 1)
			assert.isUndefined(response.next)
			assert.deepStrictEqual(contexts(ran, "usersRecentFloor"), [])
		}),
	)

	it.effect("reads each user's busiest route only when asked", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			yield* list("2026-10-26 00:00:00", rowsOf(3), ran, true)
			assert.include(contexts(ran, "userActivityTotals")[0]?.sql ?? "", "TopRoutes")
		}),
	)

	it.effect("finds a user by an MCP email that another source's newer one hides", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			yield* readUsersList(
				tenant,
				new UsersListRequest({
					startTime: "2026-10-26 00:00:00",
					endTime: "2026-11-02 00:00:00",
					search: "ada@work.example",
				}),
			).pipe(
				Effect.provide(
					warehouse(
						new Map([
							...rowsOf(1),
							["usersMcpNameSearch", [{ userId: "user_ada" }]] as const,
							["usersMatching", [{ users: "1" }]] as const,
						]),
						ran,
					),
				),
			)
			assert.include(contexts(ran, "usersMatching")[0]?.sql ?? "", "'user_ada'")
			// Once to pick the candidates, once on the merged user.
			assert.isAtLeast(Str.split("'user_ada'")(contexts(ran, "usersList")[0]?.sql ?? "").length, 3)
			assert.deepStrictEqual(contexts(ran, "usersMcpNames"), [])
		}),
	)

	it.effect("names users from their MCP spans on a rollup without migration 0065", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			const noIdentity = new WarehouseSchemaDriftError({
				message: "Code: 47. Unknown expression identifier `UserNameAt`",
				pipeName: "usersList",
				clickhouseType: "UNKNOWN_IDENTIFIER",
			})
			const rows = new Map([
				...rowsOf(3),
				["usersMcpNames", [{ userId: "user_0", name: "Ada", email: "" }]] as const,
			])
			const response = yield* readUsersList(
				tenant,
				new UsersListRequest({
					startTime: "2026-10-26 00:00:00",
					endTime: "2026-11-02 00:00:00",
					limit: 2,
				}),
			).pipe(
				Effect.provideService(
					WarehouseQueryService,
					makeWarehouseServiceStub({
						compiledQuery: compiledQueryReading((compiled, options) => {
							const context = options?.context ?? ""
							ran.push({ context, sql: compiled.sql })
							return Str.includes("UserNameAt")(compiled.sql)
								? Effect.fail(noIdentity)
								: Effect.succeed(rows.get(context) ?? [])
						}),
					}),
				),
			)
			assert.strictEqual(response.users[0]?.name, "Ada")
			assert.strictEqual(contexts(ran, "usersMcpNames").length, 1)
		}),
	)
})

describe("the directory by group", () => {
	const groupRow = (groupId: string, users: number) => ({
		groupId,
		users: `${users}`,
		activeToday: "0",
		withErrors: "0",
		withReplay: "0",
		sessions: "0",
		errors: "0",
		requests: "0",
		firstSeen: "2026-11-01 10:00:00.000000000",
		lastSeen: "2026-11-01 11:00:00.000000000",
	})
	const read = (ungrouped: number, ran: Ran, hasErrors?: boolean) =>
		readUsersGroups(
			tenant,
			new UsersGroupsRequest({
				startTime: "2026-10-26 00:00:00",
				endTime: "2026-11-02 00:00:00",
				...(hasErrors === true && { hasErrors }),
			}),
		).pipe(
			Effect.map(({ groups }) => Arr.map(groups, (group) => [group.groupId, group.users])),
			Effect.provide(
				warehouse(
					new Map([
						["usersGroups", [groupRow("grp_acme", 3)]],
						["usersUngrouped", [groupRow("", ungrouped)]],
					]),
					ran,
				),
			),
		)

	it.effect("counts the users in no group apart, and leaves them out when there are none", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* read(20_000_000, []), [
				["grp_acme", 3],
				[null, 20_000_000],
			])
			assert.deepStrictEqual(yield* read(0, []), [["grp_acme", 3]])
		}),
	)

	it.effect("reads a filtered view in one query, bounded to the matching users", () =>
		Effect.gen(function* () {
			const ran: Ran = []
			assert.deepStrictEqual(yield* read(5, ran, true), [["grp_acme", 3]])
			assert.isFalse(Arr.some(ran, (query) => query.context === "usersUngrouped"))
		}),
	)
})

describe("users named by their spans and logs", () => {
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
				devices: [],
				deviceSessions: [],
				services: ["web"],
				serviceSessions: ["1"],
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
