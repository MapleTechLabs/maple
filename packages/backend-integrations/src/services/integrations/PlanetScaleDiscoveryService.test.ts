import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest"
import { SupabaseOAuthService } from "@maple/backend-integrations/oauth/SupabaseOAuthService"
import {
	Cause,
	ConfigProvider,
	Deferred,
	Effect,
	Exit,
	Fiber,
	Layer,
	Schema,
	Array as Arr,
	String as Str,
	Option,
} from "effect"

import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http"
import { CreateScrapeTargetRequest, OrgId, UserId } from "@maple/domain/http"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { makeGate } from "@maple/backend-testing/gate"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { PlanetScaleDiscoveryCache, PlanetScaleDiscoveryService } from "./PlanetScaleDiscoveryService"
import { PlanetScaleOAuthService } from "@maple/backend-integrations/oauth/PlanetScaleOAuthService"
import { ScrapeTargetsService } from "./ScrapeTargetsService"
import { ScrapeTargetRuntimeService } from "./ScrapeTargetRuntimeService"
import { IntegrationCostLifecycle } from "./integration-lifecycle-hooks"

const trackedDbs: TestDb[] = []
const originalFetch = globalThis.fetch

// Keep vendor traffic local even when a test does not provide a custom response.
beforeEach(() => {
	globalThis.fetch = async () => new Response("ok", { status: 200 })
})

afterEach(async () => {
	globalThis.fetch = originalFetch
	await cleanupTestDbs(trackedDbs)
})

const makeConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			MCP_PORT: "3473",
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

// Management and discovery must share the same cache instance.
// `fetchStub` (when given) is provided as the FetchHttpClient.Fetch reference at
// layer scope so it also reaches the OAuth service's layer-built client.
const makeLayer = (testDb: TestDb, fetchStub?: typeof globalThis.fetch) => {
	const oauthLive = PlanetScaleOAuthService.layer
	const discoveryLive = PlanetScaleDiscoveryService.layer
	const composed = Layer.mergeAll(
		discoveryLive,
		ScrapeTargetsService.layer,
		Layer.effect(ScrapeTargetRuntimeService, ScrapeTargetRuntimeService.make).pipe(
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(Layer.mergeAll(oauthLive, SupabaseOAuthService.layer)),
		),
		oauthLive,
	).pipe(
		Layer.provide(testDb.layer),
		Layer.provide(IntegrationCostLifecycle.noop),
		Layer.provide(EnvTestLive),
		Layer.provide(makeConfig()),
	)
	return fetchStub ? Layer.mergeAll(composed, Layer.succeed(FetchHttpClient.Fetch, fetchStub)) : composed
}

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)

const SD_PAYLOAD = [
	{
		targets: ["branch-1.metrics.psdb.cloud:443"],
		labels: {
			__metrics_path__: "/metrics",
			planetscale_database_branch_id: "branch-1",
			planetscale_database: "mydb",
		},
	},
	{
		targets: ["branch-2.metrics.psdb.cloud:443"],
		labels: {
			planetscale_database_branch_id: "branch-2",
			planetscale_database: "mydb",
		},
	},
	{
		// SSRF guard: a discovered link-local target must be dropped.
		targets: ["169.254.169.254:80"],
		labels: { planetscale_database_branch_id: "evil" },
	},
]

interface RecordedRequest {
	readonly url: string
	readonly authorization: string | null
}

const stubFetch =
	(recorded: Array<RecordedRequest>, respond: () => Response): typeof fetch =>
	async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
		recorded.push({ url, authorization: headers.get("authorization") })
		return respond()
	}

const createPlanetScaleTargetRow = (
	organization: string,
	branchFilters?: { includeBranches?: string[]; excludeBranches?: string[] },
) =>
	Effect.gen(function* () {
		const service = yield* ScrapeTargetsService
		const runtime = yield* ScrapeTargetRuntimeService
		const created = yield* service.create(
			asOrgId("org_1"),
			new CreateScrapeTargetRequest({
				name: "PlanetScale Prod",
				targetType: "planetscale",
				organization,
				authCredentials: JSON.stringify({ tokenId: "tok_id", tokenSecret: "tok_secret" }),
				...(branchFilters?.includeBranches
					? { includeBranches: branchFilters.includeBranches }
					: undefined),
				...(branchFilters?.excludeBranches
					? { excludeBranches: branchFilters.excludeBranches }
					: undefined),
			}),
		)
		const rows = yield* runtime.listAllEnabled()
		const row = Arr.findFirst(rows, (candidate) => candidate.id === created.id)
		if (Option.isNone(row)) return yield* Effect.die("created row not found")
		return row.value
	})

describe("PlanetScaleDiscoveryService", () => {
	it.effect("discovers sub-targets with the token auth scheme and strips meta labels", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded: Array<RecordedRequest> = []
		return Effect.gen(function* () {
			const discovery = yield* PlanetScaleDiscoveryService
			const row = yield* createPlanetScaleTargetRow("my-org")

			const entries = yield* discovery.discover(row).pipe(
				Effect.provideService(
					FetchHttpClient.Fetch,
					stubFetch(recorded, () => Response.json(SD_PAYLOAD)),
				),
			)

			assert.strictEqual(
				recorded[0]?.url,
				"https://api.planetscale.com/v1/organizations/my-org/metrics",
			)
			assert.strictEqual(recorded[0]?.authorization, "token tok_id:tok_secret")

			// The 169.254.* target is dropped by the SSRF guard.
			assert.deepStrictEqual(
				Arr.map(entries, (entry) => entry.subTargetKey),
				["branch-1", "branch-2"],
			)
			assert.strictEqual(entries[0]?.url, "https://branch-1.metrics.psdb.cloud:443/metrics")
			assert.strictEqual(entries[1]?.url, "https://branch-2.metrics.psdb.cloud:443/metrics")
			// `__`-prefixed Prometheus meta labels are stripped; SD labels survive.
			assert.deepStrictEqual(entries[0]?.labels, {
				planetscale_database_branch_id: "branch-1",
				planetscale_database: "mydb",
			})
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("maps a rejected service token to ScrapeTargetAuthError when no cache exists", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const discovery = yield* PlanetScaleDiscoveryService
			const row = yield* createPlanetScaleTargetRow("my-org")

			const error = yield* discovery.discover(row).pipe(
				Effect.provideService(
					FetchHttpClient.Fetch,
					stubFetch([], () => new Response("unauthorized", { status: 401 })),
				),
				Effect.flip,
			)

			// Credential rejection is an auth failure (502 taxonomy), not the
			// persistence 503 — the reason keys the UI's remediation copy.
			assert.strictEqual(error._tag, "@maple/http/errors/ScrapeTargetAuthError")
			if (error._tag === "@maple/http/errors/ScrapeTargetAuthError") {
				assert.strictEqual(error.reason, "config")
			}
			assert.include(error.message, "read_metrics_endpoints")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("preserves a missing managed OAuth grant as IntegrationsNotConnectedError", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const targets = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const discovery = yield* PlanetScaleDiscoveryService
			const created = yield* targets.create(
				asOrgId("org_1"),
				new CreateScrapeTargetRequest({
					name: "Managed PlanetScale",
					targetType: "planetscale",
					organization: "my-org",
					authType: "planetscale_oauth",
				}),
			)
			const rows = yield* runtime.listAllEnabled()
			const found = Arr.findFirst(rows, (candidate) => candidate.id === created.id)
			if (Option.isNone(found)) return yield* Effect.die("created row not found")
			const row = found.value

			const error = yield* discovery.discover(row).pipe(Effect.flip)
			assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsNotConnectedError")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("maps a non-auth upstream failure to ScrapeTargetUpstreamError with the status", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const discovery = yield* PlanetScaleDiscoveryService
			const row = yield* createPlanetScaleTargetRow("my-org")

			const error = yield* discovery.discover(row).pipe(
				Effect.provideService(
					FetchHttpClient.Fetch,
					stubFetch([], () => new Response("boom", { status: 500 })),
				),
				Effect.flip,
			)

			// A provider 5xx is an upstream failure (502 taxonomy), NOT our-DB
			// persistence (503) — the class carries the status so downstream never
			// has to regex it back out of the message.
			assert.strictEqual(error._tag, "@maple/http/errors/ScrapeTargetUpstreamError")
			if (error._tag === "@maple/http/errors/ScrapeTargetUpstreamError") {
				assert.strictEqual(error.status, 500)
			}
			assert.include(error.message, "HTTP 500")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("collapses concurrent TTL-miss refreshes into a single SD fetch", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded: Array<RecordedRequest> = []
		return Effect.gen(function* () {
			const discovery = yield* PlanetScaleDiscoveryService
			const row = yield* createPlanetScaleTargetRow("my-org")
			const fetchStub = stubFetch(recorded, () => Response.json(SD_PAYLOAD))

			// N per-branch scrapes miss the cold cache together — without the
			// in-flight collapse each would issue its own fetch against
			// PlanetScale's rate-limited SD endpoint.
			const [first, second, third] = yield* Effect.all(
				[discovery.discover(row), discovery.discover(row), discovery.discover(row)],
				{ concurrency: "unbounded" },
			).pipe(Effect.provideService(FetchHttpClient.Fetch, fetchStub))

			assert.strictEqual(recorded.length, 1)
			assert.deepStrictEqual(
				Arr.map(first ?? [], (entry) => entry.subTargetKey),
				["branch-1", "branch-2"],
			)
			assert.deepStrictEqual(second, first)
			assert.deepStrictEqual(third, first)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("a managed planetscale_oauth row discovers with the grant's Bearer token", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded: Array<RecordedRequest> = []
		// One stub serves the OAuth token exchange, the org probes, and the SD call.
		const stub: typeof fetch = async (input, init) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
			const headers = new Headers(
				init?.headers ?? (input instanceof Request ? input.headers : undefined),
			)
			recorded.push({ url, authorization: headers.get("authorization") })
			if (Str.includes("/oauth/token")(url)) {
				return Response.json({
					access_token: "ps-access-token",
					refresh_token: "ps-refresh-token",
					token_type: "Bearer",
					expires_in: 3600,
				})
			}
			if (Str.includes("/v1/user")(url)) {
				return Response.json({ id: "psuser_1" })
			}
			if (/\/v1\/organizations\?/.test(url)) {
				return Response.json({ data: [{ id: "psorg_1", name: "my-org" }] })
			}
			return Response.json(SD_PAYLOAD)
		}
		return Effect.gen(function* () {
			const oauth = yield* PlanetScaleOAuthService
			const targets = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const discovery = yield* PlanetScaleDiscoveryService

			// Store a grant for the org, then create a managed (credential-less) row.
			const { state } = yield* oauth.startConnect(asOrgId("org_1"), asUserId("user_1"), {
				callbackUrl: "https://api.example.com/api/integrations/planetscale/callback",
			})
			yield* oauth.completeConnect("auth-code", state, {
				orgId: asOrgId("org_1"),
				userId: asUserId("user_1"),
			})
			const created = yield* targets.create(
				asOrgId("org_1"),
				new CreateScrapeTargetRequest({
					name: "Managed PlanetScale",
					targetType: "planetscale",
					organization: "my-org",
					authType: "planetscale_oauth",
				}),
			)
			const rows = yield* runtime.listAllEnabled()
			const found = Arr.findFirst(rows, (candidate) => candidate.id === created.id)
			if (Option.isNone(found)) return yield* Effect.die("created row not found")
			const row = found.value

			const entries = yield* discovery.discover(row)

			const sdCall = Option.getOrThrow(
				Arr.findFirst(recorded, (call) => Str.includes("/my-org/metrics")(call.url)),
			)
			assert.strictEqual(sdCall.authorization, "Bearer ps-access-token")
			assert.deepStrictEqual(
				Arr.map(entries, (entry) => entry.subTargetKey),
				["branch-1", "branch-2"],
			)
		}).pipe(Effect.provideService(FetchHttpClient.Fetch, stub), Effect.provide(makeLayer(testDb, stub)))
	})

	it.effect("skips a revoked grant, even with fresh cached targets, and resumes after a reconnect", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded: Array<string> = []
		const stub: typeof fetch = async (input) => {
			const url =
				typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
			recorded.push(url)
			if (Str.includes("/oauth/token")(url)) {
				return Response.json({
					access_token: "ps-access-token",
					refresh_token: "ps-refresh-token",
					token_type: "Bearer",
					expires_in: 3600,
				})
			}
			if (Str.includes("/v1/user")(url)) return Response.json({ id: "psuser_1" })
			if (/\/v1\/organizations\?/.test(url)) {
				return Response.json({ data: [{ id: "psorg_1", name: "my-org" }] })
			}
			return Response.json(SD_PAYLOAD)
		}
		return Effect.gen(function* () {
			const oauth = yield* PlanetScaleOAuthService
			const targets = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const discovery = yield* PlanetScaleDiscoveryService
			const connect = Effect.gen(function* () {
				const { state } = yield* oauth.startConnect(asOrgId("org_1"), asUserId("user_1"), {
					callbackUrl: "https://api.example.com/api/integrations/planetscale/callback",
				})
				yield* oauth.completeConnect("auth-code", state, {
					orgId: asOrgId("org_1"),
					userId: asUserId("user_1"),
				})
			})
			yield* connect
			const created = yield* targets.create(
				asOrgId("org_1"),
				new CreateScrapeTargetRequest({
					name: "Managed PlanetScale",
					targetType: "planetscale",
					organization: "my-org",
					authType: "planetscale_oauth",
				}),
			)
			const found = Arr.findFirst(
				yield* runtime.listAllEnabled(),
				(candidate) => candidate.id === created.id,
			)
			if (Option.isNone(found)) return yield* Effect.die("created row not found")
			const row = found.value

			// Discovered before the revoke, so a fresh cache entry holds the signed URLs.
			assert.strictEqual((yield* discovery.discover(row)).length, 2)
			const grant = yield* oauth.grantStatus(asOrgId("org_1"))
			yield* oauth.markRevoked(asOrgId("org_1"), grant.updatedAt ?? 0)
			const isSdCall = (url: string) => Str.includes("/my-org/metrics")(url)
			recorded.length = 0
			assert.deepStrictEqual(yield* discovery.discover(row), [])
			assert.isFalse(Arr.some(recorded, isSdCall))

			yield* connect
			const entries = yield* discovery.discover(row)
			assert.deepStrictEqual(
				Arr.map(entries, (entry) => entry.subTargetKey),
				["branch-1", "branch-2"],
			)
		}).pipe(Effect.provideService(FetchHttpClient.Fetch, stub), Effect.provide(makeLayer(testDb, stub)))
	})

	it.effect("invalidate drops the cache so the next discover refetches", () => {
		const testDb = createTestDb(trackedDbs)
		const recorded: Array<RecordedRequest> = []
		return Effect.gen(function* () {
			const discovery = yield* PlanetScaleDiscoveryService
			const row = yield* createPlanetScaleTargetRow("my-org")
			const fetchStub = stubFetch(recorded, () => Response.json(SD_PAYLOAD))

			yield* discovery.discover(row).pipe(Effect.provideService(FetchHttpClient.Fetch, fetchStub))
			yield* discovery.invalidate(row.id)
			yield* discovery.discover(row).pipe(Effect.provideService(FetchHttpClient.Fetch, fetchStub))
			assert.strictEqual(recorded.length, 2)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("a defect in the single-flight leader settles concurrent awaiters instead of hanging", () => {
		const testDb = createTestDb(trackedDbs)
		let calls = 0
		return Effect.gen(function* () {
			const started = yield* Deferred.make<void>()
			const release = yield* Deferred.make<void>()
			const flakyClient = HttpClient.make((request) =>
				Effect.gen(function* () {
					calls += 1
					if (calls === 1) {
						yield* Deferred.succeed(started, undefined)
						yield* Deferred.await(release)
						return yield* Effect.die("unexpected http defect")
					}
					return HttpClientResponse.fromWeb(request, Response.json(SD_PAYLOAD))
				}),
			)
			const oauthLive = PlanetScaleOAuthService.layer
			const discoveryLayer = Layer.effect(
				PlanetScaleDiscoveryService,
				PlanetScaleDiscoveryService.make,
			).pipe(
				Layer.provide(PlanetScaleDiscoveryCache.layer),
				Layer.provide(Layer.succeed(HttpClient.HttpClient, flakyClient)),
				Layer.provide(oauthLive),
			)
			const layer = Layer.mergeAll(
				discoveryLayer,
				ScrapeTargetsService.layer,
				Layer.effect(ScrapeTargetRuntimeService, ScrapeTargetRuntimeService.make).pipe(
					Layer.provide(FetchHttpClient.layer),
					Layer.provide(Layer.mergeAll(oauthLive, SupabaseOAuthService.layer)),
				),
				oauthLive,
			).pipe(
				Layer.provide(testDb.layer),
				Layer.provide(IntegrationCostLifecycle.noop),
				Layer.provide(EnvTestLive),
				Layer.provide(makeConfig()),
			)

			yield* Effect.gen(function* () {
				const discovery = yield* PlanetScaleDiscoveryService
				const row = yield* createPlanetScaleTargetRow("my-org")

				const leader = yield* Effect.forkChild(Effect.exit(discovery.discover(row)), {
					startImmediately: true,
				})
				yield* Deferred.await(started)
				const waiter = yield* Effect.forkChild(Effect.exit(discovery.discover(row)), {
					startImmediately: true,
				})
				yield* Effect.yieldNow
				yield* Deferred.succeed(release, undefined)

				const [leaderExit, waiterExit] = yield* Effect.all([Fiber.join(leader), Fiber.join(waiter)])
				assert.isTrue(Exit.isFailure(leaderExit) && Cause.hasDies(leaderExit.cause))
				assert.isTrue(Exit.isFailure(waiterExit) && Cause.hasDies(waiterExit.cause))

				// In-flight was cleaned up so the next discover succeeds cleanly.
				const recovered = yield* discovery.discover(row)
				assert.strictEqual(calls, 2)
				assert.deepStrictEqual(
					Arr.map(recovered, (entry) => entry.subTargetKey),
					["branch-1", "branch-2"],
				)
			}).pipe(Effect.provide(layer))
		})
	})

	it.effect(
		"invalidate mid-flight prevents stale refresh from poisoning cache or breaking successor dedup",
		() => {
			const testDb = createTestDb(trackedDbs)
			const firstStarted = makeGate()
			const releaseFirst = makeGate()
			const secondStarted = makeGate()
			const releaseSecond = makeGate()
			let callCount = 0
			const fetchStub: typeof fetch = async () => {
				callCount += 1
				const current = callCount
				if (current === 1) {
					firstStarted.resolve()
					await releaseFirst.promise
					return Response.json([
						{
							targets: ["old.metrics.psdb.cloud:443"],
							labels: { planetscale_database_branch_id: "branch-old" },
						},
					])
				}
				secondStarted.resolve()
				await releaseSecond.promise
				return Response.json([
					{
						targets: ["new.metrics.psdb.cloud:443"],
						labels: { planetscale_database_branch_id: "branch-new" },
					},
				])
			}
			return Effect.gen(function* () {
				const discovery = yield* PlanetScaleDiscoveryService
				const row = yield* createPlanetScaleTargetRow("my-org")

				// Start stale refresh 1 and wait until it is in flight.
				const staleFiber = yield* Effect.forkChild(
					discovery.discover(row).pipe(Effect.provideService(FetchHttpClient.Fetch, fetchStub)),
					{ startImmediately: true },
				)
				yield* Effect.promise(() => firstStarted.promise)

				// Invalidate while refresh 1 is still in flight.
				yield* discovery.invalidate(row.id)

				// Start refresh 2 (post-invalidate); it must issue a new fetch rather than joining refresh 1.
				const freshFiber = yield* Effect.forkChild(
					discovery.discover(row).pipe(Effect.provideService(FetchHttpClient.Fetch, fetchStub)),
					{ startImmediately: true },
				)
				yield* Effect.promise(() => secondStarted.promise)
				assert.strictEqual(callCount, 2)

				// Complete stale refresh 1 BEFORE refresh 2 finishes.
				releaseFirst.resolve()
				const staleResult = yield* Fiber.join(staleFiber)
				assert.deepStrictEqual(
					Arr.map(staleResult, (e) => e.subTargetKey),
					["branch-old"],
				)

				// Stale refresh 1 must NOT have poisoned cache or removed refresh 2 from inFlight:
				// a third discover joins refresh 2 (no 3rd fetch).
				const joinedFiber = yield* Effect.forkChild(
					discovery.discover(row).pipe(Effect.provideService(FetchHttpClient.Fetch, fetchStub)),
					{ startImmediately: true },
				)
				yield* Effect.yieldNow
				assert.strictEqual(callCount, 2)

				releaseSecond.resolve()
				const [freshResult, joinedResult] = yield* Effect.all([
					Fiber.join(freshFiber),
					Fiber.join(joinedFiber),
				])
				assert.deepStrictEqual(
					Arr.map(freshResult, (e) => e.subTargetKey),
					["branch-new"],
				)
				assert.deepStrictEqual(joinedResult, freshResult)

				// Subsequent discover serves the fresh cache entry without another fetch.
				const cachedResult = yield* discovery
					.discover(row)
					.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchStub))
				assert.strictEqual(callCount, 2)
				assert.deepStrictEqual(
					Arr.map(cachedResult, (e) => e.subTargetKey),
					["branch-new"],
				)
			}).pipe(Effect.provide(makeLayer(testDb)))
		},
	)
})
