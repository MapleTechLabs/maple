import { afterEach, assert, describe, it } from "@effect/vitest"
import { SupabaseOAuthService } from "@maple/backend/services/auth/SupabaseOAuthService"
import {
	ConfigProvider,
	Effect,
	Layer,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
	Option,
} from "effect"
import {
	CreateScrapeTargetRequest,
	OrgId,
	PlanetScaleFeaturesRequest,
	PlanetScaleMetricsTokenRequest,
	UserId,
} from "@maple/domain/http"
import { FetchHttpClient } from "effect/http"
import { makeGate } from "@maple/backend/testing/gate"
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
		webhooksLive,
		scrapeTargetsLive,
		scrapeTargetRuntimeLive,
		oauthLive,
	).pipe(Layer.provide(testDb.layer), Layer.provide(EnvTestLive), Layer.provide(makeConfig()))
}

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)

const CALLBACK_URL = "https://api.example.com/api/integrations/planetscale/callback"

/**
 * Stub the PlanetScale OAuth token endpoint plus the management API: 2xx
 * everywhere except paths listed in `deny` (which get that status). Records
 * authorization headers per URL. Also assigned to globalThis.fetch so the
 * FetchHttpClient.Fetch reference default agrees with it.
 */
const stubPlanetScaleApi = (options?: {
	readonly deny?: Record<string, number>
	readonly onRequest?: (url: string) => void
	readonly calls?: Array<{ url: string; authorization: string | null }>
	readonly organizations?: ReadonlyArray<{ id: string; name: string }>
	/**
	 * Model PlanetScale's real metrics-endpoint behavior: OAuth bearers (and
	 * unknown/bad service tokens) 403, only `token tok_good:*` passes.
	 */
	readonly denyBearerMetrics?: boolean
	/** http_sd payload served by the control-plane SD endpoint (any auth). */
	readonly sdGroups?: ReadonlyArray<{
		targets: ReadonlyArray<string>
		labels?: Record<string, string>
	}>
	/**
	 * Prod-faithful data-plane split: discovered metrics hosts (anything off
	 * api.planetscale.com) 403 everything but the service-token scheme — the
	 * behavior that made OAuth-auth'd scrapes fail while the SD probe passed.
	 */
	readonly denyDataPlaneBearer?: boolean
}) => {
	const organizations = options?.organizations ?? [{ id: "psorg_1", name: "acme" }]
	const stub = (async (input: string | URL | Request, init?: RequestInit) => {
		const requestUrl =
			typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
		const headers = new Headers(
			init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined),
		)
		options?.calls?.push({ url: requestUrl, authorization: headers.get("authorization") })
		options?.onRequest?.(requestUrl)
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
		const denied = Arr.findFirst(Rec.toEntries(options?.deny ?? {}), ([needle]) =>
			Str.includes(needle)(requestUrl),
		)
		if (Option.isSome(denied)) {
			return new Response("{}", {
				status: denied.value[1],
				headers: { "content-type": "application/json" },
			})
		}
		if (new URL(requestUrl).hostname !== "api.planetscale.com" && options?.denyDataPlaneBearer) {
			const authorization = headers.get("authorization") ?? ""
			return Str.startsWith("token ")(authorization)
				? new Response("up 1\n", { status: 200 })
				: new Response("forbidden", { status: 403 })
		}
		if (
			options?.sdGroups &&
			new URL(requestUrl).hostname === "api.planetscale.com" &&
			Str.includes("/metrics")(requestUrl)
		) {
			return new Response(JSON.stringify(options.sdGroups), {
				status: 200,
				headers: { "content-type": "application/json" },
			})
		}
		if (options?.denyBearerMetrics && Str.includes("/metrics")(requestUrl)) {
			const authorization = headers.get("authorization") ?? ""
			if (!Str.startsWith("token tok_good:")(authorization)) {
				return new Response("{}", { status: 403, headers: { "content-type": "application/json" } })
			}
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
	// The services read fetch through the FetchHttpClient.Fetch reference (whose
	// process-wide default caches the first globalThis.fetch it sees), so tests
	// must inject it per-effect.
	globalThis.fetch = stub
	return stub
}

/** Run the real OAuth start + callback exchange so a grant exists for the org. */
const storeGrant = (orgId: OrgId) =>
	Effect.gen(function* () {
		const oauth = yield* PlanetScaleOAuthService
		const { state } = yield* oauth.startConnect(orgId, asUserId("user_1"), {
			callbackUrl: CALLBACK_URL,
		})
		return yield* oauth.completeConnect("auth-code", state, { orgId, userId: asUserId("user_1") })
	})

/** Each integration source with the scrape targets and connections that send as it. */
const integrationSources = (testDb: TestDb) =>
	Effect.promise(() =>
		testDb.pglite.query<{ platform: string; targets: Array<string>; connections: number }>(
			`SELECT s.platform,
				coalesce((SELECT array_agg(t.id) FROM scrape_targets t WHERE t.source_id = s.id), '{}') AS targets,
				(SELECT count(*)::int FROM planetscale_connections c WHERE c.source_id = s.id) AS connections
			FROM sources s WHERE s.kind = 'integration'`,
		),
	).pipe(Effect.map((result) => result.rows))

/**
 * The org's organization as a cost source on its connection, as the Cost page adds it, then held
 * by a failed sync with a pull in flight.
 */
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

describe("PlanetScaleConnectionService", () => {
	it.effect("finalizeOrgSelection provisions a managed scrape target and persists the binding", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: Array<{ url: string; authorization: string | null }> = []
		const stub = stubPlanetScaleApi({ calls })

		return Effect.gen(function* () {
			const service = yield* PlanetScaleConnectionService
			const orgId = asOrgId("org_1")

			yield* storeGrant(orgId)
			const status = yield* service.finalizeOrgSelection(orgId, { organization: "acme" })

			assert.isTrue(status.connected)
			assert.isFalse(status.pendingOrgSelection)
			assert.strictEqual(status.organization, "acme")
			assert.strictEqual(status.connectedByUserId, "user_1")
			assert.deepStrictEqual(status.detectedPermissions, {
				readOrganization: true,
				readDatabases: true,
			})
			// Metrics come from the metrics API; the target only holds the branch filters.
			assert.isNotNull(status.scrapeTarget)
			assert.isFalse(status.scrapeTarget.enabled)
			assert.strictEqual(status.metricsAuth, "api")

			// The probes hit the management API with the OAuth Bearer header.
			const probeCalls = Arr.filter(calls, (call) => Str.includes("/v1/organizations/acme")(call.url))
			assert.isAbove(probeCalls.length, 0)
			assert.isTrue(Arr.every(probeCalls, (call) => call.authorization === "Bearer ps-access-token"))

			// The managed target row carries the ownership marker and grant-resolved
			// auth — no stored credentials.
			const row = yield* Effect.promise(() =>
				queryFirstRow<{
					managed_by: string | null
					target_type: string
					auth_type: string
					auth_credentials_ciphertext: string | null
				}>(
					testDb,
					"SELECT managed_by, target_type, auth_type, auth_credentials_ciphertext FROM scrape_targets WHERE id = $1",
					[status.scrapeTarget!.id],
				),
			)
			assert.strictEqual(row?.target_type, "planetscale")
			assert.match(row?.managed_by ?? "", /^planetscale:/)
			assert.strictEqual(row?.auth_type, "planetscale_oauth")
			assert.isNull(row?.auth_credentials_ciphertext)

			// The webhook HMAC secret is minted at first binding, encrypted at rest.
			const connection = yield* Effect.promise(() =>
				queryFirstRow<{ webhook_secret_ciphertext: string | null }>(
					testDb,
					"SELECT webhook_secret_ciphertext FROM planetscale_connections WHERE org_id = $1",
					[orgId],
				),
			)
			assert.isDefined(connection)
			assert.isNotNull(connection.webhook_secret_ciphertext)

			// The managed target and the connection send as one PlanetScale source.
			assert.deepStrictEqual(yield* integrationSources(testDb), [
				{ platform: "planetscale", targets: [status.scrapeTarget.id], connections: 1 },
			])
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("finalizeOrgSelection rejects an organization outside the grant", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubPlanetScaleApi()

		return Effect.gen(function* () {
			const service = yield* PlanetScaleConnectionService
			const orgId = asOrgId("org_1")

			yield* storeGrant(orgId)
			const error = yield* service
				.finalizeOrgSelection(orgId, { organization: "not-granted" })
				.pipe(Effect.flip)

			assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsValidationError")
			assert.include(error.message, "not-granted")

			const status = yield* service.getStatus(orgId)
			assert.isFalse(status.connected)
			assert.isTrue(status.pendingOrgSelection)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect(
		"binds on the metrics API and still switches to Prometheus when a service token arrives",
		() => {
			const testDb = createTestDb(trackedDbs)
			const calls: Array<{ url: string; authorization: string | null }> = []
			// PlanetScale's metrics endpoints only accept service tokens: the bearer
			// probe 403s, the `token id:secret` scheme succeeds.
			const stub = stubPlanetScaleApi({ calls, denyBearerMetrics: true })

			return Effect.gen(function* () {
				const service = yield* PlanetScaleConnectionService
				const orgId = asOrgId("org_1")

				yield* storeGrant(orgId)
				const bound = yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
				assert.isTrue(bound.connected)
				assert.strictEqual(bound.metricsAuth, "api")
				assert.isFalse(bound.scrapeTarget!.enabled)

				// A bad token is rejected by the discovery probe and nothing changes.
				const error = yield* service
					.setMetricsToken(
						orgId,
						new PlanetScaleMetricsTokenRequest({ tokenId: "tok_bad", tokenSecret: "bad" }),
					)
					.pipe(Effect.flip)
				assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsValidationError")
				assert.include(error.message, "read_metrics_endpoints")

				// The valid token flips scraping on with stored credentials.
				const enabled = yield* service.setMetricsToken(
					orgId,
					new PlanetScaleMetricsTokenRequest({ tokenId: "tok_good", tokenSecret: "s3cret" }),
				)
				assert.strictEqual(enabled.metricsAuth, "service_token")
				assert.isTrue(enabled.scrapeTarget!.enabled)
				// The validation probe used the service-token scheme, not the bearer.
				assert.isTrue(
					Arr.some(
						calls,
						(call) =>
							Str.includes("/v1/organizations/acme/metrics")(call.url) &&
							call.authorization === "token tok_good:s3cret",
					),
				)
				const row = yield* Effect.promise(() =>
					queryFirstRow<{
						auth_type: string
						auth_credentials_ciphertext: string | null
						enabled: boolean
					}>(
						testDb,
						"SELECT auth_type, auth_credentials_ciphertext, enabled FROM scrape_targets WHERE id = $1",
						[enabled.scrapeTarget!.id],
					),
				)
				assert.strictEqual(row?.auth_type, "token")
				assert.isNotNull(row?.auth_credentials_ciphertext)
				assert.isTrue(row?.enabled)
			}).pipe(
				Effect.provideService(FetchHttpClient.Fetch, stub),
				Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
			)
		},
	)

	it.effect("reports the exact missing managed target when attaching a metrics token", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubPlanetScaleApi()

		return Effect.gen(function* () {
			const service = yield* PlanetScaleConnectionService
			const orgId = asOrgId("org_1")

			yield* storeGrant(orgId)
			const bound = yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
			const targetId = bound.scrapeTarget!.id
			yield* Effect.promise(() =>
				executeSql(testDb, "DELETE FROM scrape_targets WHERE id = $1", [targetId]),
			)

			const error = yield* service
				.setMetricsToken(
					orgId,
					new PlanetScaleMetricsTokenRequest({ tokenId: "tok_good", tokenSecret: "s3cret" }),
				)
				.pipe(Effect.flip)

			assert.strictEqual(error._tag, "@maple/http/errors/ScrapeTargetNotFoundError")
			if (error._tag === "@maple/http/errors/ScrapeTargetNotFoundError") {
				assert.strictEqual(error.targetId, targetId)
			}
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("classifies transient metrics probe failures as upstream errors", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubPlanetScaleApi({ deny: { "/metrics": 503 } })

		return Effect.gen(function* () {
			const service = yield* PlanetScaleConnectionService
			const orgId = asOrgId("org_1")

			yield* storeGrant(orgId)
			const bound = yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
			assert.strictEqual(bound.metricsAuth, "api")

			const error = yield* service
				.setMetricsToken(
					orgId,
					new PlanetScaleMetricsTokenRequest({ tokenId: "tok_retry", tokenSecret: "secret" }),
				)
				.pipe(Effect.flip)
			assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsUpstreamError")
			assert.include(error.message, "HTTP 503")
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect(
		"finalizeOrgSelection adopts an existing user-created target and keeps its service token",
		() => {
			const testDb = createTestDb(trackedDbs)
			const stub = stubPlanetScaleApi()

			return Effect.gen(function* () {
				const scrapeTargetsService = yield* ScrapeTargetsService
				const service = yield* PlanetScaleConnectionService
				const orgId = asOrgId("org_1")

				const existing = yield* scrapeTargetsService.create(
					orgId,
					new CreateScrapeTargetRequest({
						name: "Manual PlanetScale",
						targetType: "planetscale",
						organization: "acme",
						authType: "token",
						authCredentials: JSON.stringify({ tokenId: "old", tokenSecret: "old" }),
					}),
				)

				yield* storeGrant(orgId)
				const status = yield* service.finalizeOrgSelection(orgId, { organization: "acme" })

				// Adopted in place — no second target for the same PlanetScale org, and
				// the working service token is KEPT: it's the auth PlanetScale's metrics
				// endpoints actually accept, so clobbering it would break scraping.
				assert.strictEqual(status.scrapeTarget?.id, existing.id)
				assert.strictEqual(status.metricsAuth, "service_token")
				const list = yield* scrapeTargetsService.list(orgId)
				assert.strictEqual(list.targets.length, 1)
				assert.match(list.targets[0]?.managedBy ?? "", /^planetscale:/)
				const row = yield* Effect.promise(() =>
					queryFirstRow<{ auth_type: string; auth_credentials_ciphertext: string | null }>(
						testDb,
						"SELECT auth_type, auth_credentials_ciphertext FROM scrape_targets WHERE id = $1",
						[existing.id],
					),
				)
				assert.strictEqual(row?.auth_type, "token")
				assert.isNotNull(row?.auth_credentials_ciphertext)

				// The adopted target now sends as the connection; its own Prometheus source is gone.
				const sources = yield* integrationSources(testDb)
				assert.deepStrictEqual(sources, [
					{ platform: "planetscale", targets: [existing.id], connections: 1 },
				])
			}).pipe(
				Effect.provideService(FetchHttpClient.Fetch, stub),
				Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
			)
		},
	)

	it.effect("atomically rebinds to another PlanetScale organization and retires the old target", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubPlanetScaleApi({
			organizations: [
				{ id: "psorg_1", name: "acme" },
				{ id: "psorg_2", name: "beta" },
			],
		})

		return Effect.gen(function* () {
			const service = yield* PlanetScaleConnectionService
			const scrapeTargetsService = yield* ScrapeTargetsService
			const orgId = asOrgId("org_1")
			yield* storeGrant(orgId)
			const first = yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
			const firstTargetId = first.scrapeTarget!.id

			const sameOrg = yield* service.finalizeOrgSelection(orgId, {
				organization: "acme",
				includeBranches: ["main"],
			})
			assert.strictEqual(sameOrg.scrapeTarget?.id, firstTargetId)
			assert.deepStrictEqual(sameOrg.scrapeTarget?.includeBranches, ["main"])
			assert.strictEqual((yield* scrapeTargetsService.list(orgId)).targets.length, 1)
			const webhookBefore = yield* service.webhookConfig(orgId)

			const rebound = yield* service.finalizeOrgSelection(orgId, { organization: "beta" })
			assert.strictEqual(rebound.organization, "beta")
			assert.notStrictEqual(rebound.scrapeTarget?.id, firstTargetId)
			// The webhook secret and its URL are minted once and survive the rebind.
			assert.isNotNull(webhookBefore.secret)
			assert.deepStrictEqual(yield* service.webhookConfig(orgId), webhookBefore)
			const targets = yield* scrapeTargetsService.list(orgId)
			assert.strictEqual(targets.targets.length, 1)
			assert.strictEqual(targets.targets[0]?.id, rebound.scrapeTarget?.id)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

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
				// The org added its organization as a cost source; the sync has held it since, on a
				// grant made before Maple asked for invoices.
				yield* addHeldCostSource(testDb)
				const before = yield* costSource(testDb)
				assert.isDefined(before)
				assert.deepStrictEqual([before.held, before.synced], [true, true])

				// Authorizing again ends where the first connect did: the same organization, bound again.
				yield* storeGrant(orgId)
				yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
				// The same source on the same connection, with no hold and no last sync to wait a day from.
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

				// With two organizations the callback binds none, and the picker is not asked: the
				// connection is bound already. The new grant alone has to release the source.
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
			// The source reads another organization than the connection says it is bound to, as when
			// a bind raced the read the removal used to be decided from.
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

			// The connection keeps its id, so the source would go on reading: now another organization's invoices.
			yield* service.finalizeOrgSelection(orgId, { organization: "beta" })
			assert.isUndefined(yield* costSource(testDb))
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("disconnect tears down the managed target, the binding, and the grant", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubPlanetScaleApi()

		return Effect.gen(function* () {
			const scrapeTargetsService = yield* ScrapeTargetsService
			const oauth = yield* PlanetScaleOAuthService
			const service = yield* PlanetScaleConnectionService
			const orgId = asOrgId("org_1")

			yield* storeGrant(orgId)
			yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
			const result = yield* service.disconnect(orgId)

			assert.isTrue(result.disconnected)
			const status = yield* service.getStatus(orgId)
			assert.isFalse(status.connected)
			assert.isFalse(status.pendingOrgSelection)
			assert.isFalse(yield* oauth.hasConnection(orgId))
			const list = yield* scrapeTargetsService.list(orgId)
			assert.strictEqual(list.targets.length, 0)
			assert.deepStrictEqual(yield* integrationSources(testDb), [])
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("events off deletes Maple's webhooks at PlanetScale and keeps the switch", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: Array<{ url: string; authorization: string | null }> = []
		const stub = stubPlanetScaleApi({ calls })

		return Effect.gen(function* () {
			const service = yield* PlanetScaleConnectionService
			const orgId = asOrgId("org_1")
			yield* storeGrant(orgId)
			yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
			yield* Effect.promise(async () => {
				await executeSql(
					testDb,
					"UPDATE oauth_connections SET scope = 'write_databases' WHERE org_id = $1",
					[orgId],
				)
				await executeSql(
					testDb,
					`INSERT INTO planetscale_databases (id, org_id, database_id, name, webhook_id, created_at, updated_at)
					 VALUES ('psdb-1', $1, 'db_1', 'shop', 'wh_1', now(), now())`,
					[orgId],
				)
			})

			const status = yield* service.setFeatures(
				orgId,
				new PlanetScaleFeaturesRequest({ eventsEnabled: false }),
			)
			assert.isFalse(status.eventsEnabled)
			assert.isTrue(status.metricsEnabled)
			assert.isTrue(Arr.some(calls, (call) => Str.includes("/databases/shop/webhooks/wh_1")(call.url)))
			const database = yield* Effect.promise(() =>
				queryFirstRow<{ webhook_id: string | null }>(
					testDb,
					"SELECT webhook_id FROM planetscale_databases WHERE id = 'psdb-1'",
				),
			)
			assert.isNull(database?.webhook_id)
			assert.isFalse((yield* service.getStatus(orgId)).eventsEnabled)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("setFeatures refuses an org with no PlanetScale connection", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubPlanetScaleApi()
		return Effect.gen(function* () {
			const service = yield* PlanetScaleConnectionService
			const error = yield* Effect.flip(
				service.setFeatures(
					asOrgId("org_1"),
					new PlanetScaleFeaturesRequest({ metricsEnabled: false }),
				),
			)
			assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsNotConnectedError")
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect("disconnect in the pending state drops the grant alone", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubPlanetScaleApi({
			organizations: [
				{ id: "psorg_1", name: "acme" },
				{ id: "psorg_2", name: "beta" },
			],
		})

		return Effect.gen(function* () {
			const oauth = yield* PlanetScaleOAuthService
			const service = yield* PlanetScaleConnectionService
			const orgId = asOrgId("org_1")

			yield* storeGrant(orgId)
			const result = yield* service.disconnect(orgId)

			assert.isTrue(result.disconnected)
			assert.isFalse(yield* oauth.hasConnection(orgId))
			const status = yield* service.getStatus(orgId)
			assert.isFalse(status.pendingOrgSelection)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect(
		"webhookConfig decrypts the minted secret once bound, and reports unconfigured otherwise",
		() => {
			const testDb = createTestDb(trackedDbs)
			const stub = stubPlanetScaleApi()

			return Effect.gen(function* () {
				const service = yield* PlanetScaleConnectionService
				const orgId = asOrgId("org_1")

				// No binding yet → nothing to expose (exercises the null-ciphertext branch).
				const before = yield* service.webhookConfig(orgId)
				assert.isFalse(before.configured)
				assert.isNull(before.path)
				assert.isNull(before.secret)

				yield* storeGrant(orgId)
				yield* service.finalizeOrgSelection(orgId, { organization: "acme" })

				// Bound → the secret decrypts (the only decrypt path for the webhook
				// secret) and the delivery path is exposed.
				const after = yield* service.webhookConfig(orgId)
				assert.isTrue(after.configured)
				assert.isNotNull(after.secret)
				assert.isAbove((after.secret ?? "").length, 0)
				assert.match(after.path ?? "", /^\/api\/integrations\/planetscale\/webhook\//)
			}).pipe(
				Effect.provideService(FetchHttpClient.Fetch, stub),
				Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
			)
		},
	)

	it.effect(
		"finalizeOrgSelection fires exactly one initial probe for a newly created managed target",
		() => {
			const testDb = createTestDb(trackedDbs)
			const calls: Array<{ url: string; authorization: string | null }> = []
			const metricsRequested = makeGate()
			const isMetrics = Str.includes("/v1/organizations/acme/metrics")
			const stub = stubPlanetScaleApi({
				calls,
				onRequest: (url) => {
					if (isMetrics(url)) metricsRequested.resolve()
				},
			})

			return Effect.gen(function* () {
				const service = yield* PlanetScaleConnectionService
				const orgId = asOrgId("org_1")

				yield* storeGrant(orgId)
				const status = yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
				assert.isNotNull(status.scrapeTarget)
				assert.isFalse(status.scrapeTarget?.enabled ?? true)

				yield* Effect.promise(() => metricsRequested.promise)

				const metricsCalls = Arr.filter(calls, (call) => isMetrics(call.url))
				assert.strictEqual(metricsCalls.length, 1)
				assert.strictEqual(metricsCalls[0]?.authorization, "Bearer ps-access-token")
			}).pipe(
				Effect.provideService(FetchHttpClient.Fetch, stub),
				Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
			)
		},
	)

	it.effect("disconnect cleans up planetscale_databases and planetscale_poll_state for the org", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubPlanetScaleApi()

		return Effect.gen(function* () {
			const service = yield* PlanetScaleConnectionService
			const orgId = asOrgId("org_1")

			yield* storeGrant(orgId)
			yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
			yield* Effect.promise(async () => {
				await executeSql(
					testDb,
					`INSERT INTO planetscale_databases (id, org_id, database_id, name, created_at, updated_at)
					 VALUES ('psdb-1', $1, 'db_1', 'shop', now(), now())`,
					[orgId],
				)
				await executeSql(
					testDb,
					`INSERT INTO planetscale_poll_state (id, org_id, dataset, database_id, created_at, updated_at)
					 VALUES ('pspoll-1', $1, 'inventory', '', now(), now())`,
					[orgId],
				)
			})

			const result = yield* service.disconnect(orgId)
			assert.isTrue(result.disconnected)

			const [dbCount, pollCount] = yield* Effect.promise(() =>
				Promise.all([
					queryFirstRow<{ count: number }>(
						testDb,
						"SELECT count(*)::int AS count FROM planetscale_databases WHERE org_id = $1",
						[orgId],
					),
					queryFirstRow<{ count: number }>(
						testDb,
						"SELECT count(*)::int AS count FROM planetscale_poll_state WHERE org_id = $1",
						[orgId],
					),
				]),
			)
			assert.strictEqual(dbCount?.count, 0)
			assert.strictEqual(pollCount?.count, 0)
		}).pipe(
			Effect.provideService(FetchHttpClient.Fetch, stub),
			Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
		)
	})

	it.effect(
		"finalizeOrgSelection trims organization before comparing so whitespace does not tear down same-org state",
		() => {
			const testDb = createTestDb(trackedDbs)
			const calls: Array<{ url: string; authorization: string | null }> = []
			const stub = stubPlanetScaleApi({ calls })

			return Effect.gen(function* () {
				const service = yield* PlanetScaleConnectionService
				const orgId = asOrgId("org_1")

				yield* storeGrant(orgId)
				yield* service.finalizeOrgSelection(orgId, { organization: "acme" })
				yield* Effect.promise(async () => {
					await executeSql(
						testDb,
						"UPDATE oauth_connections SET scope = 'write_databases' WHERE org_id = $1",
						[orgId],
					)
					await executeSql(
						testDb,
						`INSERT INTO planetscale_databases (id, org_id, database_id, name, webhook_id, created_at, updated_at)
						 VALUES ('psdb-1', $1, 'db_1', 'shop', 'wh_1', now(), now())`,
						[orgId],
					)
					await executeSql(
						testDb,
						`INSERT INTO planetscale_poll_state (id, org_id, dataset, database_id, created_at, updated_at)
						 VALUES ('pspoll-1', $1, 'inventory', '', now(), now())`,
						[orgId],
					)
				})
				calls.length = 0

				yield* service.finalizeOrgSelection(orgId, { organization: "  acme  " })

				assert.isFalse(Arr.some(calls, (call) => Str.includes("/webhooks/")(call.url)))
				const [dbRow, pollCount] = yield* Effect.promise(() =>
					Promise.all([
						queryFirstRow<{ deleted_at: Date | null; webhook_id: string | null }>(
							testDb,
							"SELECT deleted_at, webhook_id FROM planetscale_databases WHERE id = 'psdb-1'",
						),
						queryFirstRow<{ count: number }>(
							testDb,
							"SELECT count(*)::int AS count FROM planetscale_poll_state WHERE org_id = $1",
							[orgId],
						),
					]),
				)
				assert.isNull(dbRow?.deleted_at)
				assert.strictEqual(dbRow?.webhook_id, "wh_1")
				assert.strictEqual(pollCount?.count, 1)
			}).pipe(
				Effect.provideService(FetchHttpClient.Fetch, stub),
				Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
			)
		},
	)

	it.effect(
		"finalizeOrgSelection leaves old org webhooks, databases, and poll state intact when branch validation fails",
		() => {
			const testDb = createTestDb(trackedDbs)
			const calls: Array<{ url: string; authorization: string | null }> = []
			const stub = stubPlanetScaleApi({
				calls,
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
				yield* Effect.promise(async () => {
					await executeSql(
						testDb,
						"UPDATE oauth_connections SET scope = 'write_databases' WHERE org_id = $1",
						[orgId],
					)
					await executeSql(
						testDb,
						`INSERT INTO planetscale_databases (id, org_id, database_id, name, webhook_id, created_at, updated_at)
						 VALUES ('psdb-1', $1, 'db_1', 'shop', 'wh_1', now(), now())`,
						[orgId],
					)
					await executeSql(
						testDb,
						`INSERT INTO planetscale_poll_state (id, org_id, dataset, database_id, created_at, updated_at)
						 VALUES ('pspoll-1', $1, 'inventory', '', now(), now())`,
						[orgId],
					)
				})
				calls.length = 0

				// Exceeds MAX_BRANCH_PATTERN_LENGTH (200) so scrapeTargetsService rejects the rebind.
				const error = yield* service
					.finalizeOrgSelection(orgId, {
						organization: "beta",
						includeBranches: [Str.repeat(201)("a")],
					})
					.pipe(Effect.flip)
				assert.strictEqual(error._tag, "@maple/http/errors/ScrapeTargetValidationError")

				// Old org's webhooks, databases, and poll state must be untouched.
				assert.isFalse(Arr.some(calls, (call) => Str.includes("/webhooks/")(call.url)))
				const [dbRow, pollCount, status] = yield* Effect.all([
					Effect.promise(() =>
						queryFirstRow<{ deleted_at: Date | null; webhook_id: string | null }>(
							testDb,
							"SELECT deleted_at, webhook_id FROM planetscale_databases WHERE id = 'psdb-1'",
						),
					),
					Effect.promise(() =>
						queryFirstRow<{ count: number }>(
							testDb,
							"SELECT count(*)::int AS count FROM planetscale_poll_state WHERE org_id = $1",
							[orgId],
						),
					),
					service.getStatus(orgId),
				])
				assert.strictEqual(status.organization, "acme")
				assert.isNull(dbRow?.deleted_at)
				assert.strictEqual(dbRow?.webhook_id, "wh_1")
				assert.strictEqual(pollCount?.count, 1)
			}).pipe(
				Effect.provideService(FetchHttpClient.Fetch, stub),
				Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, stub)]),
			)
		},
	)
})
