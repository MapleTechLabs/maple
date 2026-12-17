import { afterEach, assert, describe, it } from "@effect/vitest"
import { makeGate } from "@maple/backend/testing/gate"
import { nth } from "@maple/backend/testing/nth"
import { SupabaseOAuthService } from "@maple/backend/services/auth/SupabaseOAuthService"
import {
	Number as Num,
	ConfigProvider,
	Effect,
	Fiber,
	Layer,
	Predicate,
	Schema,
	Array as Arr,
	String as Str,
	DateTime,
	Option,
} from "effect"
import { TestClock } from "effect/testing"
import { FetchHttpClient } from "effect/http"
import { OrgId, PlanetScaleFeaturesRequest, UserId } from "@maple/domain/http"
import { EnvTestLive } from "@maple/backend/testing/env-test-support"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import { PlanetScaleConnectionService } from "./PlanetScaleConnectionService"
import { PlanetScaleDiscoveryCache } from "./PlanetScaleDiscoveryService"
import { PlanetScaleWebhookService } from "./PlanetScaleWebhookService"
import { PlanetScaleOAuthService } from "@maple/backend/services/auth/PlanetScaleOAuthService"
import { PlanetScaleService, deployRequestTimelineRows } from "./PlanetScaleService"
import { insertPlanetScaleEvent } from "./planetscale/webhook-events"
import { ScrapeTargetsService } from "./ScrapeTargetsService"
import { ScrapeTargetRuntimeService } from "./ScrapeTargetRuntimeService"

const trackedDbs: TestDb[] = []
const originalFetch = globalThis.fetch

afterEach(async () => {
	globalThis.fetch = originalFetch
	await cleanupTestDbs(trackedDbs)
})

const makeConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			PLANETSCALE_OAUTH_CLIENT_ID: "ps-client-id",
			PLANETSCALE_OAUTH_CLIENT_SECRET: "ps-client-secret",
		}),
	)

const makeLayer = (
	testDb: TestDb,
	/** Replaces the webhook service the poller calls; the connection service keeps the real one. */
	pollerWebhooks?: Layer.Layer<PlanetScaleWebhookService>,
) => {
	const oauthLive = PlanetScaleOAuthService.layer
	const discoveryCacheLive = PlanetScaleDiscoveryCache.layer
	const webhooksLive = Layer.effect(PlanetScaleWebhookService, PlanetScaleWebhookService.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(oauthLive),
	)
	const scrapeTargetsLive = ScrapeTargetsService.layer
	const scrapeTargetRuntimeLive = Layer.effect(
		ScrapeTargetRuntimeService,
		ScrapeTargetRuntimeService.make,
	).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(Layer.mergeAll(oauthLive, SupabaseOAuthService.layer)),
	)
	return Layer.mergeAll(
		Layer.effect(PlanetScaleService, PlanetScaleService.make).pipe(
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(Layer.mergeAll(pollerWebhooks ?? webhooksLive, oauthLive)),
		),
		Layer.effect(PlanetScaleConnectionService, PlanetScaleConnectionService.make).pipe(
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(
				Layer.mergeAll(
					scrapeTargetsLive,
					scrapeTargetRuntimeLive,
					discoveryCacheLive,
					webhooksLive,
					oauthLive,
				),
			),
		),
		webhooksLive,
		oauthLive,
	).pipe(Layer.provide(testDb.layer), Layer.provide(EnvTestLive), Layer.provide(makeConfig()))
}

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)

/**
 * Stub the management API: databases/branches listings return the given
 * fixtures; everything else (the connect probes) returns 200.
 */
const stubApi = (fixtures: {
	databases: Array<{ id: string; name: string; kind?: string }>
	branchesByDatabase: Record<string, Array<{ id: string; name: string; production?: boolean }>>
	deployRequestsByDatabase?: Record<string, Array<Record<string, unknown>>>
}) => {
	const stub = (async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
		const json = (body: unknown) =>
			new Response(JSON.stringify(body), {
				status: 200,
				headers: { "content-type": "application/json" },
			})
		if (Str.includes("/oauth/token")(url)) {
			return json({
				access_token: "ps-access-token",
				refresh_token: "ps-refresh-token",
				token_type: "Bearer",
				expires_in: 3600,
			})
		}
		if (Str.includes("/v1/user")(url)) {
			return json({ id: "psuser_1" })
		}
		if (/\/v1\/organizations\?/.test(url)) {
			return json({ data: [{ id: "psorg_1", name: "acme" }] })
		}
		const branchesMatch = Str.match(/\/databases\/([^/?]+)\/branches/)(url)
		if (Option.isSome(branchesMatch)) {
			return json({
				data: fixtures.branchesByDatabase[decodeURIComponent(nth(branchesMatch.value, 1))] ?? [],
			})
		}
		// Must precede the /databases catch-all, which would otherwise serve the
		// databases fixture to the deploy-request poller — the poller would then
		// decode it as deploy requests and silently record nothing.
		const deployRequestsMatch = Str.match(/\/databases\/([^/?]+)\/deploy-requests/)(url)
		if (Option.isSome(deployRequestsMatch)) {
			return json({
				data:
					fixtures.deployRequestsByDatabase?.[
						decodeURIComponent(nth(deployRequestsMatch.value, 1))
					] ?? [],
			})
		}
		if (Str.includes("/databases")(url)) {
			return json({ data: fixtures.databases })
		}
		return json([])
	}) as typeof fetch
	globalThis.fetch = stub
	return stub
}

/** Store the OAuth grant (start + exchange) and bind it to the "acme" org. */
const connect = (orgId: string) =>
	Effect.gen(function* () {
		const oauth = yield* PlanetScaleOAuthService
		const connections = yield* PlanetScaleConnectionService
		const { state } = yield* oauth.startConnect(asOrgId(orgId), asUserId("user_1"), {
			callbackUrl: "https://api.example.com/api/integrations/planetscale/callback",
		})
		yield* oauth.completeConnect("auth-code", state, {
			orgId: asOrgId(orgId),
			userId: asUserId("user_1"),
		})
		yield* connections.finalizeOrgSelection(asOrgId(orgId), { organization: "acme" })
	})

interface SourcePollState {
	readonly last_poll_at: Date | null
	readonly last_poll_ok_at: Date | null
	readonly last_poll_error: string | null
	readonly disconnected_at: Date | null
	readonly last_inventory_error: string | null
}

/** The poll state on the org's connection source, beside the connection's own error. */
const sourcePollState = (testDb: TestDb, orgId: string) =>
	Effect.promise(() =>
		queryFirstRow<SourcePollState>(
			testDb,
			`SELECT s.last_poll_at, s.last_poll_ok_at, s.last_poll_error, s.disconnected_at, c.last_inventory_error
			 FROM planetscale_connections c JOIN sources s ON s.id = c.source_id WHERE c.org_id = $1`,
			[orgId],
		),
	).pipe(Effect.map((row) => row!))

describe("PlanetScaleService", () => {
	it.effect("pollAllOrgs refreshes inventory and lists databases", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubApi({
			databases: [
				{ id: "db_1", name: "main-db" },
				{ id: "db_2", name: "analytics", kind: "postgresql" },
			],
			branchesByDatabase: {
				"main-db": [
					{ id: "br_1", name: "main", production: true },
					{ id: "br_2", name: "dev" },
				],
				analytics: [{ id: "br_3", name: "main", production: true }],
			},
		})

		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService

			const summary = yield* service.pollAllOrgs
			assert.strictEqual(summary.orgs, 1)
			assert.strictEqual(summary.refreshed, 1)
			assert.strictEqual(summary.failures, 0)

			const rows = yield* service.listDatabases(asOrgId("org_1"))
			assert.strictEqual(rows.length, 2)
			const main = Option.getOrThrow(Arr.findFirst(rows, (row) => row.name === "main-db"))
			assert.strictEqual(main.kind, "mysql")
			assert.strictEqual(main.branchesJson?.length, 2)
			assert.isTrue(
				Arr.some(main.branchesJson ?? [], (branch) => branch.name === "main" && branch.production),
			)
			const analytics = Option.getOrThrow(Arr.findFirst(rows, (row) => row.name === "analytics"))
			assert.strictEqual(analytics.kind, "postgresql")

			// The connection carries the freshness marker for the status endpoint.
			const connection = yield* Effect.promise(() =>
				queryFirstRow<{ last_inventory_at: string | null }>(
					testDb,
					"SELECT last_inventory_at FROM planetscale_connections WHERE org_id = $1",
					["org_1"],
				),
			)
			assert.isNotNull(connection?.last_inventory_at)

			// A second tick inside the TTL skips (no lease churn, no API refetch).
			const second = yield* service.pollAllOrgs
			assert.strictEqual(second.skipped, 1)
			assert.strictEqual(second.refreshed, 0)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	// A PlanetScale slowdown timed out the inventory listing for 5+ orgs at once and
	// each failed on the first stall. The listing now gets two extra attempts before
	// the tick gives up.
	it.effect("retries a timed-out inventory listing before failing the org", () => {
		const testDb = createTestDb(trackedDbs)
		let databaseListAttempts = 0
		// The connect flow lists databases too; only the poll under test may hang.
		let hangDatabaseListings = false
		const baseStub = stubApi({ databases: [], branchesByDatabase: {} })
		const stub = (async (input: string | URL | Request, init?: RequestInit) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
			// Only the databases listing hangs; the OAuth/token calls must still answer.
			if (hangDatabaseListings && /\/databases\?/.test(url)) {
				databaseListAttempts += 1
				return new Promise<Response>(() => {})
			}
			return baseStub(input, init)
		}) as typeof fetch
		globalThis.fetch = stub

		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService
			hangDatabaseListings = true

			// `it.effect` runs on TestClock, so the 15s request timeout and the jittered
			// backoff between attempts only elapse when the clock is advanced.
			const poll = yield* Effect.forkChild(service.pollAllOrgs)
			// Give the fiber a real macrotask to reach (and re-reach) the pending fetch
			// before each virtual advance — the stubbed request never settles, so only
			// the timeout can move it along.
			for (let tick = 0; tick < 12; tick++) {
				yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)))
				yield* TestClock.adjust("20 seconds")
			}
			const summary = yield* Fiber.join(poll)

			assert.strictEqual(summary.failures, 1)
			// 1 initial attempt + REQUEST_TIMEOUT_RETRIES.
			assert.strictEqual(databaseListAttempts, 3)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	// The timeout budgets each request, not the whole listing: a page that stalls once is
	// re-sent alone, and the pages before it are not fetched again.
	it.effect("retries only the timed-out page of a paginated listing", () => {
		const testDb = createTestDb(trackedDbs)
		const pageCalls = new Map<number, number>()
		let stallPageTwo = false
		const baseStub = stubApi({ databases: [], branchesByDatabase: {} })
		const stub = (async (input: string | URL | Request, init?: RequestInit) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
			if (stallPageTwo && /\/databases\?/.test(url)) {
				const page = Number(new URL(url).searchParams.get("page") ?? "1")
				const calls = (pageCalls.get(page) ?? 0) + 1
				pageCalls.set(page, calls)
				if (page === 2 && calls === 1) return new Promise<Response>(() => {})
				const data =
					page === 1
						? Array.from({ length: 100 }, (_, index) => ({
								id: `db_${index}`,
								name: `db-${index}`,
							}))
						: [{ id: "db_100", name: "db-100" }]
				return new Response(JSON.stringify({ next_page: page === 1 ? 2 : null, data }), {
					status: 200,
					headers: { "content-type": "application/json" },
				})
			}
			return baseStub(input, init)
		}) as typeof fetch
		globalThis.fetch = stub

		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService
			stallPageTwo = true

			const poll = yield* Effect.forkChild(service.pollAllOrgs)
			for (let tick = 0; tick < 6; tick++) {
				yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)))
				yield* TestClock.adjust("20 seconds")
			}
			const summary = yield* Fiber.join(poll)

			assert.strictEqual(summary.refreshed, 1)
			assert.strictEqual(pageCalls.get(1), 1)
			assert.strictEqual(pageCalls.get(2), 2)
			const rows = yield* service.listDatabases(asOrgId("org_1"))
			assert.strictEqual(rows.length, 101)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("queryInsights proxies top queries, defaulting to the production branch", () => {
		const testDb = createTestDb(trackedDbs)
		const insightCalls: string[] = []
		const baseStub = stubApi({
			databases: [{ id: "db_1", name: "main-db" }],
			branchesByDatabase: {
				"main-db": [
					{ id: "br_1", name: "dev" },
					{ id: "br_2", name: "main", production: true },
				],
			},
		})
		const stub = (async (input: string | URL | Request) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
			if (Str.includes("/insights")(url)) {
				insightCalls.push(url)
				return new Response(
					JSON.stringify({
						data: [
							{
								fingerprint: "abc123",
								normalized_sql: "select * from users where id = ?",
								statement_type: "SELECT",
								query_count: 420,
								error_count: 2,
								sum_total_duration_millis: 12000,
								time_per_query: 28.5,
								p50_latency: 12,
								p99_latency: 140,
								rows_read_per_query: 3.2,
								rows_returned_per_query: 1,
								last_run_at: "2026-07-10T12:00:00Z",
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				)
			}
			return baseStub(input)
		}) as typeof fetch
		globalThis.fetch = stub

		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService
			yield* service.pollAllOrgs

			const result = yield* service.queryInsights(asOrgId("org_1"), {
				database: "main-db",
				startTime: Date.UTC(2026, 6, 10, 0, 0, 0),
				endTime: Date.UTC(2026, 6, 10, 12, 0, 0),
			})

			// Branch defaulted to the inventory's production branch.
			assert.strictEqual(result.branch, "main")
			assert.isTrue(Str.includes("/databases/main-db/branches/main/insights")(insightCalls[0] ?? ""))
			const insightUrl = new URL(nth(insightCalls, 0))
			assert.strictEqual(insightUrl.searchParams.get("sort"), "totalTime")
			assert.strictEqual(insightUrl.searchParams.get("dir"), "desc")
			assert.isNull(result.unavailableReason)
			assert.strictEqual(result.rows.length, 1)
			const row = nth(result.rows, 0)
			assert.strictEqual(row.fingerprint, "abc123")
			assert.strictEqual(row.queryCount, 420)
			assert.strictEqual(row.p99LatencyMillis, 140)
			assert.strictEqual(row.lastRunAt, Date.UTC(2026, 6, 10, 12, 0, 0))
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("queryInsights soft-fails when the token lacks read_database", () => {
		const testDb = createTestDb(trackedDbs)
		const baseStub = stubApi({ databases: [], branchesByDatabase: {} })
		const stub = (async (input: string | URL | Request) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
			if (Str.includes("/insights")(url)) {
				return new Response("{}", { status: 403, headers: { "content-type": "application/json" } })
			}
			return baseStub(input)
		}) as typeof fetch
		globalThis.fetch = stub

		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService

			const result = yield* service.queryInsights(asOrgId("org_1"), {
				database: "main-db",
				branch: "main",
				startTime: 0,
				endTime: 60_000,
			})

			assert.strictEqual(result.rows.length, 0)
			assert.include(result.unavailableReason ?? "", "read_database")
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("queryInsights soft-fails with a not-found message on 404", () => {
		const testDb = createTestDb(trackedDbs)
		const baseStub = stubApi({ databases: [], branchesByDatabase: {} })
		const stub = (async (input: string | URL | Request) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
			if (Str.includes("/insights")(url)) {
				return new Response("{}", { status: 404, headers: { "content-type": "application/json" } })
			}
			return baseStub(input)
		}) as typeof fetch
		globalThis.fetch = stub

		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService

			const result = yield* service.queryInsights(asOrgId("org_1"), {
				database: "main-db",
				branch: "main",
				startTime: 0,
				endTime: 60_000,
			})

			assert.strictEqual(result.rows.length, 0)
			assert.include(result.unavailableReason ?? "", "no insights")
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("queryInsights soft-fails with the upstream status on a 5xx", () => {
		const testDb = createTestDb(trackedDbs)
		const baseStub = stubApi({ databases: [], branchesByDatabase: {} })
		const stub = (async (input: string | URL | Request) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
			if (Str.includes("/insights")(url)) {
				return new Response("{}", { status: 500, headers: { "content-type": "application/json" } })
			}
			return baseStub(input)
		}) as typeof fetch
		globalThis.fetch = stub

		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService

			const result = yield* service.queryInsights(asOrgId("org_1"), {
				database: "main-db",
				branch: "main",
				startTime: 0,
				endTime: 60_000,
			})

			assert.strictEqual(result.rows.length, 0)
			assert.include(result.unavailableReason ?? "", "HTTP 500")
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("queryInsights defaults to the first inventoried branch when none is production", () => {
		const testDb = createTestDb(trackedDbs)
		const insightCalls: string[] = []
		const baseStub = stubApi({
			databases: [{ id: "db_1", name: "main-db" }],
			branchesByDatabase: { "main-db": [{ id: "br_1", name: "dev" }] },
		})
		const stub = (async (input: string | URL | Request) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
			if (Str.includes("/insights")(url)) {
				insightCalls.push(url)
				return new Response(JSON.stringify({ data: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				})
			}
			return baseStub(input)
		}) as typeof fetch
		globalThis.fetch = stub

		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService
			yield* service.pollAllOrgs

			// No branch requested and the inventory has no production branch → the
			// first inventoried branch ("dev") is used, not the "main" hard fallback.
			const result = yield* service.queryInsights(asOrgId("org_1"), {
				database: "main-db",
				startTime: 0,
				endTime: 60_000,
			})

			assert.strictEqual(result.branch, "dev")
			assert.isTrue(Str.includes("/branches/dev/insights")(insightCalls[0] ?? ""))
			assert.isNull(result.unavailableReason)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("a missing grant fails the org's tick without killing the fleet", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubApi({
			databases: [{ id: "db_1", name: "main-db" }],
			branchesByDatabase: { "main-db": [{ id: "br_1", name: "main", production: true }] },
		})

		return Effect.gen(function* () {
			yield* connect("org_1")
			const oauth = yield* PlanetScaleOAuthService
			const service = yield* PlanetScaleService

			// The grant vanishes (revoked / cleaned up) while the binding row stays.
			yield* oauth.disconnect(asOrgId("org_1"))

			const summary = yield* service.pollAllOrgs
			assert.strictEqual(summary.orgs, 1)
			assert.strictEqual(summary.failures, 1)
			assert.strictEqual(summary.refreshed, 0)

			// The failure lands on the connection row for the status endpoint.
			const connection = yield* Effect.promise(() =>
				queryFirstRow<{ last_inventory_error: string | null }>(
					testDb,
					"SELECT last_inventory_error FROM planetscale_connections WHERE org_id = $1",
					["org_1"],
				),
			)
			assert.isNotNull(connection?.last_inventory_error)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("reports each inventory tick on the connection's source", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubApi({
			databases: [{ id: "db_1", name: "main-db" }],
			branchesByDatabase: { "main-db": [{ id: "br_1", name: "main", production: true }] },
		})

		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService
			yield* service.pollAllOrgs
			const ok = yield* sourcePollState(testDb, "org_1")
			assert.isNotNull(ok.last_poll_ok_at)
			assert.isNull(ok.last_poll_error)

			// A tick inside the inventory's hour reports its last result, so a stale disconnect clears.
			yield* Effect.promise(() =>
				executeSql(testDb, "UPDATE sources SET disconnected_at = now(), last_poll_error = 'Revoked'"),
			)
			yield* TestClock.adjust("2 minutes")
			yield* service.pollAllOrgs
			const fresh = yield* sourcePollState(testDb, "org_1")
			assert.deepStrictEqual([fresh.disconnected_at, fresh.last_poll_error], [null, null])

			// The next refresh fails: the source records the connection's own error.
			yield* (yield* PlanetScaleOAuthService).disconnect(asOrgId("org_1"))
			yield* TestClock.adjust("2 hours")
			assert.strictEqual((yield* service.pollAllOrgs).failures, 1)
			const failed = yield* sourcePollState(testDb, "org_1")
			assert.isNotNull(failed.last_poll_error)
			assert.strictEqual(failed.last_poll_error, failed.last_inventory_error)
			assert.strictEqual(failed.last_poll_ok_at?.getTime(), fresh.last_poll_ok_at?.getTime())
			assert.isNull(failed.disconnected_at)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("reclaims an inventory lease written too far ahead to be a live tick's", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubApi({
			databases: [{ id: "db_1", name: "main-db" }],
			branchesByDatabase: { "main-db": [{ id: "br_1", name: "main", production: true }] },
		})
		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService
			yield* service.pollAllOrgs
			// A clock jump or a crashed writer left a lease a day ahead, and the inventory is stale.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`UPDATE planetscale_poll_state SET last_success_at = to_timestamp(0) - interval '2 hours',
					   lease_until = to_timestamp(0) + interval '1 day' WHERE dataset = 'inventory'`,
				),
			)
			assert.strictEqual((yield* service.pollAllOrgs).refreshed, 1)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("soft-deletes databases that disappeared upstream", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubApi({
			databases: [{ id: "db_1", name: "main-db" }],
			branchesByDatabase: { "main-db": [{ id: "br_1", name: "main", production: true }] },
		})

		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService
			yield* service.pollAllOrgs

			// A previously-seen database that no longer exists upstream.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO planetscale_databases (id, org_id, database_id, name, kind, created_at, updated_at)
					 VALUES ('row_gone', 'org_1', 'db_gone', 'legacy-db', 'mysql', now(), now())`,
				),
			)
			// Expire the TTL + lease so the next tick refreshes. The test clock sits
			// at epoch 0, so "2 hours ago" is relative to that.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`UPDATE planetscale_poll_state SET last_success_at = to_timestamp(0) - interval '2 hours', lease_until = NULL`,
				),
			)

			const summary = yield* service.pollAllOrgs
			assert.strictEqual(summary.refreshed, 1)

			const gone = yield* Effect.promise(() =>
				queryFirstRow<{ deleted_at: string | null }>(
					testDb,
					"SELECT deleted_at FROM planetscale_databases WHERE database_id = $1",
					["db_gone"],
				),
			)
			assert.isNotNull(gone?.deleted_at)

			// listDatabases hides soft-deleted rows.
			const rows = yield* service.listDatabases(asOrgId("org_1"))
			assert.deepStrictEqual(
				Arr.map(rows, (row) => row.name),
				["main-db"],
			)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})
})

describe("PlanetScaleService.listEvents", () => {
	const T0 = Date.parse("2026-08-04T12:00:00.000Z")

	/** Insert directly — listEvents is the unit under test, not the writer. */
	const seed = (
		testDb: TestDb,
		row: {
			id: string
			orgId?: string
			database?: string
			branch?: string
			category?: string
			eventType?: string
			offsetMs: number
		},
	) =>
		Effect.promise(() =>
			executeSql(
				testDb,
				`INSERT INTO planetscale_events
				 (id, org_id, database_id, database_name, branch_name, category, event_type, state,
				  external_id, title, source, occurred_at, created_at)
				 VALUES ($1, $2, '', $3, $4, $5, $6, 'x', $1, $1, 'webhook', $7, $7)`,
				[
					row.id,
					row.orgId ?? "org_1",
					row.database ?? "main-db",
					row.branch ?? "",
					row.category ?? "deploy_request",
					row.eventType ?? "deploy_request.schema_applied",
					DateTime.formatIso(DateTime.makeUnsafe(T0 + row.offsetMs)),
				],
			),
		)

	const window = { startTime: T0 - 60 * 60_000, endTime: T0 + 60 * 60_000 }

	it.effect("returns newest first and never leaks another org's rows", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* seed(testDb, { id: "a", offsetMs: 0 })
			yield* seed(testDb, { id: "b", offsetMs: 1000 })
			yield* seed(testDb, { id: "c", offsetMs: -1000 })
			yield* seed(testDb, { id: "other", orgId: "org_2", offsetMs: 500 })

			const service = yield* PlanetScaleService
			const page = yield* service.listEvents(asOrgId("org_1"), { ...window, limit: 100 })
			assert.deepStrictEqual(
				Arr.map(page.events, (event) => event.id),
				["b", "a", "c"],
			)
			assert.isNull(page.nextCursor)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("excludes events outside the window", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* seed(testDb, { id: "inside", offsetMs: 0 })
			yield* seed(testDb, { id: "before", offsetMs: -2 * 60 * 60_000 })
			yield* seed(testDb, { id: "after", offsetMs: 2 * 60 * 60_000 })

			const service = yield* PlanetScaleService
			const page = yield* service.listEvents(asOrgId("org_1"), { ...window, limit: 100 })
			assert.deepStrictEqual(
				Arr.map(page.events, (event) => event.id),
				["inside"],
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("narrows by database and by category", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* seed(testDb, { id: "main-deploy", offsetMs: 0 })
			yield* seed(testDb, { id: "other-db", database: "analytics", offsetMs: 1000 })
			yield* seed(testDb, {
				id: "main-branch",
				branch: "dev",
				category: "branch",
				eventType: "branch.ready",
				offsetMs: 2000,
			})

			const service = yield* PlanetScaleService
			const byDatabase = yield* service.listEvents(asOrgId("org_1"), {
				...window,
				database: "main-db",
				limit: 100,
			})
			assert.deepStrictEqual(Arr.map(byDatabase.events, (e) => e.id).sort(), [
				"main-branch",
				"main-deploy",
			])

			const byCategory = yield* service.listEvents(asOrgId("org_1"), {
				...window,
				database: "main-db",
				categories: ["branch"],
				limit: 100,
			})
			assert.deepStrictEqual(
				Arr.map(byCategory.events, (event) => event.id),
				["main-branch"],
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("keeps deploy requests visible under a branch filter", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			// A deploy request spans two branches and carries none, so a branch
			// filter must narrow branch-scoped rows WITHOUT hiding the deploy that
			// most likely explains what that branch did.
			yield* seed(testDb, { id: "deploy", branch: "", offsetMs: 0 })
			yield* seed(testDb, {
				id: "main-ready",
				branch: "main",
				category: "branch",
				eventType: "branch.ready",
				offsetMs: 1000,
			})
			yield* seed(testDb, {
				id: "dev-ready",
				branch: "dev",
				category: "branch",
				eventType: "branch.ready",
				offsetMs: 2000,
			})

			const service = yield* PlanetScaleService
			const page = yield* service.listEvents(asOrgId("org_1"), {
				...window,
				branch: "main",
				limit: 100,
			})
			assert.deepStrictEqual(Arr.map(page.events, (e) => e.id).sort(), ["deploy", "main-ready"])
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("pages by keyset with no overlap and no gap", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			for (let i = 0; i < 5; i++) {
				yield* seed(testDb, { id: `e${i}`, offsetMs: i * 1000 })
			}

			const service = yield* PlanetScaleService
			const first = yield* service.listEvents(asOrgId("org_1"), { ...window, limit: 2 })
			assert.deepStrictEqual(
				Arr.map(first.events, (event) => event.id),
				["e4", "e3"],
			)
			assert.isNotNull(first.nextCursor)

			const second = yield* service.listEvents(asOrgId("org_1"), {
				...window,
				limit: 2,
				cursor: first.nextCursor ?? undefined,
			})
			assert.deepStrictEqual(
				Arr.map(second.events, (event) => event.id),
				["e2", "e1"],
			)

			const third = yield* service.listEvents(asOrgId("org_1"), {
				...window,
				limit: 2,
				cursor: second.nextCursor ?? undefined,
			})
			assert.deepStrictEqual(
				Arr.map(third.events, (event) => event.id),
				["e0"],
			)
			// Last page: the limit+1 probe found nothing beyond it.
			assert.isNull(third.nextCursor)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("breaks a same-timestamp tie by id so paging can't loop or skip", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			// occurredAt is truncated to the second, so ties are routine, not exotic.
			yield* seed(testDb, { id: "aaa", offsetMs: 0 })
			yield* seed(testDb, { id: "bbb", offsetMs: 0 })
			yield* seed(testDb, { id: "ccc", offsetMs: 0 })

			const service = yield* PlanetScaleService
			const first = yield* service.listEvents(asOrgId("org_1"), { ...window, limit: 2 })
			assert.deepStrictEqual(
				Arr.map(first.events, (event) => event.id),
				["ccc", "bbb"],
			)
			const second = yield* service.listEvents(asOrgId("org_1"), {
				...window,
				limit: 2,
				cursor: first.nextCursor ?? undefined,
			})
			assert.deepStrictEqual(
				Arr.map(second.events, (event) => event.id),
				["aaa"],
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("treats a malformed cursor as page one rather than an error", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* seed(testDb, { id: "a", offsetMs: 0 })
			const service = yield* PlanetScaleService
			// A stale or hand-edited link should show the first page, not a 500.
			const page = yield* service.listEvents(asOrgId("org_1"), {
				...window,
				limit: 10,
				cursor: "garbage",
			})
			assert.deepStrictEqual(
				Arr.map(page.events, (event) => event.id),
				["a"],
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})

describe("PlanetScaleService deploy-request backfill", () => {
	const deployRequest = (over: Record<string, unknown> = {}) => ({
		number: 42,
		state: "closed",
		branch: "feature",
		into_branch: "main",
		html_url: "https://app.planetscale.com/acme/main-db/deploy-requests/42",
		actor: { display_name: "ada" },
		created_at: "2026-08-04T10:00:00Z",
		updated_at: "2026-08-04T10:20:00Z",
		closed_at: "2026-08-04T10:20:00Z",
		deployment: {
			state: "complete",
			started_at: "2026-08-04T10:10:00Z",
			finished_at: "2026-08-04T10:15:00Z",
		},
		...over,
	})

	const countEvents = (testDb: TestDb) =>
		Effect.promise(() =>
			queryFirstRow<{ n: number }>(testDb, "SELECT count(*)::int AS n FROM planetscale_events"),
		)

	it.effect("fans a deploy request into its transitions, then re-polls idempotently", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubApi({
			databases: [{ id: "db_1", name: "main-db" }],
			branchesByDatabase: { "main-db": [{ id: "br_1", name: "main", production: true }] },
			deployRequestsByDatabase: { "main-db": [deployRequest()] },
		})

		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService

			// The backfill runs BEFORE the inventory claim, so the first tick has no
			// databases to walk — the timeline fills on the following tick.
			const first = yield* service.pollAllOrgs
			assert.strictEqual(first.deployEvents, 0)
			assert.strictEqual(first.refreshed, 1)

			const second = yield* service.pollAllOrgs
			assert.strictEqual(second.deployEvents, 4)

			const states = yield* Effect.promise(() =>
				queryFirstRow<{ states: string }>(
					testDb,
					`SELECT string_agg(state, ',' ORDER BY occurred_at) AS states
					 FROM planetscale_events WHERE org_id = 'org_1'`,
				),
			)
			assert.strictEqual(states?.states, "opened,in_progress,schema_applied,closed")

			const detail = yield* Effect.promise(() =>
				queryFirstRow<{
					external_id: string
					source: string
					actor_login: string | null
					url: string | null
					branch_name: string
					database_id: string
				}>(
					testDb,
					`SELECT external_id, source, actor_login, url, branch_name, database_id
					 FROM planetscale_events WHERE state = 'schema_applied'`,
				),
			)
			assert.strictEqual(detail?.external_id, "42")
			assert.strictEqual(detail?.source, "backfill")
			assert.strictEqual(detail?.actor_login, "ada")
			assert.isNotNull(detail?.url)
			// A deploy request spans two branches, so it is pinned to neither.
			assert.strictEqual(detail?.branch_name, "")
			// Inventory ran on the first tick, so identity resolves by now.
			assert.strictEqual(detail?.database_id, "db_1")

			// Same upstream on a third tick: the watermark and the dedupe index
			// between them must add nothing.
			const third = yield* service.pollAllOrgs
			assert.strictEqual(third.deployEvents, 0)
			assert.strictEqual((yield* countEvents(testDb))?.n, 4)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("converges with a webhook delivery of the same transition", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubApi({
			databases: [{ id: "db_1", name: "main-db" }],
			branchesByDatabase: { "main-db": [{ id: "br_1", name: "main", production: true }] },
			deployRequestsByDatabase: {
				"main-db": [
					deployRequest({
						created_at: null,
						closed_at: null,
						deployment: { state: "complete", finished_at: "2026-08-04T10:15:00Z" },
					}),
				],
			},
		})

		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService
			yield* service.pollAllOrgs

			// A webhook already recorded this exact transition, at the second
			// precision PlanetScale delivers.
			yield* insertPlanetScaleEvent({
				orgId: asOrgId("org_1"),
				databaseName: "main-db",
				branchName: "",
				category: "deploy_request",
				eventType: "deploy_request.schema_applied",
				state: "schema_applied",
				externalId: "42",
				title: "Deploy request #42 applied its schema",
				source: "webhook",
				occurredAtMs: Date.parse("2026-08-04T10:15:00Z"),
				createdAtMs: Date.parse("2026-08-04T10:15:00Z"),
			})

			yield* service.pollAllOrgs
			// One marker, not two: the dedupe index is what makes the live and the
			// backfilled source converge instead of double-drawing every deploy.
			assert.strictEqual((yield* countEvents(testDb))?.n, 1)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			// testDb.layer is merged in as well as provided to the services:
			// insertPlanetScaleEvent is called directly here, so the test body needs
			// Database in its own context, not just inside the service graph.
			Effect.provide([makeLayer(testDb), testDb.layer, Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("records nothing for a deploy request the payload never timestamps", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubApi({
			databases: [{ id: "db_1", name: "main-db" }],
			branchesByDatabase: { "main-db": [{ id: "br_1", name: "main", production: true }] },
			// An open deploy request with no deployment yet. A marker here would sit
			// at a guessed moment, inviting the wrong deploy to be blamed for a cliff.
			deployRequestsByDatabase: {
				"main-db": [{ number: 7, state: "open", updated_at: "2026-08-04T10:00:00Z" }],
			},
		})

		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService
			yield* service.pollAllOrgs
			yield* service.pollAllOrgs
			assert.strictEqual((yield* countEvents(testDb))?.n, 0)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("keeps the inventory refresh alive when the payload shape is wrong", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubApi({
			databases: [{ id: "db_1", name: "main-db" }],
			branchesByDatabase: { "main-db": [{ id: "br_1", name: "main", production: true }] },
			// The REST shape came from public docs, not a captured response. A wrong
			// guess must cost markers, never the inventory the service map depends on.
			deployRequestsByDatabase: { "main-db": [{ unexpected: "shape" }] },
		})

		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService
			const first = yield* service.pollAllOrgs
			assert.strictEqual(first.refreshed, 1)
			assert.strictEqual(first.failures, 0)

			const second = yield* service.pollAllOrgs
			assert.strictEqual(second.failures, 0)
			assert.strictEqual((yield* countEvents(testDb))?.n, 0)
			// The inventory still landed despite the unusable deploy payload.
			const rows = yield* service.listDatabases(asOrgId("org_1"))
			assert.strictEqual(rows.length, 1)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	interface DeployPollState {
		readonly lease_until: Date | null
		readonly last_success_at: Date | null
		readonly last_error: string | null
		readonly watermark_at: Date | null
	}
	const deployPollState = (testDb: TestDb) =>
		Effect.promise(() =>
			queryFirstRow<DeployPollState>(
				testDb,
				`SELECT lease_until, last_success_at, last_error, watermark_at FROM planetscale_poll_state
				 WHERE org_id = 'org_1' AND dataset = 'deploy_requests' AND database_id = 'db_1'`,
			),
		).pipe(Effect.map((row) => row!))

	/** `stubApi`, with the deploy-request listing answered by `deployRequests` instead. */
	const withDeployRequests = (base: typeof fetch, deployRequests: () => Promise<Response>) =>
		(async (input: string | URL | Request, init?: RequestInit) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
			return Str.includes("/deploy-requests")(url) ? deployRequests() : base(input, init)
		}) as typeof fetch

	it.effect("events turned back on backfill no deploy request from the time they were off", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubApi({
			databases: [{ id: "db_1", name: "main-db" }],
			branchesByDatabase: { "main-db": [{ id: "br_1", name: "main", production: true }] },
			// Opened, deployed and closed between 10:00 and 10:20, while events were off.
			deployRequestsByDatabase: { "main-db": [deployRequest()] },
		})
		const setEvents = (eventsEnabled: boolean) =>
			Effect.flatMap(PlanetScaleConnectionService, (connections) =>
				connections.setFeatures(asOrgId("org_1"), new PlanetScaleFeaturesRequest({ eventsEnabled })),
			)

		return Effect.gen(function* () {
			yield* TestClock.setTime(Date.parse("2026-08-04T09:00:00Z"))
			yield* connect("org_1")
			yield* setEvents(false)
			const service = yield* PlanetScaleService
			yield* service.pollAllOrgs
			yield* TestClock.setTime(Date.parse("2026-08-04T12:00:00Z"))
			yield* service.pollAllOrgs

			yield* setEvents(true)
			const resumed = yield* service.pollAllOrgs

			assert.strictEqual(resumed.deployEvents, 0)
			assert.strictEqual((yield* countEvents(testDb))?.n, 0)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("hands a failed backfill's lease back and records why on its row", () => {
		const testDb = createTestDb(trackedDbs)
		let failing = false
		const stub = withDeployRequests(
			stubApi({
				databases: [{ id: "db_1", name: "main-db" }],
				branchesByDatabase: { "main-db": [{ id: "br_1", name: "main", production: true }] },
			}),
			async () =>
				new Response(JSON.stringify(failing ? { code: "internal" } : { data: [] }), {
					status: failing ? 500 : 200,
					headers: { "content-type": "application/json" },
				}),
		)
		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService
			yield* service.pollAllOrgs
			failing = true
			yield* service.pollAllOrgs
			const state = yield* deployPollState(testDb)
			assert.isNull(state.lease_until)
			assert.isNull(state.last_success_at)
			assert.isNotNull(state.last_error)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("drops the result of a backfill that lost its lease to a later tick", () => {
		const testDb = createTestDb(trackedDbs)
		let stealLease = false
		const stub = withDeployRequests(
			stubApi({
				databases: [{ id: "db_1", name: "main-db" }],
				branchesByDatabase: { "main-db": [{ id: "br_1", name: "main", production: true }] },
			}),
			async () => {
				// A successor claims the row while this tick is still reading PlanetScale.
				if (stealLease) {
					await executeSql(
						testDb,
						`UPDATE planetscale_poll_state SET lease_until = lease_until + interval '1 minute'
						 WHERE dataset = 'deploy_requests'`,
					)
				}
				return new Response(JSON.stringify({ data: [deployRequest()] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				})
			},
		)
		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService
			yield* service.pollAllOrgs
			stealLease = true
			yield* service.pollAllOrgs
			const state = yield* deployPollState(testDb)
			// Neither the success nor the watermark lands on the successor's row.
			assert.isNull(state.last_success_at)
			assert.isNull(state.watermark_at)
			assert.isNotNull(state.lease_until)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})
})

describe("deployRequestTimelineRows", () => {
	it("emits one row per transition the payload actually timestamps", () => {
		const rows = deployRequestTimelineRows({
			number: 42,
			state: "closed",
			created_at: "2026-08-01T10:00:00Z",
			closed_at: "2026-08-01T10:20:00Z",
			deployment: {
				state: "complete",
				started_at: "2026-08-01T10:10:00Z",
				finished_at: "2026-08-01T10:15:00Z",
			},
		})
		assert.deepStrictEqual(
			Arr.map(rows, (row) => row.state),
			["opened", "in_progress", "schema_applied", "closed"],
		)
		// The event types must match the webhook vocabulary exactly, or the two
		// sources stop colliding on the dedupe index and every marker doubles.
		assert.deepStrictEqual(
			Arr.map(rows, (row) => row.eventType),
			[
				"deploy_request.opened",
				"deploy_request.in_progress",
				"deploy_request.schema_applied",
				"deploy_request.closed",
			],
		)
		assert.strictEqual(rows[0]?.occurredAtMs, Date.parse("2026-08-01T10:00:00Z"))
	})

	it("emits nothing for transitions the payload doesn't timestamp", () => {
		// A marker at a guessed moment invites blaming the wrong deploy for a
		// latency cliff — silence is the safer failure.
		const rows = deployRequestTimelineRows({ number: 7, state: "open" })
		assert.deepStrictEqual(rows, [])
	})

	it("distinguishes a failed deployment from an applied one", () => {
		const rows = deployRequestTimelineRows({
			number: 8,
			deployment: { state: "error", finished_at: "2026-08-01T10:15:00Z" },
		})
		assert.deepStrictEqual(
			Arr.map(rows, (row) => row.state),
			["errored"],
		)
	})

	it("distinguishes a revert from an ordinary close", () => {
		const reverted = deployRequestTimelineRows({
			number: 9,
			state: "reverted",
			closed_at: "2026-08-01T11:00:00Z",
		})
		assert.deepStrictEqual(
			Arr.map(reverted, (row) => row.state),
			["reverted"],
		)
	})

	it("ignores unparseable timestamps rather than emitting an epoch-0 marker", () => {
		const rows = deployRequestTimelineRows({ number: 10, created_at: "not-a-date" })
		assert.deepStrictEqual(rows, [])
	})
})

describe("PlanetScaleService pagination truncation", () => {
	/**
	 * Serve `total` synthetic items 100 per page so `collectPages` sees ten
	 * FULL pages and stops at its ceiling with no short page: a truncated
	 * listing. Everything else behaves like `stubApi`.
	 */
	const stubTruncated = (options: {
		totalDatabases?: number
		deployRequestsTotalFor?: string
		deployRequestUpdatedAt?: string
	}) => {
		const base = stubApi({ databases: [], branchesByDatabase: {} })
		const pageOf = (url: string) => {
			return Option.match(Str.match(/[?&]page=(\d+)/)(url), {
				onNone: () => 1,
				onSome: (match) => Number(match[1]),
			})
		}
		const stub = (async (input: string | URL | Request, init?: RequestInit) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
			const json = (body: unknown) =>
				new Response(JSON.stringify(body), {
					status: 200,
					headers: { "content-type": "application/json" },
				})
			if (
				Predicate.isNotUndefined(options.deployRequestsTotalFor) &&
				Str.includes("/deploy-requests")(url)
			) {
				const page = pageOf(url)
				const start = (page - 1) * 100
				// Endless full pages: PlanetScale always reports another page.
				return json({
					next_page: page + 1,
					data: Array.from({ length: 100 }, (_, index) => ({
						id: `dr_${start + index}`,
						number: start + index,
						state: "closed",
						deployment_state: "complete",
						created_at: options.deployRequestUpdatedAt,
						updated_at: options.deployRequestUpdatedAt,
						closed_at: options.deployRequestUpdatedAt,
					})),
				})
			}
			if (
				Predicate.isNotUndefined(options.totalDatabases) &&
				/\/databases(\?|$)/.test(Str.split("#")(url)[0] ?? url)
			) {
				const page = pageOf(url)
				const start = (page - 1) * 100
				const count = Num.ReducerMin.combine(
					100,
					Num.ReducerMax.combine(0, options.totalDatabases - start),
				)
				return json({
					next_page: start + count < options.totalDatabases ? page + 1 : null,
					data: Array.from({ length: count }, (_, index) => ({
						id: `db_${start + index}`,
						name: `db-${start + index}`,
					})),
				})
			}
			return base(input, init)
		}) as typeof fetch
		globalThis.fetch = stub
		return stub
	}

	it.effect(
		"does not soft-delete stored databases when the inventory listing is truncated",
		() => {
			const testDb = createTestDb(trackedDbs)
			// Ten full pages and PlanetScale still reports a next one: the upstream org
			// has MORE than 1,000 databases, and the stored one may simply live beyond
			// the pagination ceiling.
			const stub = stubTruncated({ totalDatabases: 1100 })
			return Effect.gen(function* () {
				yield* connect("org_1")
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO planetscale_databases (id, org_id, database_id, name, kind, created_at, updated_at)
						 VALUES ('row_beyond', 'org_1', 'db_beyond_cap', 'beyond-cap', 'mysql', now(), now())`,
					),
				)
				const service = yield* PlanetScaleService
				const summary = yield* service.pollAllOrgs
				assert.strictEqual(summary.refreshed, 1)

				const kept = yield* Effect.promise(() =>
					queryFirstRow<{ deleted_at: string | null }>(
						testDb,
						"SELECT deleted_at FROM planetscale_databases WHERE database_id = 'db_beyond_cap'",
					),
				)
				assert.isNull(kept?.deleted_at)
			}).pipe(
				Effect.provideService(FetchHttpClient.Fetch, stub),
				Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
			)
		},
		60_000,
	)

	it.effect("does not advance the deploy-request watermark past a truncated listing", () => {
		const testDb = createTestDb(trackedDbs)
		// All requests sit past the 30-day floor so no timeline rows are written;
		// the only observable effect is the watermark decision.
		const stub = stubTruncated({
			deployRequestsTotalFor: "main-db",
			deployRequestUpdatedAt: "2026-01-01T00:00:00.000Z",
		})
		return Effect.gen(function* () {
			yield* connect("org_1")
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO planetscale_databases (id, org_id, database_id, name, kind, created_at, updated_at)
					 VALUES ('row_main', 'org_1', 'db_main', 'main-db', 'mysql', now(), now())`,
				),
			)
			const service = yield* PlanetScaleService
			// Move the TestClock well past the fixture timestamps so they parse as
			// real past instants that sit beyond the 30-day backfill floor (no
			// timeline rows, but a positive newest-update candidate).
			yield* TestClock.adjust("500000 hours")
			const summary = yield* service.pollAllOrgs
			// The poll itself succeeded — a decode failure would also leave the
			// watermark null and make this test vacuous.
			assert.strictEqual(summary.failures, 0)

			// Ten full pages of deploy requests were read and the ceiling hit:
			// requests beyond it were never observed, so the watermark must not
			// claim them as done.
			const state = yield* Effect.promise(() =>
				queryFirstRow<{ watermark_at: string | null }>(
					testDb,
					`SELECT watermark_at FROM planetscale_poll_state
					 WHERE org_id = 'org_1' AND dataset = 'deploy_requests' AND database_id = 'db_main'`,
				),
			)
			assert.isNull(state?.watermark_at)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})
})

/** Encrypted access-token columns of an `oauth_connections` row, as SQL parameters. */
interface StoredTokenColumns {
	columns: Array<unknown>
}

// A grant PlanetScale stops accepting before its stored expiry used to 401 on every tick
// forever: nothing refreshed it or stamped it revoked.
describe("PlanetScaleService rejected tokens", () => {
	const stubRejecting = (options: {
		readonly refreshedTokenWorks: boolean
		/** Runs before the refreshed token's rejection is answered. */
		readonly beforeRefreshedRejection?: () => Promise<void>
	}) => {
		const base = stubApi({
			databases: [{ id: "db_1", name: "main-db" }],
			branchesByDatabase: { "main-db": [{ id: "br_1", name: "main", production: true }] },
		})
		const calls = { refreshes: 0, rejected: 0, api: 0 }
		const stub = (async (input: string | URL | Request, init?: RequestInit) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
			const json = (body: unknown, status = 200) =>
				new Response(JSON.stringify(body), {
					status,
					headers: { "content-type": "application/json" },
				})
			if (Str.includes("/oauth/token")(url)) {
				const body = new URLSearchParams(
					await new Request(url, { method: "POST", body: init?.body ?? null }).text(),
				)
				if (body.get("grant_type") === "refresh_token") {
					calls.refreshes += 1
					return json({
						access_token: "ps-access-token-refreshed",
						refresh_token: "ps-refresh-token-rotated",
						token_type: "Bearer",
						expires_in: 3600,
					})
				}
				return base(input, init)
			}
			const authorization =
				input instanceof Request
					? input.headers.get("authorization")
					: new Headers(init?.headers).get("authorization")
			const accepted =
				authorization === "Bearer ps-access-token-refreshed" && options.refreshedTokenWorks
			// The connect flow's own calls use the original token and must succeed.
			if (Str.includes("/databases")(url) && !accepted && rejectOriginal.value) {
				calls.rejected += 1
				if (authorization === "Bearer ps-access-token-refreshed") {
					await options.beforeRefreshedRejection?.()
				}
				return json({ code: "unauthorized", message: "invalid_token" }, 401)
			}
			if (Str.includes("/v1/organizations/")(url)) calls.api += 1
			return base(input, init)
		}) as typeof fetch
		const rejectOriginal = { value: false }
		globalThis.fetch = stub
		return { stub, calls, rejectOriginal }
	}

	it.effect("refreshes once and recovers when the refreshed token is accepted", () => {
		const testDb = createTestDb(trackedDbs)
		const { stub, calls, rejectOriginal } = stubRejecting({ refreshedTokenWorks: true })
		return Effect.gen(function* () {
			yield* connect("org_1")
			rejectOriginal.value = true
			const service = yield* PlanetScaleService

			const summary = yield* service.pollAllOrgs
			assert.strictEqual(summary.refreshed, 1)
			assert.strictEqual(summary.failures, 0)
			assert.strictEqual(calls.refreshes, 1)

			const grant = yield* (yield* PlanetScaleOAuthService).grantStatus(asOrgId("org_1"))
			assert.isNull(grant.revokedAt)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("stamps the grant revoked when the refreshed token is rejected too, then stops polling", () => {
		const testDb = createTestDb(trackedDbs)
		const { stub, calls, rejectOriginal } = stubRejecting({ refreshedTokenWorks: false })
		return Effect.gen(function* () {
			yield* connect("org_1")
			rejectOriginal.value = true
			const service = yield* PlanetScaleService
			const oauth = yield* PlanetScaleOAuthService

			const first = yield* service.pollAllOrgs
			assert.strictEqual(first.failures, 1)
			assert.strictEqual(calls.refreshes, 1)
			const grant = yield* oauth.grantStatus(asOrgId("org_1"))
			assert.isNotNull(grant.revokedAt)
			// The source says it needs a reconnect, not that a read failed.
			assert.isNotNull((yield* sourcePollState(testDb, "org_1")).disconnected_at)

			// The stamped grant is skipped outright: no token handed out, no API call.
			const rejectedBefore = calls.rejected
			const apiBefore = calls.api
			const second = yield* service.pollAllOrgs
			assert.strictEqual(second.skipped, 1)
			assert.strictEqual(second.failures, 0)
			assert.strictEqual(calls.rejected, rejectedBefore)
			assert.strictEqual(calls.api, apiBefore)
			const error = yield* Effect.flip(oauth.getValidAccessToken(asOrgId("org_1")))
			assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsRevokedError")

			// Past its expiry, a stamped grant still fails before reaching the token endpoint.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"UPDATE oauth_connections SET expires_at = to_timestamp(0) WHERE org_id = $1",
					["org_1"],
				),
			)
			const refreshesBefore = calls.refreshes
			yield* Effect.flip(oauth.getValidAccessToken(asOrgId("org_1")))
			assert.strictEqual(calls.refreshes, refreshesBefore)

			// Query Insights reports the revocation rather than a scope hint.
			const insights = yield* Effect.flip(
				service.queryInsights(asOrgId("org_1"), {
					database: "main-db",
					branch: "main",
					startTime: 0,
					endTime: 60_000,
				}),
			)
			assert.strictEqual(insights._tag, "@maple/http/errors/IntegrationsRevokedError")
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	// A reconnect (or a refresh in another isolate) that lands while the refreshed token's
	// rejection is in flight must not be revoked by that late 401.
	it.effect("does not revoke a grant that changed while the rejected request was in flight", () => {
		const testDb = createTestDb(trackedDbs)
		// The connect-time token's ciphertext, written back mid-flight: the row then holds a
		// different token than the one PlanetScale just rejected, as after a reconnect.
		const otherToken: StoredTokenColumns = { columns: [] }
		const { stub, rejectOriginal } = stubRejecting({
			refreshedTokenWorks: false,
			beforeRefreshedRejection: () =>
				executeSql(
					testDb,
					"UPDATE oauth_connections SET access_token_ciphertext = $1, access_token_iv = $2, access_token_tag = $3, updated_at = now() WHERE org_id = $4",
					[...otherToken.columns, "org_1"],
				),
		})
		return Effect.gen(function* () {
			yield* connect("org_1")
			const original = yield* Effect.promise(() =>
				queryFirstRow<{
					access_token_ciphertext: string
					access_token_iv: string
					access_token_tag: string
				}>(
					testDb,
					"SELECT access_token_ciphertext, access_token_iv, access_token_tag FROM oauth_connections WHERE org_id = $1",
					["org_1"],
				),
			)
			otherToken.columns = [
				original?.access_token_ciphertext,
				original?.access_token_iv,
				original?.access_token_tag,
			]
			rejectOriginal.value = true
			const service = yield* PlanetScaleService

			const summary = yield* service.pollAllOrgs
			assert.strictEqual(summary.failures, 1)
			const grant = yield* (yield* PlanetScaleOAuthService).grantStatus(asOrgId("org_1"))
			assert.isNull(grant.revokedAt)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})
})

describe("PlanetScaleService forbidden grants", () => {
	/** Answers 403 to `matches` URLs (default: all database calls) while `forbidden.value` is set. */
	const stubForbidden = (matches: (url: string) => boolean = (url) => Str.includes("/databases")(url)) => {
		const base = stubApi({
			databases: [{ id: "db_1", name: "main-db" }],
			branchesByDatabase: { "main-db": [{ id: "br_1", name: "main", production: true }] },
		})
		const forbidden = { value: false }
		const calls = { forbidden: 0 }
		const stub = (async (input: string | URL | Request, init?: RequestInit) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
			if (forbidden.value && matches(url)) {
				calls.forbidden += 1
				return new Response(JSON.stringify({ code: "forbidden", message: "Forbidden" }), {
					status: 403,
					headers: { "content-type": "application/json" },
				})
			}
			return base(input, init)
		}) as typeof fetch
		globalThis.fetch = stub
		return { stub, forbidden, calls }
	}

	it.effect("stamps the grant revoked after the same 403 on two ticks, then stops polling", () => {
		const testDb = createTestDb(trackedDbs)
		const { stub, forbidden, calls } = stubForbidden()
		return Effect.gen(function* () {
			yield* connect("org_1")
			forbidden.value = true
			const service = yield* PlanetScaleService
			const oauth = yield* PlanetScaleOAuthService

			// One 403 is reported as a failed read; the grant is left alone.
			assert.strictEqual((yield* service.pollAllOrgs).failures, 1)
			assert.isNull((yield* oauth.grantStatus(asOrgId("org_1"))).revokedAt)
			assert.isNull((yield* sourcePollState(testDb, "org_1")).disconnected_at)

			// The same 403 again: the grant needs a reconnect.
			assert.strictEqual((yield* service.pollAllOrgs).failures, 1)
			assert.isNotNull((yield* oauth.grantStatus(asOrgId("org_1"))).revokedAt)
			assert.isNotNull((yield* sourcePollState(testDb, "org_1")).disconnected_at)

			// The stamped grant is skipped without another call.
			const callsBefore = calls.forbidden
			const third = yield* service.pollAllOrgs
			assert.deepStrictEqual([third.skipped, third.failures], [1, 0])
			assert.strictEqual(calls.forbidden, callsBefore)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("a reconnect restarts the count, even without an org rebind", () => {
		const testDb = createTestDb(trackedDbs)
		const { stub, forbidden } = stubForbidden()
		return Effect.gen(function* () {
			yield* connect("org_1")
			forbidden.value = true
			const service = yield* PlanetScaleService
			const oauth = yield* PlanetScaleOAuthService
			yield* service.pollAllOrgs
			yield* service.pollAllOrgs
			assert.isNotNull((yield* oauth.grantStatus(asOrgId("org_1"))).revokedAt)

			// Re-authorize only: a multi-org grant keeps its binding and skips the picker.
			const { state } = yield* oauth.startConnect(asOrgId("org_1"), asUserId("user_1"), {
				callbackUrl: "https://api.example.com/api/integrations/planetscale/callback",
			})
			yield* oauth.completeConnect("auth-code", state, {
				orgId: asOrgId("org_1"),
				userId: asUserId("user_1"),
			})
			assert.isNull((yield* oauth.grantStatus(asOrgId("org_1"))).revokedAt)

			assert.strictEqual((yield* service.pollAllOrgs).failures, 1)
			assert.isNull((yield* oauth.grantStatus(asOrgId("org_1"))).revokedAt)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	/** Start the OAuth flow again and complete it: a re-authorize that keeps the org binding. */
	const reauthorize = Effect.gen(function* () {
		const oauth = yield* PlanetScaleOAuthService
		const { state } = yield* oauth.startConnect(asOrgId("org_1"), asUserId("user_1"), {
			callbackUrl: "https://api.example.com/api/integrations/planetscale/callback",
		})
		return yield* oauth.completeConnect("auth-code", state, {
			orgId: asOrgId("org_1"),
			userId: asUserId("user_1"),
		})
	})

	it.effect("a 403 that lands after a reconnect does not count against the new grant", () => {
		const testDb = createTestDb(trackedDbs)
		const { stub: forbiddenStub, forbidden } = stubForbidden((url) => /\/databases(\?|$)/.test(url))
		// Hold the first forbidden org listing until the reconnect below has landed.
		const gate = makeGate()
		const arrived = makeGate()
		const held = { value: true }
		const stub = (async (input: string | URL | Request, init?: RequestInit) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
			if (forbidden.value && held.value && /\/databases(\?|$)/.test(url)) {
				held.value = false
				arrived.resolve()
				await gate.promise
			}
			return forbiddenStub(input, init)
		}) as typeof fetch
		globalThis.fetch = stub
		return Effect.gen(function* () {
			yield* connect("org_1")
			forbidden.value = true
			const service = yield* PlanetScaleService
			const oauth = yield* PlanetScaleOAuthService

			const inFlight = yield* Effect.forkChild(service.pollAllOrgs)
			yield* Effect.promise(() => arrived.promise)
			yield* TestClock.adjust("1 millis")
			yield* reauthorize
			gate.resolve()
			assert.strictEqual((yield* Fiber.join(inFlight)).failures, 1)

			// The new grant's first 403 is only a failed read.
			assert.strictEqual((yield* service.pollAllOrgs).failures, 1)
			assert.isNull((yield* oauth.grantStatus(asOrgId("org_1"))).revokedAt)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("a reconnect that cannot reset the inventory error keeps the old grant", () => {
		const testDb = createTestDb(trackedDbs)
		const { stub, forbidden } = stubForbidden()
		return Effect.gen(function* () {
			yield* connect("org_1")
			forbidden.value = true
			const service = yield* PlanetScaleService
			const oauth = yield* PlanetScaleOAuthService
			assert.strictEqual((yield* service.pollAllOrgs).failures, 1)
			const before = yield* oauth.grantStatus(asOrgId("org_1"))

			yield* Effect.promise(async () => {
				await executeSql(
					testDb,
					`CREATE FUNCTION reject_write() RETURNS trigger LANGUAGE plpgsql AS $$
					 BEGIN RAISE EXCEPTION 'write rejected'; END $$`,
				)
				await executeSql(
					testDb,
					`CREATE TRIGGER reject_write BEFORE UPDATE ON planetscale_connections
					 FOR EACH ROW EXECUTE FUNCTION reject_write()`,
				)
			})
			yield* TestClock.adjust("1 millis")
			yield* Effect.flip(reauthorize)

			// The new tokens were not stored without the reset, so no fresh grant inherits the 403.
			assert.strictEqual((yield* oauth.grantStatus(asOrgId("org_1"))).updatedAt, before.updatedAt)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("never revokes the grant over a 403 on one database's branches", () => {
		const testDb = createTestDb(trackedDbs)
		const { stub, forbidden } = stubForbidden((url) => Str.includes("/branches")(url))
		return Effect.gen(function* () {
			yield* connect("org_1")
			forbidden.value = true
			const service = yield* PlanetScaleService

			for (const _ of [1, 2, 3]) {
				assert.strictEqual((yield* service.pollAllOrgs).failures, 1)
			}
			assert.isNull((yield* (yield* PlanetScaleOAuthService).grantStatus(asOrgId("org_1"))).revokedAt)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("keeps polling when a 403 is followed by a successful read", () => {
		const testDb = createTestDb(trackedDbs)
		const { stub, forbidden } = stubForbidden()
		return Effect.gen(function* () {
			yield* connect("org_1")
			const service = yield* PlanetScaleService
			const oauth = yield* PlanetScaleOAuthService

			forbidden.value = true
			assert.strictEqual((yield* service.pollAllOrgs).failures, 1)
			forbidden.value = false
			assert.strictEqual((yield* service.pollAllOrgs).refreshed, 1)
			yield* TestClock.adjust("2 hours")
			forbidden.value = true
			assert.strictEqual((yield* service.pollAllOrgs).failures, 1)
			assert.isNull((yield* oauth.grantStatus(asOrgId("org_1"))).revokedAt)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})
})
