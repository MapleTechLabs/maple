import { afterEach, assert, describe, it } from "@effect/vitest"
import { nth } from "@maple/backend-testing/nth"
import { SupabaseOAuthService } from "@maple/backend-integrations/oauth/SupabaseOAuthService"
import { Clock, ConfigProvider, Effect, Layer, Schema, Array as Arr, String as Str, Option } from "effect"
import { FetchHttpClient } from "effect/http"
import { OrgId, PlanetScaleFeaturesRequest, UserId } from "@maple/domain/http"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import { PlanetScaleOAuthService } from "@maple/backend-integrations/oauth/PlanetScaleOAuthService"
import { PlanetScaleConnectionService } from "./PlanetScaleConnectionService"
import { PlanetScaleDiscoveryCache } from "./PlanetScaleDiscoveryService"
import { PlanetScaleService } from "./PlanetScaleService"
import { PlanetScaleWebhookService } from "./PlanetScaleWebhookService"
import { ScrapeTargetsService } from "./ScrapeTargetsService"
import { ScrapeTargetRuntimeService } from "./ScrapeTargetRuntimeService"
import { IntegrationCostLifecycle } from "./integration-lifecycle-hooks"
import { DetectedIssueWriter } from "./planetscale/detected-issue-port"

const trackedDbs: TestDb[] = []
const originalFetch = globalThis.fetch
// `FetchHttpClient` keeps the first `fetch` it sees, so every test goes through one dispatcher.
let currentFetch: typeof fetch = originalFetch
const dispatchFetch = ((input: string | URL | Request, init?: RequestInit) =>
	currentFetch(input, init)) as typeof fetch

afterEach(async () => {
	globalThis.fetch = originalFetch
	await cleanupTestDbs(trackedDbs)
})

const API_BASE = "https://api.maple.test"
const WEBHOOK_PREFIX = `${API_BASE}/api/integrations/planetscale/webhook/`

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
			MAPLE_API_BASE_URL: API_BASE,
			PLANETSCALE_OAUTH_CLIENT_ID: "ps-client-id",
			PLANETSCALE_OAUTH_CLIENT_SECRET: "ps-client-secret",
		}),
	)

const makeLayer = (testDb: TestDb) => {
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
			Layer.provide(Layer.mergeAll(webhooksLive, oauthLive)),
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
	).pipe(
		Layer.provide(testDb.layer),
		Layer.provide(IntegrationCostLifecycle.noop),
		Layer.provide(Layer.mock(DetectedIssueWriter)({})),
		Layer.provide(EnvTestLive),
		Layer.provide(makeConfig()),
	)
}

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)

interface FakeWebhook {
	id: string
	url: string
	secret: string
	enabled: boolean
	events: ReadonlyArray<string>
}

/**
 * PlanetScale's management API with a working webhook store: listings, create, update and
 * delete behave like the real endpoints, so the tests read the end state, not the calls.
 */
const fakePlanetScale = (options: {
	readonly scope: string
	readonly databases: ReadonlyArray<{ readonly name: string; readonly kind?: string }>
	readonly webhooks?: ReadonlyArray<readonly [string, Array<FakeWebhook>]>
	/** Databases whose webhook creation PlanetScale refuses (it caps a database at 5). */
	readonly refuseCreate?: ReadonlyArray<string>
	/** Databases whose webhook deletion PlanetScale refuses; mutable so a test can lift it. */
	readonly refuseDelete?: Set<string>
	/** Runs before a webhook listing is answered, as if someone acted mid-sync. */
	readonly onList?: (database: string) => Promise<void>
}) => {
	const webhooks = new Map(options.webhooks)
	let nextId = 1
	globalThis.fetch = dispatchFetch
	currentFetch = async (input: string | URL | Request, init?: RequestInit) => {
		const request = input instanceof Request ? input : new Request(input, init)
		const url = new URL(request.url)
		const json = (body: unknown, status = 200) =>
			new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
		if (Str.endsWith("/oauth/token")(url.pathname)) {
			return json({
				access_token: "ps-access-token",
				refresh_token: "ps-refresh-token",
				token_type: "Bearer",
				expires_in: 3600,
				scope: options.scope,
			})
		}
		if (url.pathname === "/v1/user") return json({ id: "psuser_1" })
		if (url.pathname === "/v1/organizations") {
			return json({
				data: [
					{ id: "psorg_1", name: "acme" },
					{ id: "psorg_2", name: "labs" },
				],
			})
		}
		const hookMatch = Str.match(/\/databases\/([^/]+)\/webhooks(?:\/([^/]+))?$/)(url.pathname)
		if (Option.isSome(hookMatch)) {
			const hook = hookMatch.value
			const database = decodeURIComponent(nth(hook, 1))
			const list = webhooks.get(database) ?? []
			webhooks.set(database, list)
			const id = hook[2]
			if (request.method === "GET") {
				await options.onList?.(database)
				return json({ data: list, next_page: null })
			}
			if (request.method === "POST") {
				if (options.refuseCreate?.includes(database)) {
					return json({ code: "unprocessable", message: "Webhook limit reached" }, 422)
				}
				const body = await request.json<{ url: string; enabled: boolean; events: string[] }>()
				const created = {
					id: `wh_${nextId++}`,
					url: body.url,
					secret: `secret-${database}`,
					enabled: body.enabled,
					events: body.events,
				}
				list.push(created)
				return json(created, 201)
			}
			const index = Option.getOrElse(
				Arr.findFirstIndex(list, (existing) => existing.id === id),
				() => -1,
			)
			if (request.method === "DELETE") {
				if (options.refuseDelete?.has(database)) {
					return json({ code: "internal", message: "Try again later" }, 500)
				}
				list.splice(index, 1)
				return new Response(null, { status: 204 })
			}
			if (request.method === "PATCH") {
				const body = await request.json<Partial<FakeWebhook>>()
				const updated = { ...nth(list, index), ...body }
				list[index] = updated
				return json(updated)
			}
		}
		if (/\/databases\/[^/]+\/(branches|deploy-requests)/.test(url.pathname)) return json({ data: [] })
		if (Str.endsWith("/databases")(url.pathname)) {
			return json({
				data: Arr.map(options.databases, (database, index) => ({ id: `db_${index}`, ...database })),
			})
		}
		return json([])
	}
	return webhooks
}

/** Store a Maple org's OAuth grant, bind it to "acme" and load the inventory. */
const connect = (orgId: string) =>
	Effect.gen(function* () {
		const oauth = yield* PlanetScaleOAuthService
		const { state } = yield* oauth.startConnect(asOrgId(orgId), asUserId("user_1"), {
			callbackUrl: `${API_BASE}/api/integrations/planetscale/callback`,
		})
		yield* oauth.completeConnect("auth-code", state, {
			orgId: asOrgId(orgId),
			userId: asUserId("user_1"),
		})
		yield* (yield* PlanetScaleConnectionService).finalizeOrgSelection(asOrgId(orgId), {
			organization: "acme",
		})
		yield* (yield* PlanetScaleService).pollOrgById(asOrgId(orgId))
		return yield* (yield* PlanetScaleConnectionService).loadConnection(asOrgId(orgId))
	})

const connectAndPoll = connect("org_1")

/** Make the next tick's webhook sync due, as if its 15 minutes had passed. */
const makeSyncDue = (testDb: TestDb) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			"UPDATE planetscale_poll_state SET last_success_at = NULL WHERE dataset = 'webhooks'",
		),
	)

const setEvents = (eventsEnabled: boolean) =>
	Effect.flatMap(PlanetScaleConnectionService, (service) =>
		service.setFeatures(asOrgId("org_1"), new PlanetScaleFeaturesRequest({ eventsEnabled })),
	)

const webhooksStatus = Effect.gen(function* () {
	const status = yield* (yield* PlanetScaleConnectionService).getStatus(asOrgId("org_1"))
	return status.webhooks
})

describe("PlanetScaleWebhookService", () => {
	it.effect("registers Maple's webhook on every database and verifies with its own secret", () => {
		const testDb = createTestDb(trackedDbs)
		const store = fakePlanetScale({
			scope: "read_databases write_databases",
			databases: [{ name: "shop" }, { name: "ledger", kind: "postgresql" }],
		})
		return Effect.gen(function* () {
			const connection = (yield* connectAndPoll)!
			const url = `${WEBHOOK_PREFIX}${connection.id}`

			assert.deepStrictEqual(
				Arr.map(store.get("shop") ?? [], (hook) => [hook.url, hook.enabled]),
				[[url, true]],
			)
			assert.include(store.get("shop")?.[0]?.events ?? [], "deploy_request.schema_applied")
			// Postgres has no deploy requests or keyspaces to subscribe to.
			assert.deepStrictEqual(
				Arr.filter(
					Option.getOrThrow(Arr.head(store.get("ledger") ?? [])).events,
					(event) => Str.startsWith("deploy_request.")(event) || event === "keyspace.storage",
				),
				[],
			)
			assert.include(store.get("ledger")?.[0]?.events ?? [], "branch.out_of_memory")

			const webhooks = yield* PlanetScaleWebhookService
			assert.strictEqual(yield* webhooks.secretFor(asOrgId("org_1"), "shop"), "secret-shop")
			assert.strictEqual(yield* webhooks.secretFor(asOrgId("org_1"), "ledger"), "secret-ledger")
			assert.strictEqual(yield* webhooks.secretFor(asOrgId("org_1"), "unknown"), null)

			const status = yield* webhooksStatus
			assert.deepStrictEqual(
				{ ...status },
				{ state: "active", registeredDatabases: 2, databases: 2, lastError: null },
			)

			// A second pass changes nothing: the webhook is adopted, not duplicated.
			yield* webhooks.reconcile(connection)
			assert.strictEqual(store.get("shop")?.length, 1)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("adopts and re-enables its webhook and deletes ones left by an earlier connection", () => {
		const testDb = createTestDb(trackedDbs)
		const store = fakePlanetScale({
			scope: "read_databases write_databases",
			databases: [{ name: "shop" }],
		})
		return Effect.gen(function* () {
			const connection = (yield* connectAndPoll)!
			const url = `${WEBHOOK_PREFIX}${connection.id}`
			// PlanetScale disabled ours after failed deliveries, and a reconnect left an old one behind.
			store.set("shop", [
				{ ...nth(store.get("shop") ?? [], 0), enabled: false, secret: "rotated-secret" },
				{
					id: "wh_old",
					url: `${WEBHOOK_PREFIX}old-connection`,
					secret: "old",
					enabled: true,
					events: [],
				},
				{
					id: "wh_theirs",
					url: "https://example.com/hook",
					secret: "theirs",
					enabled: true,
					events: [],
				},
			])

			const webhooks = yield* PlanetScaleWebhookService
			yield* webhooks.reconcile(connection)

			assert.deepStrictEqual(
				Arr.map(store.get("shop") ?? [], (hook) => [hook.url, hook.enabled]),
				[
					[url, true],
					["https://example.com/hook", true],
				],
			)
			// The listing carries the secret PlanetScale signs with now.
			assert.strictEqual(yield* webhooks.secretFor(asOrgId("org_1"), "shop"), "rotated-secret")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect(
		"reports missing write access instead of calling PlanetScale when the grant cannot write",
		() => {
			const testDb = createTestDb(trackedDbs)
			const store = fakePlanetScale({
				scope: "read_databases read_branches",
				databases: [{ name: "shop" }],
			})
			return Effect.gen(function* () {
				const connection = (yield* connectAndPoll)!
				const result = yield* (yield* PlanetScaleWebhookService).reconcile(connection)

				assert.strictEqual(result.skipped, "missing_scope")
				assert.isFalse(store.has("shop"))
				assert.strictEqual((yield* webhooksStatus)?.state, "needs_reauthorization")

				// A grant that gains write access registers on the very next tick, not after the TTL.
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						"UPDATE oauth_connections SET scope = 'read_databases write_databases' WHERE provider = 'planetscale'",
					),
				)
				yield* (yield* PlanetScaleService).pollOrgById(asOrgId("org_1"))
				assert.strictEqual(store.get("shop")?.length, 1)
			}).pipe(Effect.provide(makeLayer(testDb)))
		},
	)

	it.effect("records a database PlanetScale refuses and still registers the others", () => {
		const testDb = createTestDb(trackedDbs)
		const store = fakePlanetScale({
			scope: "read_databases write_databases",
			databases: [{ name: "shop" }, { name: "full" }],
			refuseCreate: ["full"],
		})
		return Effect.gen(function* () {
			yield* connectAndPoll
			const status = yield* webhooksStatus

			assert.strictEqual(store.get("shop")?.length, 1)
			assert.strictEqual(status?.state, "failing")
			assert.strictEqual(status?.registeredDatabases, 1)
			assert.include(status?.lastError ?? "", "Webhook limit reached")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("deletes its webhooks when the integration is disconnected", () => {
		const testDb = createTestDb(trackedDbs)
		const store = fakePlanetScale({
			scope: "read_databases write_databases",
			databases: [{ name: "shop" }],
			webhooks: [
				[
					"shop",
					[
						{
							id: "wh_theirs",
							url: "https://example.com/hook",
							secret: "x",
							enabled: true,
							events: [],
						},
					],
				],
			],
		})
		return Effect.gen(function* () {
			yield* connectAndPoll
			assert.strictEqual(store.get("shop")?.length, 2)

			yield* (yield* PlanetScaleConnectionService).disconnect(asOrgId("org_1"))

			assert.deepStrictEqual(
				Arr.map(store.get("shop") ?? [], (hook) => hook.id),
				["wh_theirs"],
			)
			assert.strictEqual(
				yield* (yield* PlanetScaleWebhookService).secretFor(asOrgId("org_1"), "shop"),
				null,
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("leaves the webhook of another Maple org bound to the same PlanetScale org", () => {
		const testDb = createTestDb(trackedDbs)
		const store = fakePlanetScale({
			scope: "read_databases write_databases",
			databases: [{ name: "shop" }],
		})
		return Effect.gen(function* () {
			const first = (yield* connect("org_1"))!
			const second = (yield* connect("org_2"))!
			yield* (yield* PlanetScaleWebhookService).reconcile(first)

			assert.sameMembers(
				Arr.map(store.get("shop") ?? [], (hook) => hook.url),
				[`${WEBHOOK_PREFIX}${first.id}`, `${WEBHOOK_PREFIX}${second.id}`],
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("removes the old organization's webhooks when the connection moves to another one", () => {
		const testDb = createTestDb(trackedDbs)
		const store = fakePlanetScale({
			scope: "read_databases write_databases",
			databases: [{ name: "shop" }],
		})
		return Effect.gen(function* () {
			yield* connectAndPoll
			assert.strictEqual(store.get("shop")?.length, 1)

			yield* (yield* PlanetScaleConnectionService).finalizeOrgSelection(asOrgId("org_1"), {
				organization: "labs",
			})

			assert.deepStrictEqual(store.get("shop"), [])
			// The old organization's databases are retired, so nothing reconciles them against the new one.
			assert.deepStrictEqual(yield* (yield* PlanetScaleService).listDatabases(asOrgId("org_1")), [])
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
	it.effect("hands a failed sync's lease back and records why on its row", () => {
		const testDb = createTestDb(trackedDbs)
		fakePlanetScale({ scope: "read_databases write_databases", databases: [{ name: "shop" }] })
		return Effect.gen(function* () {
			yield* connectAndPoll
			yield* Effect.promise(() =>
				executeSql(testDb, "ALTER TABLE planetscale_databases RENAME TO planetscale_databases_gone"),
			)

			const failure = yield* Effect.flip((yield* PlanetScaleWebhookService).sync(asOrgId("org_1"), 0))
			const state = yield* Effect.promise(() =>
				queryFirstRow<{ lease_until: Date | null; last_error: string | null }>(
					testDb,
					`SELECT lease_until, last_error FROM planetscale_poll_state
					 WHERE org_id = 'org_1' AND dataset = 'webhooks' AND database_id = ''`,
				),
			)
			assert.isNull(state?.lease_until ?? null)
			assert.strictEqual(state?.last_error, failure.message)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("a tick with events off deletes a webhook that is still registered", () => {
		const testDb = createTestDb(trackedDbs)
		const store = fakePlanetScale({
			scope: "read_databases write_databases",
			databases: [{ name: "shop" }],
		})
		return Effect.gen(function* () {
			yield* connectAndPoll
			assert.strictEqual(store.get("shop")?.length, 1)
			// The switch went off while a sync re-registered the webhook.
			yield* Effect.promise(() =>
				executeSql(testDb, "UPDATE planetscale_connections SET events_enabled = false"),
			)
			yield* makeSyncDue(testDb)

			yield* (yield* PlanetScaleService).pollOrgById(asOrgId("org_1"))

			assert.deepStrictEqual(store.get("shop"), [])
			assert.strictEqual((yield* webhooksStatus)?.registeredDatabases, 0)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("a sync applies an events switch turned off while it was registering", () => {
		const testDb = createTestDb(trackedDbs)
		let flipped = false
		const store = fakePlanetScale({
			scope: "read_databases write_databases",
			databases: [{ name: "shop" }],
			onList: async () => {
				if (!flipped || store.get("shop")?.length !== 0) return
				flipped = false
				await executeSql(testDb, "UPDATE planetscale_connections SET events_enabled = false")
			},
		})
		return Effect.gen(function* () {
			yield* connectAndPoll
			// The webhook went missing, so the next sync registers it; the switch flips mid-listing.
			store.set("shop", [])
			flipped = true
			yield* makeSyncDue(testDb)

			yield* (yield* PlanetScaleService).pollOrgById(asOrgId("org_1"))

			assert.deepStrictEqual(store.get("shop"), [])
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect(
		"turning events on while a sync holds the lease registers one webhook, on the next tick",
		() => {
			const testDb = createTestDb(trackedDbs)
			const store = fakePlanetScale({
				scope: "read_databases write_databases",
				databases: [{ name: "shop" }],
			})
			return Effect.gen(function* () {
				yield* connectAndPoll
				yield* setEvents(false)
				assert.deepStrictEqual(store.get("shop"), [])
				// Another sync's lease, relative to the test clock.
				const now = yield* Clock.currentTimeMillis
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						"UPDATE planetscale_poll_state SET lease_until = to_timestamp($1 / 1000.0) WHERE dataset = 'webhooks'",
						[now + 3 * 60_000],
					),
				)

				yield* setEvents(true)
				assert.deepStrictEqual(store.get("shop"), [])

				yield* Effect.promise(() =>
					executeSql(
						testDb,
						"UPDATE planetscale_poll_state SET lease_until = NULL WHERE dataset = 'webhooks'",
					),
				)
				yield* (yield* PlanetScaleService).pollOrgById(asOrgId("org_1"))
				assert.strictEqual(store.get("shop")?.length, 1)
				assert.strictEqual(
					yield* (yield* PlanetScaleWebhookService).secretFor(asOrgId("org_1"), "shop"),
					"secret-shop",
				)
			}).pipe(Effect.provide(makeLayer(testDb)))
		},
	)

	it.effect(
		"a webhook PlanetScale refused to delete keeps its secret and is deleted by a later tick",
		() => {
			const testDb = createTestDb(trackedDbs)
			const refuseDelete = new Set(["shop"])
			const store = fakePlanetScale({
				scope: "read_databases write_databases",
				databases: [{ name: "shop" }],
				refuseDelete,
			})
			return Effect.gen(function* () {
				yield* connectAndPoll
				yield* setEvents(false)

				assert.strictEqual(store.get("shop")?.length, 1)
				const webhooks = yield* PlanetScaleWebhookService
				// Deliveries still verify, so the receiver acknowledges and drops them.
				assert.strictEqual(yield* webhooks.secretFor(asOrgId("org_1"), "shop"), "secret-shop")
				assert.include((yield* webhooksStatus)?.lastError ?? "", "Removal pending")

				refuseDelete.clear()
				yield* makeSyncDue(testDb)
				yield* (yield* PlanetScaleService).pollOrgById(asOrgId("org_1"))

				assert.deepStrictEqual(store.get("shop"), [])
				assert.strictEqual(yield* webhooks.secretFor(asOrgId("org_1"), "shop"), null)
				assert.isNull((yield* webhooksStatus)?.lastError ?? null)
			}).pipe(Effect.provide(makeLayer(testDb)))
		},
	)

	it.effect("a grant that cannot delete keeps the webhook's secret so deliveries still verify", () => {
		const testDb = createTestDb(trackedDbs)
		const store = fakePlanetScale({
			scope: "read_databases write_databases",
			databases: [{ name: "shop" }],
		})
		return Effect.gen(function* () {
			yield* connectAndPoll
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"UPDATE oauth_connections SET scope = 'read_databases' WHERE provider = 'planetscale'",
				),
			)
			yield* setEvents(false)

			assert.strictEqual(store.get("shop")?.length, 1)
			assert.strictEqual(
				yield* (yield* PlanetScaleWebhookService).secretFor(asOrgId("org_1"), "shop"),
				"secret-shop",
			)
			assert.include((yield* webhooksStatus)?.lastError ?? "", "cannot delete webhooks")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})
