import { FetchHttpClient } from "effect/http"
import { makeGate } from "@maple/backend-testing/gate"
import { nth } from "@maple/backend-testing/nth"
import { SupabaseOAuthService } from "@maple/backend-integrations/oauth/SupabaseOAuthService"
import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest"
import {
	Array as Arr,
	ConfigProvider,
	DateTime,
	Deferred,
	Effect,
	Exit,
	Fiber,
	Layer,
	Logger,
	Option,
	References,
	Schema,
	Scope,
} from "effect"
import { TestClock } from "effect/testing"
import {
	CreateScrapeTargetRequest,
	OrgId,
	ScrapeIntervalSeconds,
	UpdateScrapeTargetRequest,
} from "@maple/domain/http"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { runScrapeCheckRetention } from "@maple/backend-integrations/scrape-check-retention"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend-testing/test-pglite"
import { PlanetScaleDiscoveryCache } from "./PlanetScaleDiscoveryService"
import { PlanetScaleOAuthService } from "@maple/backend-integrations/oauth/PlanetScaleOAuthService"
import { MAX_SCRAPE_TARGETS_PER_ORG, ScrapeTargetsService } from "./ScrapeTargetsService"
import {
	ScrapeTargetRuntimeService,
	createAndProbeScrapeTarget,
	summarizeScrapeResults,
} from "./ScrapeTargetRuntimeService"
import { IntegrationCostLifecycle } from "./integration-lifecycle-hooks"

const trackedDbs: TestDb[] = []
const originalFetch = globalThis.fetch

// Keep probe traffic local unless a test supplies its own fetch implementation.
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
		}),
	)

const makeLayer = (testDb: TestDb) => {
	const oauthLive = PlanetScaleOAuthService.layer
	const targetsLive = ScrapeTargetsService.layer
	const runtimeLive = Layer.effect(ScrapeTargetRuntimeService, ScrapeTargetRuntimeService.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(Layer.mergeAll(oauthLive, SupabaseOAuthService.layer)),
	)
	return Layer.mergeAll(targetsLive, runtimeLive).pipe(
		Layer.provide(testDb.layer),
		Layer.provide(IntegrationCostLifecycle.noop),
		Layer.provide(EnvTestLive),
		Layer.provide(makeConfig()),
	)
}

/** Management-only layer: zero provider OAuth services and zero HTTP probe clients. */
const makeManagementOnlyLayer = (testDb: TestDb, invalidated: Array<string>) => {
	const observedCache = Layer.effect(
		PlanetScaleDiscoveryCache,
		Effect.gen(function* () {
			const cache = yield* PlanetScaleDiscoveryCache.make
			return {
				...cache,
				invalidate: (id: string) =>
					cache.invalidate(id).pipe(Effect.tap(() => Effect.sync(() => void invalidated.push(id)))),
			}
		}),
	)
	return Layer.effect(ScrapeTargetsService, ScrapeTargetsService.make).pipe(
		Layer.provide(observedCache),
		Layer.provide(testDb.layer),
		Layer.provide(IntegrationCostLifecycle.noop),
		Layer.provide(EnvTestLive),
		Layer.provide(makeConfig()),
	)
}

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asScrapeIntervalSeconds = Schema.decodeUnknownSync(ScrapeIntervalSeconds)

describe("ScrapeTargetsService", () => {
	it.effect("authHeaders decrypts a stored bearer credential into an Authorization header", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const target = yield* service.create(
				asOrgId("org_1"),
				new CreateScrapeTargetRequest({
					name: "Node Exporter",
					url: "https://metrics.example.com/metrics",
					scrapeIntervalSeconds: asScrapeIntervalSeconds(15),
					authType: "bearer",
					authCredentials: JSON.stringify({ token: "stored-token" }),
				}),
			)
			const row = Option.getOrThrow(
				Arr.findFirst(yield* runtime.listAllEnabled(), (candidate) => candidate.id === target.id),
			)

			const headers = yield* runtime.authHeaders(row)
			assert.deepStrictEqual(headers, { Authorization: "Bearer stored-token" })
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("refuses an org's target past the per-org limit, and no other org's", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const create = (orgId: string, name: string) =>
				service.create(
					asOrgId(orgId),
					new CreateScrapeTargetRequest({
						name,
						url: `https://${name}.example.com/metrics`,
						// Disabled targets count too, or create-disabled-then-enable would skip the limit.
						enabled: false,
					}),
				)
			const full = yield* Effect.forEach(Arr.range(1, MAX_SCRAPE_TARGETS_PER_ORG), (n) =>
				create("org_full", `node-${n}`),
			)

			const refused = yield* create("org_full", "one-more").pipe(Effect.flip)
			assert.strictEqual(refused._tag, "@maple/http/errors/ScrapeTargetLimitReachedError")
			assert.include(refused.message, `${MAX_SCRAPE_TARGETS_PER_ORG} scrape targets`)

			yield* create("org_other", "node")
			yield* service.delete(asOrgId("org_full"), full[0].id)
			yield* create("org_full", "replacement")

			// Integration-owned rows are bounded by their integration: not counted, not refused.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"UPDATE scrape_targets SET managed_by = 'planetscale:conn_1' WHERE id = $1",
					[nth(full, 1).id],
				),
			)
			yield* create("org_full", "after-managed")
			yield* service.create(
				asOrgId("org_full"),
				new CreateScrapeTargetRequest({
					name: "PlanetScale (acme)",
					targetType: "planetscale",
					organization: "acme",
					authType: "planetscale_oauth",
					enabled: false,
				}),
				{ allowManaged: true },
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("listAllEnabled lists a target whose stored labels are malformed, labels as stored", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const target = yield* service.create(
				asOrgId("org_1"),
				new CreateScrapeTargetRequest({
					name: "Node Exporter",
					url: "https://metrics.example.com/metrics",
					scrapeIntervalSeconds: asScrapeIntervalSeconds(15),
				}),
			)
			yield* Effect.promise(() =>
				executeSql(testDb, "UPDATE scrape_targets SET labels_json = $1::jsonb WHERE id = $2", [
					JSON.stringify({ team: 7 }),
					target.id,
				]),
			)
			const rows = yield* runtime.listAllEnabled()
			assert.deepStrictEqual(
				Arr.map(rows, (row) => [row.id, row.labelsJson]),
				[[target.id, { team: 7 }]],
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("creates a PlanetScale target with a derived discovery URL and forced token auth", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const target = yield* service.create(
				asOrgId("org_1"),
				new CreateScrapeTargetRequest({
					name: "PlanetScale Prod",
					targetType: "planetscale",
					organization: "my-org",
					authCredentials: JSON.stringify({ tokenId: "tok_id", tokenSecret: "tok_secret" }),
				}),
			)

			assert.strictEqual(target.targetType, "planetscale")
			assert.strictEqual(target.organization, "my-org")
			assert.strictEqual(target.url, "https://api.planetscale.com/v1/organizations/my-org/metrics")
			assert.strictEqual(target.authType, "token")
			assert.isTrue(target.hasCredentials)
			// PlanetScale's documented default scrape interval.
			assert.strictEqual(target.scrapeIntervalSeconds, 30)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("rejects invalid PlanetScale create requests", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const orgId = asOrgId("org_1")

			const missingOrg = yield* service
				.create(
					orgId,
					new CreateScrapeTargetRequest({
						name: "PS",
						targetType: "planetscale",
						authCredentials: JSON.stringify({ tokenId: "a", tokenSecret: "b" }),
					}),
				)
				.pipe(Effect.flip)
			assert.include(missingOrg.message, "organization is required")

			const withUrl = yield* service
				.create(
					orgId,
					new CreateScrapeTargetRequest({
						name: "PS",
						targetType: "planetscale",
						organization: "my-org",
						url: "https://example.com/metrics",
						authCredentials: JSON.stringify({ tokenId: "a", tokenSecret: "b" }),
					}),
				)
				.pipe(Effect.flip)
			assert.include(withUrl.message, "do not provide a url")

			const badCredentials = yield* service
				.create(
					orgId,
					new CreateScrapeTargetRequest({
						name: "PS",
						targetType: "planetscale",
						organization: "my-org",
						authCredentials: JSON.stringify({ token: "not-a-service-token" }),
					}),
				)
				.pipe(Effect.flip)
			assert.include(badCredentials.message, "tokenId")

			const missingUrl = yield* service
				.create(orgId, new CreateScrapeTargetRequest({ name: "Prom" }))
				.pipe(Effect.flip)
			assert.include(missingUrl.message, "url is required")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("prefixes sub-target failures with the branch key in lastScrapeError", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const orgId = asOrgId("org_1")
			const target = yield* service.create(
				orgId,
				new CreateScrapeTargetRequest({
					name: "PlanetScale Prod",
					targetType: "planetscale",
					organization: "my-org",
					authCredentials: JSON.stringify({ tokenId: "a", tokenSecret: "b" }),
				}),
			)

			yield* runtime.recordScrapeResults([
				{
					targetId: target.id,
					scrapedAt: 1750000000000,
					error: "HTTP 503",
					subTargetKey: "branch-1",
				},
			])
			const failed = yield* service.get(orgId, target.id)
			assert.strictEqual(failed.lastScrapeError, "[branch:branch-1] HTTP 503")

			// Any branch success clears the rollup error.
			yield* runtime.recordScrapeResults([
				{ targetId: target.id, scrapedAt: 1750000015000, error: null, subTargetKey: "branch-2" },
			])
			const recovered = yield* service.get(orgId, target.id)
			assert.isNull(recovered.lastScrapeError)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("a manual probe asks as the scraper does, and says when nothing answered in time", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const orgId = asOrgId("org_1")
			const target = yield* service.create(
				orgId,
				new CreateScrapeTargetRequest({
					name: "Slow Exporter",
					url: "https://metrics.example.com/metrics",
				}),
			)

			const started = makeGate()
			let userAgent: string | null = null
			const silentFetch = ((_url, init) => {
				userAgent = new Headers(init?.headers).get("user-agent")
				started.resolve()
				return new Promise<Response>(() => {})
			}) as typeof fetch

			const fiber = yield* Effect.forkChild(
				runtime
					.probe(orgId, target.id)
					.pipe(Effect.provideService(FetchHttpClient.Fetch, silentFetch)),
				{ startImmediately: true },
			)
			yield* Effect.promise(() => started.promise)
			yield* TestClock.adjust("10 seconds")
			const probed = yield* Fiber.join(fiber)

			assert.strictEqual(userAgent, "maple-prometheus-scraper")
			assert.isFalse(probed.success)
			assert.strictEqual(probed.lastScrapeError, "No answer within 10 seconds")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("a manual probe fails a web page and passes an exposition with nothing to report", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const orgId = asOrgId("org_1")
			const target = yield* service.create(
				orgId,
				new CreateScrapeTargetRequest({
					name: "Idle Exporter",
					url: "https://metrics.example.com/metrics",
				}),
			)
			const probeOf = (body: string) =>
				runtime
					.probe(orgId, target.id)
					.pipe(Effect.provideService(FetchHttpClient.Fetch, async () => new Response(body)))

			const page = yield* probeOf("<!doctype html>\n<title>Sign in</title>\n")
			assert.strictEqual(page.lastScrapeError, "Response contained no Prometheus metrics")
			const idle = yield* probeOf("# TYPE up gauge\n")
			assert.isTrue(idle.success)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("manual probes persist safe upstream messages without stack traces", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const orgId = asOrgId("org_1")
			const target = yield* service.create(
				orgId,
				new CreateScrapeTargetRequest({
					name: "Node Exporter",
					url: "https://metrics.example.com/metrics",
					scrapeIntervalSeconds: asScrapeIntervalSeconds(15),
				}),
			)

			const fetchStub = (async () => {
				throw new Error("socket exploded")
			}) as typeof fetch

			const probed = yield* runtime
				.probe(orgId, target.id)
				.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchStub))
			assert.isFalse(probed.success)
			assert.strictEqual(probed.lastScrapeError, "socket exploded")
			assert.notInclude(probed.lastScrapeError ?? "", "ScrapeTargetsService.ts")
			assert.notInclude(probed.lastScrapeError ?? "", "ScrapeTargetRuntimeService.ts")

			const checks = yield* service.listChecks(orgId, target.id, {})
			assert.lengthOf(checks, 0)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("recording results no longer prunes — retention is the cron's job", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const orgId = asOrgId("org_1")
			const target = yield* service.create(
				orgId,
				new CreateScrapeTargetRequest({
					name: "Node Exporter",
					url: "https://metrics.example.com/metrics",
					scrapeIntervalSeconds: asScrapeIntervalSeconds(15),
				}),
			)

			const now = 1750000000000
			yield* TestClock.setTime(now)
			yield* runtime.recordScrapeResults([
				{ targetId: target.id, scrapedAt: now - 25 * 60 * 60 * 1000, error: null },
				{ targetId: target.id, scrapedAt: now - 60 * 60 * 1000, error: null },
			])

			// The write path is now pure: both rows land, including the expired one.
			const checks = yield* service.listChecks(orgId, target.id, {})
			assert.lengthOf(checks, 2)

			// …and the cron reclaims the expired row.
			yield* runScrapeCheckRetention
			const pruned = yield* service.listChecks(orgId, target.id, {})
			assert.lengthOf(pruned, 1)
			assert.strictEqual(pruned[0]?.checkedAt, now - 60 * 60 * 1000)
			// `makeLayer` consumes the db layer; the retention job needs `Database` directly.
		}).pipe(Effect.provide([makeLayer(testDb), testDb.layer]))
	})

	it.effect("listChecks rejects targets that belong to another org", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const target = yield* service.create(
				asOrgId("org_1"),
				new CreateScrapeTargetRequest({
					name: "Node Exporter",
					url: "https://metrics.example.com/metrics",
					scrapeIntervalSeconds: asScrapeIntervalSeconds(15),
				}),
			)

			const error = yield* service.listChecks(asOrgId("org_2"), target.id, {}).pipe(Effect.flip)
			assert.strictEqual(error._tag, "@maple/http/errors/ScrapeTargetNotFoundError")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("delete rejects a target owned by another org and leaves it intact", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const target = yield* service.create(
				asOrgId("org_1"),
				new CreateScrapeTargetRequest({
					name: "Node Exporter",
					url: "https://metrics.example.com/metrics",
					scrapeIntervalSeconds: asScrapeIntervalSeconds(15),
				}),
			)

			const error = yield* service.delete(asOrgId("org_2"), target.id).pipe(Effect.flip)
			assert.strictEqual(error._tag, "@maple/http/errors/ScrapeTargetNotFoundError")

			// The owning org still sees it.
			const stillThere = yield* service.get(asOrgId("org_1"), target.id)
			assert.strictEqual(stillThere.id, target.id)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("refuses generic update/delete against an integration-managed target", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const orgId = asOrgId("org_1")
			const target = yield* service.create(
				orgId,
				new CreateScrapeTargetRequest({
					name: "Managed target",
					url: "https://metrics.example.com/metrics",
				}),
			)
			yield* Effect.promise(() =>
				executeSql(testDb, "UPDATE scrape_targets SET managed_by = $1 WHERE id = $2", [
					"planetscale:conn_1",
					target.id,
				]),
			)

			const updateError = yield* service
				.update(orgId, target.id, new UpdateScrapeTargetRequest({ enabled: false }))
				.pipe(Effect.flip)
			assert.strictEqual(updateError._tag, "@maple/http/errors/ScrapeTargetValidationError")
			assert.include(updateError.message, "managed by an integration")

			const deleteError = yield* service.delete(orgId, target.id).pipe(Effect.flip)
			assert.strictEqual(deleteError._tag, "@maple/http/errors/ScrapeTargetValidationError")

			// The owning integration still writes through.
			const disabled = yield* service.update(
				orgId,
				target.id,
				new UpdateScrapeTargetRequest({ enabled: false }),
				{ allowManaged: true },
			)
			assert.isFalse(disabled.enabled)
			const deleted = yield* service.delete(orgId, target.id, { allowManaged: true })
			assert.strictEqual(deleted.id, target.id)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("planetscale targets accept credential-less planetscale_oauth auth", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const target = yield* service.create(
				asOrgId("org_1"),
				new CreateScrapeTargetRequest({
					name: "Managed PlanetScale",
					targetType: "planetscale",
					organization: "acme",
					authType: "planetscale_oauth",
				}),
			)
			assert.strictEqual(target.authType, "planetscale_oauth")
			assert.isFalse(target.hasCredentials)

			// Switching a token row to planetscale_oauth clears the stored credentials.
			const tokenTarget = yield* service.create(
				asOrgId("org_1"),
				new CreateScrapeTargetRequest({
					name: "Manual PlanetScale",
					targetType: "planetscale",
					organization: "other-org",
					authType: "token",
					authCredentials: JSON.stringify({ tokenId: "tok", tokenSecret: "sec" }),
				}),
			)
			assert.isTrue(tokenTarget.hasCredentials)
			const switched = yield* service.update(
				asOrgId("org_1"),
				tokenTarget.id,
				new UpdateScrapeTargetRequest({
					authType: "planetscale_oauth",
				}),
			)
			assert.strictEqual(switched.authType, "planetscale_oauth")
			assert.isFalse(switched.hasCredentials)

			const refused = yield* service
				.update(
					asOrgId("org_1"),
					switched.id,
					new UpdateScrapeTargetRequest({ authCredentials: JSON.stringify({ token: "t" }) }),
				)
				.pipe(Effect.flip)
			assert.include(refused.message, "takes no credentials")
			// Not every type that takes credentials fits a PlanetScale target.
			assert.notInclude(refused.message, "bearer")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("refuses credentials for a target whose auth type takes none", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const orgId = asOrgId("org_1")
			const target = yield* service.create(
				orgId,
				new CreateScrapeTargetRequest({
					name: "Node Exporter",
					url: "https://metrics.example.com/metrics",
				}),
			)
			const authCredentials = JSON.stringify({ token: "new-token" })
			const error = yield* service
				.update(orgId, target.id, new UpdateScrapeTargetRequest({ authCredentials }))
				.pipe(Effect.flip)
			assert.strictEqual(error._tag, "@maple/http/errors/ScrapeTargetValidationError")

			const updated = yield* service.update(
				orgId,
				target.id,
				new UpdateScrapeTargetRequest({ authType: "bearer", authCredentials }),
			)
			assert.isTrue(updated.hasCredentials)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("refuses to carry stored credentials to a new origin", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const orgId = asOrgId("org_1")
			const target = yield* service.create(
				orgId,
				new CreateScrapeTargetRequest({
					name: "Node Exporter",
					url: "https://metrics.example.com/metrics",
					authType: "bearer",
					authCredentials: JSON.stringify({ token: "stored-token" }),
				}),
			)
			assert.isTrue(target.hasCredentials)

			// Repointing at an attacker-controlled host without re-supplying the
			// credential is exactly the exfiltration path: it must not persist.
			const error = yield* service
				.update(
					orgId,
					target.id,
					new UpdateScrapeTargetRequest({ url: "https://attacker.example.com/metrics" }),
				)
				.pipe(Effect.flip)
			assert.strictEqual(error._tag, "@maple/http/errors/ScrapeTargetValidationError")
			assert.include(error.message, "re-supplying authCredentials")

			const unchanged = yield* service.get(orgId, target.id)
			assert.strictEqual(unchanged.url, "https://metrics.example.com/metrics")
			assert.isTrue(unchanged.hasCredentials)

			// A port change is an origin change too.
			const portError = yield* service
				.update(
					orgId,
					target.id,
					new UpdateScrapeTargetRequest({ url: "https://metrics.example.com:8443/metrics" }),
				)
				.pipe(Effect.flip)
			assert.strictEqual(portError._tag, "@maple/http/errors/ScrapeTargetValidationError")

			// Same origin, different path: nothing moves, so the credential stays.
			const samePath = yield* service.update(
				orgId,
				target.id,
				new UpdateScrapeTargetRequest({ url: "https://metrics.example.com/other" }),
			)
			assert.strictEqual(samePath.url, "https://metrics.example.com/other")
			assert.isTrue(samePath.hasCredentials)

			// Re-supplying the credential in the same request is the way across.
			const moved = yield* service.update(
				orgId,
				target.id,
				new UpdateScrapeTargetRequest({
					url: "https://other.example.com/metrics",
					authCredentials: JSON.stringify({ token: "fresh-token" }),
				}),
			)
			assert.strictEqual(moved.url, "https://other.example.com/metrics")
			assert.isTrue(moved.hasCredentials)
			const row = Option.getOrThrow(
				Arr.findFirst(yield* runtime.listAllEnabled(), (candidate) => candidate.id === target.id),
			)
			assert.deepStrictEqual(yield* runtime.authHeaders(row), { Authorization: "Bearer fresh-token" })
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("prometheus targets reject the planetscale_oauth auth type", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const error = yield* service
				.create(
					asOrgId("org_1"),
					new CreateScrapeTargetRequest({
						name: "Node Exporter",
						url: "https://metrics.example.com/metrics",
						authType: "planetscale_oauth",
					}),
				)
				.pipe(Effect.flip)
			assert.strictEqual(error._tag, "@maple/http/errors/ScrapeTargetValidationError")
			assert.include(error.message, "only valid for PlanetScale targets")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("keeps the stored URL when an update sends back one with hidden query values", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const orgId = asOrgId("org_1")
			const stored = "https://metrics.example.com/metrics?token=s3cr3t"
			const target = yield* service.create(
				orgId,
				new CreateScrapeTargetRequest({ name: "Node Exporter", url: stored }),
			)

			const errors = yield* Effect.forEach(
				[
					"https://metrics.example.com/metrics?token=[redacted]",
					"https://metrics.example.com/metrics?token=%5Bredacted%5D",
				],
				(url) =>
					service
						.update(orgId, target.id, new UpdateScrapeTargetRequest({ url }))
						.pipe(Effect.flip),
			)
			assert.deepStrictEqual(
				Arr.map(errors, (error) => error._tag),
				[
					"@maple/http/errors/ScrapeTargetValidationError",
					"@maple/http/errors/ScrapeTargetValidationError",
				],
			)
			assert.strictEqual((yield* service.get(orgId, target.id)).url, stored)

			const created = yield* service
				.create(
					orgId,
					new CreateScrapeTargetRequest({
						name: "Copied",
						url: "https://metrics.example.com/metrics?token=[redacted]",
					}),
				)
				.pipe(Effect.flip)
			assert.strictEqual(created._tag, "@maple/http/errors/ScrapeTargetValidationError")
			assert.lengthOf((yield* service.list(orgId)).targets, 1)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect(
		"constructs management and deletion without provider OAuth or a probe HTTP client and preserves discovery invalidation",
		() => {
			const testDb = createTestDb(trackedDbs)
			const invalidated: Array<string> = []
			const fetchCalls: Array<string> = []
			globalThis.fetch = async (input: string | URL | Request) => {
				fetchCalls.push(
					typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
				)
				return new Response("up 1\n", { status: 200 })
			}

			return Effect.gen(function* () {
				const service = yield* ScrapeTargetsService
				const orgId = asOrgId("org_1")

				const prom = yield* service.create(
					orgId,
					new CreateScrapeTargetRequest({
						name: "Isolated Prometheus",
						url: "https://metrics.example.com/metrics",
						authType: "bearer",
						authCredentials: JSON.stringify({ token: "isolated-secret" }),
					}),
				)
				const ps = yield* service.create(
					orgId,
					new CreateScrapeTargetRequest({
						name: "Isolated PlanetScale",
						targetType: "planetscale",
						organization: "acme",
						authType: "planetscale_oauth",
						enabled: false,
					}),
					{ allowManaged: true },
				)

				// Management-only create performs no HTTP probe.
				assert.deepStrictEqual(fetchCalls, [])
				assert.lengthOf((yield* service.list(orgId)).targets, 2)
				assert.lengthOf(yield* service.listChecks(orgId, prom.id, {}), 0)

				// Updating a PlanetScale target invalidates discovery cache; updating Prometheus does not.
				yield* service.update(orgId, prom.id, new UpdateScrapeTargetRequest({ enabled: false }))
				assert.deepStrictEqual(invalidated, [])

				yield* service.update(
					orgId,
					ps.id,
					new UpdateScrapeTargetRequest({ includeBranches: ["main"] }),
					{ allowManaged: true },
				)
				assert.deepStrictEqual(invalidated, [ps.id])

				// Managed ownership and tenant isolation hold without runtime dependencies.
				yield* Effect.promise(() =>
					executeSql(testDb, "UPDATE scrape_targets SET managed_by = $1 WHERE id = $2", [
						"planetscale:conn_iso",
						ps.id,
					]),
				)
				const crossOrgDelete = yield* service.delete(asOrgId("org_2"), prom.id).pipe(Effect.flip)
				assert.strictEqual(crossOrgDelete._tag, "@maple/http/errors/ScrapeTargetNotFoundError")
				const managedDelete = yield* service.delete(orgId, ps.id).pipe(Effect.flip)
				assert.strictEqual(managedDelete._tag, "@maple/http/errors/ScrapeTargetValidationError")

				// Both delete and deleteManaged invalidate discovery and remove the rows.
				yield* service.delete(orgId, prom.id)
				yield* service.deleteManaged(orgId, ps.id)
				assert.deepStrictEqual(invalidated, [ps.id, prom.id, ps.id])
				assert.lengthOf((yield* service.list(orgId)).targets, 0)
				assert.deepStrictEqual(fetchCalls, [])
			}).pipe(Effect.provide(makeManagementOnlyLayer(testDb, invalidated)))
		},
	)

	it.effect(
		"createAndProbeScrapeTarget logs a warning with annotations when an early probe fails before recording",
		() => {
			const testDb = createTestDb(trackedDbs)
			const warningLogged = makeGate()
			const warnings: Array<{
				readonly level: string
				readonly message: string
				readonly annotations: Readonly<Record<string, unknown>>
			}> = []
			const logger = Logger.make(({ fiber, logLevel, message }) => {
				const text = Arr.isArray(message) ? Arr.join(Arr.map(message, String), " ") : String(message)
				warnings.push({
					level: logLevel,
					message: text,
					annotations: fiber.getRef(References.CurrentLogAnnotations),
				})
				if (text === "Initial scrape probe failed") warningLogged.resolve()
			})

			return Effect.gen(function* () {
				const service = yield* ScrapeTargetsService
				const runtime = yield* ScrapeTargetRuntimeService
				const orgId = asOrgId("org_1")

				// planetscale_oauth with no OAuth connection fails inside authHeaders before any HTTP request or DB write.
				const created = yield* createAndProbeScrapeTarget(
					service,
					runtime,
					orgId,
					new CreateScrapeTargetRequest({
						name: "Unconnected PlanetScale",
						targetType: "planetscale",
						organization: "acme",
						authType: "planetscale_oauth",
						enabled: false,
					}),
					{ allowManaged: true },
				)

				yield* Effect.promise(() => warningLogged.promise)

				const warning = Option.getOrThrow(
					Arr.findFirst(warnings, (entry) => entry.message === "Initial scrape probe failed"),
				)
				assert.strictEqual(warning.level, "Warn")
				assert.strictEqual(warning.annotations["orgId"], orgId)
				assert.strictEqual(warning.annotations["scrapeTargetId"], created.id)
				assert.isString(warning.annotations["error"])
				assert.isAbove(String(warning.annotations["error"]).length, 0)
			}).pipe(
				Effect.provide(makeLayer(testDb)),
				Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
			)
		},
	)

	it.effect("createAndProbeScrapeTarget binds the initial probe to the active request scope", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const orgId = asOrgId("org_1")
			const started = yield* Deferred.make<void>()
			const interrupted = yield* Deferred.make<void>()
			const probeRuntime = {
				probe: () =>
					Deferred.succeed(started, undefined).pipe(
						Effect.andThen(Effect.never),
						Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
					),
			}

			const requestScope = yield* Scope.make()
			const created = yield* createAndProbeScrapeTarget(
				service,
				probeRuntime,
				orgId,
				new CreateScrapeTargetRequest({
					name: "Scoped Target",
					url: "https://scoped.example.com/metrics",
				}),
			).pipe(Effect.provideService(Scope.Scope, requestScope))

			assert.strictEqual(created.name, "Scoped Target")
			yield* Deferred.await(started)
			assert.isFalse(yield* Deferred.isDone(interrupted))
			yield* Scope.close(requestScope, Exit.void)
			assert.isTrue(yield* Deferred.isDone(interrupted))
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect(
		"a late probe reply cannot overwrite a newer scrape report because of the timestamp race guard",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* ScrapeTargetsService
				const runtime = yield* ScrapeTargetRuntimeService
				const orgId = asOrgId("org_1")

				const target = yield* service.create(
					orgId,
					new CreateScrapeTargetRequest({
						name: "Racing Target",
						url: "https://race.example.com/metrics",
					}),
				)

				const probeStarted = makeGate()
				const releaseProbe = makeGate()
				const slowFetch = (async () => {
					probeStarted.resolve()
					await releaseProbe.promise
					return new Response("stale failure", { status: 503 })
				}) as typeof fetch

				// Probe begins at T1 while the HTTP response is held in flight (T2 stays within the 10s probe timeout).
				const t1 = 1750000010000
				const t2 = 1750000015000
				yield* TestClock.setTime(t1)
				const probeFiber = yield* Effect.forkChild(
					runtime
						.probe(orgId, target.id)
						.pipe(Effect.provideService(FetchHttpClient.Fetch, slowFetch)),
					{ startImmediately: true },
				)
				yield* Effect.promise(() => probeStarted.promise)

				// A newer scheduled report lands at T2 before the probe returns.
				yield* TestClock.setTime(t2)
				yield* runtime.recordScrapeResults([{ targetId: target.id, scrapedAt: t2, error: null }])

				// Release the late failing probe from T1; it must not clobber T2's healthy state.
				releaseProbe.resolve()
				const probeResult = yield* Fiber.join(probeFiber)
				assert.isFalse(probeResult.success)
				assert.strictEqual(probeResult.lastScrapeAt, DateTime.formatIso(DateTime.makeUnsafe(t2)))
				assert.isNull(probeResult.lastScrapeError)

				const stored = yield* service.get(orgId, target.id)
				assert.strictEqual(stored.lastScrapeAt, DateTime.formatIso(DateTime.makeUnsafe(t2)))
				assert.isNull(stored.lastScrapeError)

				// A late succeeding report from before T2 must not rewind lastScrapeAt or overwrite T3's error either.
				const t3 = 1750000030000
				yield* runtime.recordScrapeResults([
					{ targetId: target.id, scrapedAt: t3, error: "HTTP 502" },
				])
				yield* runtime.recordScrapeResults([{ targetId: target.id, scrapedAt: t1, error: null }])
				const afterLateSuccess = yield* service.get(orgId, target.id)
				assert.strictEqual(afterLateSuccess.lastScrapeAt, DateTime.formatIso(DateTime.makeUnsafe(t2)))
				assert.strictEqual(afterLateSuccess.lastScrapeError, "HTTP 502")
			}).pipe(Effect.provide(makeLayer(testDb)))
		},
	)

	it.effect("out-of-order timestamps within a single batch do not rewind updatedAt or lastScrapeAt", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const orgId = asOrgId("org_1")

			const target = yield* service.create(
				orgId,
				new CreateScrapeTargetRequest({
					name: "Out-of-Order Batch Target",
					url: "https://ooo.example.com/metrics",
				}),
			)

			const t1 = 1750000100000
			const t2 = 1750000200000

			// Pure summary check: older success after newer success does not rewind lastScrapeAt or updatedAt.
			const summaryOk = summarizeScrapeResults([
				{ targetId: target.id, scrapedAt: t2, error: null },
				{ targetId: target.id, scrapedAt: t1, error: null },
			]).get(target.id)
			assert.deepStrictEqual(summaryOk, {
				lastScrapeAt: t2,
				lastScrapeError: null,
				updatedAt: t2,
				reportedAt: t2,
			})

			// Older failure after newer success is ignored completely.
			const summaryErr = summarizeScrapeResults([
				{ targetId: target.id, scrapedAt: t2, error: null },
				{ targetId: target.id, scrapedAt: t1, error: "stale timeout" },
			]).get(target.id)
			assert.deepStrictEqual(summaryErr, {
				lastScrapeAt: t2,
				lastScrapeError: null,
				updatedAt: t2,
				reportedAt: t2,
			})

			// Order-independence: [failure@t2, success@t1] preserves lastScrapeAt: t1 alongside the newer error,
			// matching [success@t1, failure@t2].
			const summaryFailThenOk = summarizeScrapeResults([
				{ targetId: target.id, scrapedAt: t2, error: "HTTP 502" },
				{ targetId: target.id, scrapedAt: t1, error: null },
			]).get(target.id)
			const summaryOkThenFail = summarizeScrapeResults([
				{ targetId: target.id, scrapedAt: t1, error: null },
				{ targetId: target.id, scrapedAt: t2, error: "HTTP 502" },
			]).get(target.id)
			assert.deepStrictEqual(summaryFailThenOk, {
				lastScrapeAt: t1,
				lastScrapeError: "HTTP 502",
				updatedAt: t2,
				reportedAt: t2,
			})
			assert.deepStrictEqual(summaryFailThenOk, summaryOkThenFail)

			// Persisted via recordScrapeResults: [failure@t2, success@t1] retains lastScrapeAt: t1,
			// lastScrapeError: "HTTP 502", and updated_at: t2.
			const failThenOkTarget = yield* service.create(
				orgId,
				new CreateScrapeTargetRequest({
					name: "Out-of-Order Failure Then Success Target",
					url: "https://ooo-fail-ok.example.com/metrics",
				}),
			)
			yield* runtime.recordScrapeResults([
				{ targetId: failThenOkTarget.id, scrapedAt: t2, error: "HTTP 502" },
				{ targetId: failThenOkTarget.id, scrapedAt: t1, error: null },
			])
			const failThenOkStored = yield* service.get(orgId, failThenOkTarget.id)
			assert.strictEqual(failThenOkStored.lastScrapeAt, DateTime.formatIso(DateTime.makeUnsafe(t1)))
			assert.strictEqual(failThenOkStored.lastScrapeError, "HTTP 502")
			assert.strictEqual(failThenOkStored.updatedAt, DateTime.formatIso(DateTime.makeUnsafe(t2)))

			// Persisted via recordScrapeResults: newer timestamp wins even when followed by an older entry in the same batch,
			// and a later batch with [failure@t3, success@t1] never rewinds an existing last_scrape_at = t2.
			yield* runtime.recordScrapeResults([
				{ targetId: target.id, scrapedAt: t2, error: null },
				{ targetId: target.id, scrapedAt: t1, error: "stale timeout" },
			])
			const stored = yield* service.get(orgId, target.id)
			assert.strictEqual(stored.lastScrapeAt, DateTime.formatIso(DateTime.makeUnsafe(t2)))
			assert.isNull(stored.lastScrapeError)

			const t3 = 1750000300000
			yield* runtime.recordScrapeResults([
				{ targetId: target.id, scrapedAt: t3, error: "HTTP 502" },
				{ targetId: target.id, scrapedAt: t1, error: null },
			])
			const afterNewerFail = yield* service.get(orgId, target.id)
			assert.strictEqual(afterNewerFail.lastScrapeAt, DateTime.formatIso(DateTime.makeUnsafe(t2)))
			assert.strictEqual(afterNewerFail.lastScrapeError, "HTTP 502")
			assert.strictEqual(afterNewerFail.updatedAt, DateTime.formatIso(DateTime.makeUnsafe(t3)))
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})
