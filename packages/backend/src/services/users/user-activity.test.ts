import { afterEach, assert, describe, it } from "@effect/vitest"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { Array as Arr, Effect, Layer, Schema, String as Str } from "effect"
import * as Policy from "@maple/domain/policy"
import {
	OrgId,
	RoleName,
	ServiceNamespace,
	UserDetailRequest,
	UserId,
	type TenantContext,
} from "@maple/domain/http"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import {
	compiledQueryAnswering,
	makeWarehouseServiceStub,
} from "@maple/backend/testing/warehouse-test-support"
import { readUserActivity, readUserProfile } from "./users-reads"

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const ORG = Schema.decodeSync(OrgId)("org_user_activity")
const USER = Schema.decodeSync(UserId)("user_member")
const asNamespace = Schema.decodeSync(ServiceNamespace)
const ADMIN = Schema.decodeSync(RoleName)("org:admin")
const tenant: TenantContext = {
	orgId: ORG,
	userId: USER,
	roles: [ADMIN],
	permissions: Policy.grantsOf([ADMIN]),
	authMode: "self_hosted",
}

const minuteRow = (minute: string, calls: number, errors: number, tools: ReadonlyArray<string>) => ({
	service: "docs-mcp",
	user: "user_42",
	client: "Claude Code",
	minute,
	kind: "agent",
	userName: "Ada",
	requests: calls,
	calls,
	errors,
	tools,
	firstSeen: `${minute}.000`,
	lastSeen: `${minute}.000`,
})

/** Query context to wire rows; an MCP row answers only when its server is in the query's list. */
const fixture = new Map<string, ReadonlyArray<Record<string, unknown>>>([
	[
		"usersServiceNamespaces",
		[
			{ service: "docs-mcp", namespace: "platform", spans: "10" },
			{ service: "web", namespace: "storefront", spans: "5" },
		],
	],
	[
		"mcpServices",
		[
			{ service: "docs-mcp", serverSpans: "4" },
			{ service: "maple-ai", serverSpans: "9" },
		],
	],
	[
		"userMcpSessionList",
		[
			{
				service: "maple-ai",
				sessionId: "sess-1",
				client: "Cursor",
				kind: "agent",
				user: "user_42",
				userName: "",
				requests: "6",
				calls: "3",
				errors: "1",
				tools: "2",
				firstSeen: "2026-11-01 10:00:00.000",
				lastSeen: "2026-11-01 10:05:00.000",
			},
		],
	],
	// Two bursts 40 minutes apart: the 30 minute idle gap splits them into two sessions.
	[
		"userMcpActivity",
		[
			minuteRow("2026-11-01 09:40:00", 1, 0, ["search"]),
			minuteRow("2026-11-01 09:00:00", 2, 0, ["search", "fetch"]),
			minuteRow("2026-11-01 09:01:00", 1, 1, ["fetch"]),
		],
	],
])

/** A warehouse answering each query from `rows` by context (or `context:service`). */
const warehouseOf = (
	rows: ReadonlyMap<string, ReadonlyArray<Record<string, unknown>>>,
	seen: Array<string>,
) => Layer.merge(createTestDb(createdDbs).layer, warehouseStubOf(rows, seen))

const warehouseStubOf = (
	rows: ReadonlyMap<string, ReadonlyArray<Record<string, unknown>>>,
	seen: Array<string>,
) =>
	Layer.succeed(
		WarehouseQueryService,
		makeWarehouseServiceStub({
			compiledQuery: compiledQueryAnswering((compiled, options) => {
				const context = options?.context ?? ""
				seen.push(context)
				const service = /ServiceName = '([^']+)'/.exec(compiled.sql)?.[1] ?? ""
				return rows.get(`${context}:${service}`) ?? rows.get(context) ?? []
			}),
		}),
	)

const run = (payload: UserDetailRequest, seen: Array<string>, sqls: Array<string> = []) =>
	readUserActivity(tenant, payload).pipe(
		Effect.provide(
			Layer.merge(
				createTestDb(createdDbs).layer,
				Layer.succeed(
					WarehouseQueryService,
					makeWarehouseServiceStub({
						compiledQuery: compiledQueryAnswering((compiled, options) => {
							const context = options?.context ?? ""
							seen.push(context)
							sqls.push(compiled.sql)
							const servers = /ServiceName IN \(([^)]*)\)/.exec(compiled.sql)?.[1]
							return Arr.filter(
								fixture.get(context) ?? [],
								(row) =>
									servers === undefined ||
									!("service" in row) ||
									Str.includes(`'${String(row.service)}'`)(servers),
							)
						}),
					}),
				),
			),
		),
	)

const request = (namespaces?: ReadonlyArray<string>) =>
	new UserDetailRequest({
		startTime: "2026-11-01 00:00:00",
		endTime: "2026-11-02 00:00:00",
		userId: "user_42",
		...(namespaces !== undefined && {
			namespaces: Arr.map(namespaces, (namespace) => asNamespace(namespace)),
		}),
	})

describe("readUserActivity", () => {
	it.effect("lists the user's MCP sessions across every server, issued and split at idle gaps", () =>
		Effect.gen(function* () {
			const response = yield* run(request(), [])
			assert.deepStrictEqual(
				Arr.map(response.mcpSessions, (session) => [session.service, session.source, session.calls]),
				[
					["maple-ai", "issued", 3],
					["docs-mcp", "user", 1],
					["docs-mcp", "user", 3],
				],
			)
			const [, later, earlier] = response.mcpSessions
			assert.isTrue(Str.startsWith("user:")(later?.sessionId ?? ""))
			assert.strictEqual(earlier?.tools, 2)
			assert.strictEqual(earlier?.errors, 1)
		}),
	)

	it.effect("puts each MCP session on the Activity timeline with its server", () =>
		Effect.gen(function* () {
			const response = yield* run(request(), [])
			assert.deepStrictEqual(
				Arr.map(response.activity, (item) => [item.kind, item.service, item.tone]),
				[
					["mcp", "maple-ai", "crit"],
					["mcp", "docs-mcp", "neutral"],
					["mcp", "docs-mcp", "crit"],
				],
			)
			assert.strictEqual(response.activity[0]?.sessionId, "sess-1")
		}),
	)

	it.effect("reads only the MCP servers under the picked namespace", () =>
		Effect.gen(function* () {
			const seen: Array<string> = []
			const sqls: Array<string> = []
			const response = yield* run(request(["platform"]), seen, sqls)
			assert.deepStrictEqual(
				[...new Set(Arr.map(response.mcpSessions, (session) => session.service))],
				["docs-mcp"],
			)
			assert.strictEqual(Arr.filter(seen, (context) => context === "userMcpSessionList").length, 1)
			assert.strictEqual(Arr.filter(seen, (context) => context === "userMcpActivity").length, 1)
			const mcpSql = Arr.filter(sqls, (sql) => Str.includes("mcp.session.id")(sql))
			// Both MCP reads ran, and each one carries the namespace filter.
			assert.strictEqual(mcpSql.length, 2)
			assert.isTrue(
				Arr.every(mcpSql, (sql) => Str.includes("['service.namespace'] IN ('platform')")(sql)),
			)
		}),
	)
})

describe("readUserProfile", () => {
	const sources = new Map<string, ReadonlyArray<Record<string, unknown>>>([
		["usersServiceNamespaces", [{ service: "web", namespace: "storefront", spans: "5" }]],
		["mcpServices", [{ service: "docs-mcp", serverSpans: "4" }]],
	])

	it.effect("answers no profile for a user no session, event or MCP request names", () =>
		Effect.gen(function* () {
			const response = yield* readUserProfile(tenant, request()).pipe(
				Effect.provide(warehouseOf(sources, [])),
			)
			assert.isNull(response.profile)
		}),
	)

	it.effect("names the group from its latest named replay when the latest session sent only the id", () =>
		Effect.gen(function* () {
			const seen: Array<string> = []
			const replay = {
				name: "Ada",
				email: "",
				nameAt: "1762000000",
				emailAt: "1762000000",
				groupId: "grp_acme",
				groupName: "",
				traitKeys: [],
				traitValues: [],
				traitsAt: "2026-11-01 09:00:00",
				country: "",
				sessions: "1",
				recordedMs: "0",
				errors: "0",
				firstSeen: "2026-11-01 09:00:00",
				lastSeen: "2026-11-01 11:00:00",
			}
			const rows = new Map([
				...sources,
				["userReplayProfile", [replay]],
				["usersGroupNames", [{ groupId: "grp_acme", groupName: "Acme Inc." }]],
			])
			const response = yield* readUserProfile(tenant, request()).pipe(
				Effect.provide(warehouseOf(rows, seen)),
			)
			assert.strictEqual(response.profile?.groupName, "Acme Inc.")
			assert.strictEqual(Arr.filter(seen, (context) => context === "usersGroupNames").length, 1)
		}),
	)

	it.effect("names the group as the list does when another user's replay renamed it", () =>
		Effect.gen(function* () {
			const seen: Array<string> = []
			const rows = new Map([
				...sources,
				[
					"userReplayProfile",
					[
						{
							name: "Ada",
							email: "",
							nameAt: "1762000000",
							emailAt: "1762000000",
							groupId: "grp_acme",
							groupName: "Acme",
							traitKeys: [],
							traitValues: [],
							traitsAt: "2026-11-01 09:00:00",
							country: "",
							sessions: "1",
							recordedMs: "0",
							errors: "0",
							firstSeen: "2026-11-01 09:00:00",
							lastSeen: "2026-11-01 11:00:00",
						},
					],
				],
				["usersGroupNames", [{ groupId: "grp_acme", groupName: "Acme Inc." }]],
			])
			const response = yield* readUserProfile(tenant, request()).pipe(
				Effect.provide(warehouseOf(rows, seen)),
			)
			assert.strictEqual(response.profile?.groupName, "Acme Inc.")
		}),
	)

	it.effect("merges each source's bounds and takes the replay's identity first", () =>
		Effect.gen(function* () {
			const rows = new Map([
				...sources,
				[
					"userReplayProfile",
					[
						{
							name: "Ada Lovelace",
							email: "ada@example.com",
							nameAt: "1762000000",
							emailAt: "1762000000",
							groupId: "grp_acme",
							groupName: "Acme Inc.",
							traitKeys: ["plan"],
							traitValues: ["pro"],
							traitsAt: "2026-11-01 09:00:00",
							country: "GB",
							sessions: "2",
							recordedMs: "90000",
							errors: "1",
							firstSeen: "2026-11-01 09:00:00",
							lastSeen: "2026-11-01 11:00:00",
						},
					],
				],
				[
					"userMcpSummary",
					[
						{
							name: "ada (mcp)",
							email: "",
							nameAt: "1761990000",
							emailAt: "0",
							requests: "6",
							calls: "3",
							firstSeen: "2026-11-01 08:30:00.000",
							lastSeen: "2026-11-01 12:15:00.000",
						},
					],
				],
			])
			const response = yield* readUserProfile(tenant, request()).pipe(
				Effect.provide(warehouseOf(rows, [])),
			)
			const profile = response.profile
			assert.isNotNull(profile)
			assert.strictEqual(profile?.name, "Ada Lovelace")
			assert.strictEqual(profile?.groupName, "Acme Inc.")
			assert.strictEqual(profile?.firstSeenMs, Date.parse("2026-11-01T08:30:00Z"))
			assert.strictEqual(profile?.lastSeenMs, Date.parse("2026-11-01T12:15:00Z"))
			assert.strictEqual(profile?.sessions, 2)
			assert.strictEqual(profile?.mcpCalls, 3)
			assert.deepStrictEqual(profile?.traits, [{ key: "plan", value: "pro" }])
		}),
	)
})
