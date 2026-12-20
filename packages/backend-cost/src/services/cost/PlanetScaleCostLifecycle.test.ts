import { afterEach, assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Schema, String as Str } from "effect"
import { OrgId, UserId } from "@maple/domain/http"
import { FetchHttpClient } from "effect/http"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import { SupabaseOAuthService } from "@maple/backend-integrations/oauth/SupabaseOAuthService"
import { PlanetScaleOAuthService } from "@maple/backend-integrations/oauth/PlanetScaleOAuthService"
import { PlanetScaleConnectionService } from "@maple/backend-integrations/PlanetScaleConnectionService"
import { PlanetScaleDiscoveryCache } from "@maple/backend-integrations/PlanetScaleDiscoveryService"
import { PlanetScaleWebhookService } from "@maple/backend-integrations/PlanetScaleWebhookService"
import { ScrapeTargetsService } from "@maple/backend-integrations/ScrapeTargetsService"
import { ScrapeTargetRuntimeService } from "@maple/backend-integrations/ScrapeTargetRuntimeService"
import { IntegrationCostLifecycleLive } from "./IntegrationCostLifecycleLive"

const trackedDbs: TestDb[] = []
const originalFetch = globalThis.fetch

afterEach(async () => {
	globalThis.fetch = originalFetch
	await cleanupTestDbs(trackedDbs)
})

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
const CALLBACK_URL = "https://api.example.com/api/integrations/planetscale/callback"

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
		oauthLive,
	).pipe(
		Layer.provide(IntegrationCostLifecycleLive),
		Layer.provide(testDb.layer),
		Layer.provide(EnvTestLive),
		Layer.provide(makeConfig()),
	)
}

const stubPlanetScaleApi = (options?: {
	readonly organizations?: ReadonlyArray<{ id: string; name: string }>
}) => {
	const organizations = options?.organizations ?? [{ id: "psorg_1", name: "acme" }]
	const stub = (async (input: string | URL | Request) => {
		const requestUrl =
			typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
		if (Str.includes("/oauth/token")(requestUrl)) {
			return new Response(
				JSON.stringify({
					access_token: "ps-access-token",
					refresh_token: "ps-refresh-token",
					token_type: "Bearer",
					expires_in: 3600,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			)
		}
		if (Str.includes("/v1/user")(requestUrl)) {
			return new Response(JSON.stringify({ id: "psuser_1", email: "dev@acme.test" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			})
		}
		if (/\/v1\/organizations\?/.test(requestUrl)) {
			return new Response(JSON.stringify({ data: organizations }), {
				status: 200,
				headers: { "content-type": "application/json" },
			})
		}
		return new Response("[]", { status: 200, headers: { "content-type": "application/json" } })
	}) as typeof fetch
	globalThis.fetch = stub
	return stub
}

const storeGrant = (orgId: OrgId) =>
	Effect.gen(function* () {
		const oauth = yield* PlanetScaleOAuthService
		const { state } = yield* oauth.startConnect(orgId, asUserId("user_1"), {
			callbackUrl: CALLBACK_URL,
		})
		return yield* oauth.completeConnect("auth-code", state, { orgId, userId: asUserId("user_1") })
	})

const addHeldCostSource = (testDb: TestDb) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			`INSERT INTO cost_sources
			   (id, org_id, provider, connection_ref, account_id, created_at, updated_at, watermark_date,
			    last_synced_at, last_error, last_error_reason, next_attempt_at, consecutive_failures, lease_until)
			 SELECT '0190f2b3-0000-7000-8000-0000000000f2', org_id, 'planetscale', id, ps_organization, now(), now(),
			        '2026-11-11', now(), 'Reconnect PlanetScale to grant Maple access to invoices.', 'not_ready',
			        now() + interval '6 hours', 3, now() + interval '20 minutes'
			   FROM planetscale_connections`,
			[],
		),
	)

interface CostSourceState {
	readonly id: string
	readonly ref: string
	readonly account: string
	readonly held: boolean
	readonly synced: boolean
	readonly error: string | null
	readonly failures: number
	readonly leased: boolean
}

const costSource = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow<CostSourceState>(
			testDb,
			`SELECT id, connection_ref AS ref, account_id AS account, next_attempt_at IS NOT NULL AS held,
			        last_synced_at IS NOT NULL AS synced, last_error AS error,
			        consecutive_failures AS failures, lease_until IS NOT NULL AS leased
			   FROM cost_sources WHERE provider = 'planetscale'`,
		),
	)

describe("PlanetScaleConnectionService + IntegrationCostLifecycleLive", () => {
	it.effect(
		"a reconnect of the same organization keeps the Cost page's source and makes it due at once",
		() => {
			const testDb = createTestDb(trackedDbs)
			const stub = stubPlanetScaleApi()
			return Effect.gen(function* () {
				const service = yield* PlanetScaleConnectionService
				const orgId = asOrgId("org_1")
				yield* storeGrant(orgId)
				yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
				yield* addHeldCostSource(testDb)
				const before = yield* costSource(testDb)
				assert.isDefined(before)
				assert.deepStrictEqual([before.held, before.synced], [true, true])

				yield* storeGrant(orgId)
				yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
				assert.deepStrictEqual(yield* costSource(testDb), {
					...before,
					held: false,
					synced: false,
					error: null,
					failures: 0,
					leased: false,
				})
			}).pipe(
				Effect.provideService(FetchHttpClient.Fetch, stub),
				Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
			)
		},
	)

	it.effect(
		"a reconnect that sees several organizations makes the source due though nothing is bound again",
		() => {
			const testDb = createTestDb(trackedDbs)
			const stub = stubPlanetScaleApi({
				organizations: [
					{ id: "psorg_1", name: "acme" },
					{ id: "psorg_2", name: "beta" },
				],
			})
			return Effect.gen(function* () {
				const service = yield* PlanetScaleConnectionService
				const orgId = asOrgId("org_1")
				yield* storeGrant(orgId)
				yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
				yield* addHeldCostSource(testDb)
				const before = yield* costSource(testDb)
				assert.isDefined(before)

				yield* storeGrant(orgId)
				assert.deepStrictEqual(yield* costSource(testDb), {
					...before,
					held: false,
					synced: false,
					error: null,
					failures: 0,
					leased: false,
				})
			}).pipe(
				Effect.provideService(FetchHttpClient.Fetch, stub),
				Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
			)
		},
	)

	it.effect("binding removes a source of another organization by the source's own account", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubPlanetScaleApi()
		return Effect.gen(function* () {
			const service = yield* PlanetScaleConnectionService
			const orgId = asOrgId("org_1")
			yield* storeGrant(orgId)
			yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
			yield* addHeldCostSource(testDb)
			yield* Effect.promise(() =>
				executeSql(testDb, "UPDATE cost_sources SET account_id = 'earlier-org'", []),
			)
			yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
			assert.isUndefined(yield* costSource(testDb))
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("binding another organization removes the Cost page's source of the old one", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubPlanetScaleApi({
			organizations: [
				{ id: "psorg_1", name: "acme" },
				{ id: "psorg_2", name: "beta" },
			],
		})
		return Effect.gen(function* () {
			const service = yield* PlanetScaleConnectionService
			const orgId = asOrgId("org_1")
			yield* storeGrant(orgId)
			yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
			yield* addHeldCostSource(testDb)

			yield* service.finalizeOrgSelection(orgId, { organization: "beta" })
			assert.isUndefined(yield* costSource(testDb))
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})
})
