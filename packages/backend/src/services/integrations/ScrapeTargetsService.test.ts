import { FetchHttpClient } from "effect/http"
import { makeGate } from "@maple/backend/testing/gate"
import { nth } from "@maple/backend/testing/nth"
import { SupabaseOAuthService } from "@maple/backend/services/auth/SupabaseOAuthService"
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
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import {
	CreateScrapeTargetRequest,
	OrgId,
	ScrapeIntervalSeconds,
	ScrapeTargetId,
	UpdateScrapeTargetRequest,
} from "@maple/domain/http"
import { EnvTestLive } from "@maple/backend/testing/env-test-support"
import { runScrapeCheckRetention } from "@maple/backend/services/integrations/scrape-check-retention"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	insertTestSource,
	makeStatementRecorder,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import { PlanetScaleDiscoveryCache } from "./PlanetScaleDiscoveryService"
import { PlanetScaleOAuthService } from "@maple/backend/services/auth/PlanetScaleOAuthService"
import { MAX_SCRAPE_TARGETS_PER_ORG, ScrapeTargetsService } from "./ScrapeTargetsService"
import {
	ScrapeTargetRuntimeService,
	createAndProbeScrapeTarget,
	summarizeScrapeResults,
} from "./ScrapeTargetRuntimeService"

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
		Layer.provide(EnvTestLive),
		Layer.provide(makeConfig()),
	)
}

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asScrapeIntervalSeconds = Schema.decodeUnknownSync(ScrapeIntervalSeconds)
const asScrapeTargetId = Schema.decodeUnknownSync(ScrapeTargetId)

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

	it.effect("creates each target with its own source and deletes the source with it", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const create = (orgId: string, name: string) =>
				service.create(
					asOrgId(orgId),
					new CreateScrapeTargetRequest({
						name,
						url: `https://${name}.example.com/metrics`,
						scrapeIntervalSeconds: asScrapeIntervalSeconds(15),
					}),
				)
			const node = yield* create("org_1", "node")
			const other = yield* create("org_2", "node")
			const sources = () =>
				Effect.promise(() =>
					testDb.pglite.query<{
						org_id: string
						kind: string
						platform: string
						name: string
						target: string
					}>(
						`SELECT s.org_id, s.kind, s.platform, s.name, t.id AS target
						FROM sources s JOIN scrape_targets t ON t.source_id = s.id ORDER BY s.org_id`,
					),
				)
			assert.deepStrictEqual(
				Arr.map((yield* sources()).rows, (row) => [
					row.org_id,
					row.kind,
					row.platform,
					row.name,
					row.target,
				]),
				[
					["org_1", "integration", "prometheus", "node", node.id],
					["org_2", "integration", "prometheus", "node", other.id],
				],
			)

			yield* service.delete(asOrgId("org_1"), node.id)
			const left = yield* Effect.promise(() =>
				testDb.pglite.query<{ org_id: string }>("SELECT org_id FROM sources"),
			)
			assert.deepStrictEqual(
				Arr.map(left.rows, (row) => row.org_id),
				["org_2"],
			)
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

	it.effect("listAllEnabled leaves out a target whose source is paused", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const create = (name: string) =>
				service.create(
					asOrgId("org_1"),
					new CreateScrapeTargetRequest({
						name,
						url: `https://${name}.example.com/metrics`,
						scrapeIntervalSeconds: asScrapeIntervalSeconds(15),
					}),
				)
			const paused = yield* create("paused")
			const live = yield* create("live")
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"UPDATE sources SET paused_at = now() WHERE id = (SELECT source_id FROM scrape_targets WHERE id = $1)",
					[paused.id],
				),
			)
			assert.deepStrictEqual(
				Arr.map(yield* runtime.listAllEnabled(), (row) => row.id),
				[live.id],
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

	it.effect("recordScrapeResults updates lastScrapeAt on success and clears the error", () => {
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

			const scrapedAt = 1750000000000
			yield* runtime.recordScrapeResults([{ targetId: target.id, scrapedAt, error: null }])

			const updated = yield* service.get(orgId, target.id)
			assert.strictEqual(updated.lastScrapeAt, DateTime.formatIso(DateTime.makeUnsafe(scrapedAt)))
			assert.isNull(updated.lastScrapeError)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("recordScrapeResults keeps lastScrapeAt at the last good scrape on failure", () => {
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

			const goodScrapeAt = 1750000000000
			yield* runtime.recordScrapeResults([
				{ targetId: target.id, scrapedAt: goodScrapeAt, error: null },
			])
			yield* runtime.recordScrapeResults([
				{ targetId: target.id, scrapedAt: goodScrapeAt + 15_000, error: "HTTP 503" },
			])

			const updated = yield* service.get(orgId, target.id)
			assert.strictEqual(updated.lastScrapeAt, DateTime.formatIso(DateTime.makeUnsafe(goodScrapeAt)))
			assert.strictEqual(updated.lastScrapeError, "HTTP 503")

			// A later success clears the error again.
			yield* runtime.recordScrapeResults([
				{ targetId: target.id, scrapedAt: goodScrapeAt + 30_000, error: null },
			])
			const recovered = yield* service.get(orgId, target.id)
			assert.strictEqual(
				recovered.lastScrapeAt,
				DateTime.formatIso(DateTime.makeUnsafe(goodScrapeAt + 30_000)),
			)
			assert.isNull(recovered.lastScrapeError)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("recordScrapeResults reports each batch onto the target's source", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const orgId = asOrgId("org_1")
			const create = (name: string) =>
				service.create(
					orgId,
					new CreateScrapeTargetRequest({
						name,
						url: `https://metrics.example.com/${name}`,
						scrapeIntervalSeconds: asScrapeIntervalSeconds(15),
					}),
				)
			const api = yield* create("api")
			const worker = yield* create("worker")
			const readSource = () =>
				Effect.promise(() =>
					testDb.pglite.query<{
						last_poll_ok_at: Date | null
						last_poll_error: string | null
						poll_resources: { total: number; unhealthy: number } | null
					}>(
						"SELECT s.last_poll_ok_at, s.last_poll_error, s.poll_resources FROM sources s JOIN scrape_targets t ON t.source_id = s.id WHERE t.id = $1",
						[api.id],
					),
				).pipe(Effect.map((result) => nth(result.rows, 0)))

			yield* runtime.recordScrapeResults([{ targetId: api.id, scrapedAt: 1750000000000, error: null }])
			const healthy = yield* readSource()
			assert.isNotNull(healthy.last_poll_ok_at)
			assert.isNull(healthy.last_poll_error)
			assert.isNull(healthy.poll_resources)

			yield* runtime.recordScrapeResults([
				{ targetId: api.id, scrapedAt: 1750000015000, error: "HTTP 503" },
			])
			assert.strictEqual((yield* readSource()).last_poll_error, "HTTP 503")

			// Two targets on one source: the failure names its target and counts it unhealthy.
			yield* Effect.promise(() =>
				testDb.pglite.query(
					"UPDATE scrape_targets SET source_id = (SELECT source_id FROM scrape_targets WHERE id = $1) WHERE id = $2",
					[api.id, worker.id],
				),
			)
			yield* runtime.recordScrapeResults([
				{ targetId: api.id, scrapedAt: 1750000030000, error: null },
				{ targetId: worker.id, scrapedAt: 1750000030000, error: "HTTP 401" },
			])
			const shared = yield* readSource()
			assert.strictEqual(shared.last_poll_error, "worker: HTTP 401")
			assert.deepStrictEqual(shared.poll_resources, { total: 2, unhealthy: 1 })

			yield* runtime.recordScrapeResults([
				{ targetId: worker.id, scrapedAt: 1750000045000, error: null },
			])
			const recovered = yield* readSource()
			assert.isNull(recovered.last_poll_error)
			assert.deepStrictEqual(recovered.poll_resources, { total: 2, unhealthy: 0 })

			// A PlanetScale connection's target leaves its source to the connection's own poller.
			yield* Effect.promise(() =>
				testDb.pglite.query(
					"UPDATE scrape_targets SET managed_by = 'planetscale:conn_1' WHERE id = $1",
					[worker.id],
				),
			)
			yield* runtime.recordScrapeResults([
				{ targetId: worker.id, scrapedAt: 1750000200000, error: "HTTP 500" },
			])
			assert.isNull((yield* readSource()).last_poll_error)

			// A probe of a switched-off target says nothing about its source.
			yield* Effect.promise(() =>
				testDb.pglite.query(
					"UPDATE scrape_targets SET managed_by = NULL, enabled = false WHERE id IN ($1, $2)",
					[api.id, worker.id],
				),
			)
			const before = yield* readSource()
			yield* TestClock.adjust("2 minutes")
			yield* runtime.recordScrapeResults([{ targetId: api.id, scrapedAt: 1750000300000, error: null }])
			assert.deepStrictEqual(yield* readSource(), before)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("recordScrapeResults tolerates unknown target ids and processes batches", () => {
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

			const unknownId = Schema.decodeSync(ScrapeTargetId)("99999999-9999-4999-8999-999999999999")
			const scrapedAt = 1750000000000
			yield* runtime.recordScrapeResults([
				{ targetId: unknownId, scrapedAt, error: null },
				{ targetId: target.id, scrapedAt, error: null },
			])

			const updated = yield* service.get(orgId, target.id)
			assert.strictEqual(updated.lastScrapeAt, DateTime.formatIso(DateTime.makeUnsafe(scrapedAt)))
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("recordScrapeResults writes every target of a report in one UPDATE", () => {
		const testDb = createTestDb(trackedDbs)
		const recorder = makeStatementRecorder()
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const runtime = yield* ScrapeTargetRuntimeService
			const orgId = asOrgId("org_1")
			// One source for all six, as a PlanetScale connection's branch targets share one.
			const sourceId = yield* Effect.promise(() =>
				insertTestSource(testDb, { orgId, platform: "prometheus" }),
			)
			const targets = yield* Effect.forEach(
				["ok", "failing", "stale", "t4", "t5", "t6"],
				(name, index) => {
					const id = asScrapeTargetId(`00000000-0000-4000-8000-00000000000${index}`)
					return Effect.as(
						Effect.promise(() =>
							executeSql(
								testDb,
								"INSERT INTO scrape_targets (id, org_id, source_id, name, url, created_at, updated_at) VALUES ($1, $2, $6, $3, $4, $5, $5)",
								[
									id,
									orgId,
									name,
									`https://${name}.example.com/metrics`,
									DateTime.formatIso(DateTime.makeUnsafe(0)),
									sourceId,
								],
							),
						),
						{ id },
					)
				},
			)
			const ok = nth(targets, 0)
			const failing = nth(targets, 1)
			const stale = nth(targets, 2)
			const rest = targets.slice(3)
			const scrapedAt = 1750000000000
			// A newer write already landed on `stale`; the late batch must not touch it.
			yield* Effect.promise(() =>
				executeSql(testDb, "UPDATE scrape_targets SET updated_at = $1 WHERE id = $2", [
					DateTime.formatIso(DateTime.makeUnsafe(scrapedAt + 60_000)),
					stale.id,
				]),
			)

			yield* runtime
				.recordScrapeResults([
					{ targetId: ok.id, scrapedAt, error: null },
					{ targetId: failing.id, scrapedAt, error: null },
					{ targetId: failing.id, scrapedAt: scrapedAt + 15_000, error: "HTTP 503" },
					{ targetId: stale.id, scrapedAt, error: "HTTP 500" },
					...Arr.map(rest, (target) => ({ targetId: target.id, scrapedAt, error: null })),
				])
				.pipe(Effect.withTracer(recorder.tracer))
			// 6 targets of one source: 1 UPDATE, 1 SELECT (org and source ids), the source's targets and
			// poll state, 1 UPDATE of the source, then 1 INSERT (check rows).
			assert.deepStrictEqual(recorder.verbs(), [
				"UPDATE",
				"SELECT",
				"SELECT",
				"SELECT",
				"UPDATE",
				"INSERT",
			])

			const okRow = yield* service.get(orgId, ok.id)
			assert.strictEqual(okRow.lastScrapeAt, DateTime.formatIso(DateTime.makeUnsafe(scrapedAt)))
			assert.isNull(okRow.lastScrapeError)
			const failingRow = yield* service.get(orgId, failing.id)
			assert.strictEqual(failingRow.lastScrapeAt, DateTime.formatIso(DateTime.makeUnsafe(scrapedAt)))
			assert.strictEqual(failingRow.lastScrapeError, "HTTP 503")
			const staleRow = yield* service.get(orgId, stale.id)
			assert.isNull(staleRow.lastScrapeAt)
			assert.isNull(staleRow.lastScrapeError)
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

	it.effect("persists scheduled check rows and lists them newest-first", () => {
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

			const scrapedAt = 1750000000000
			yield* TestClock.setTime(scrapedAt + 30_000)
			yield* runtime.recordScrapeResults([
				{
					targetId: target.id,
					scrapedAt,
					error: null,
					durationMs: 250,
					samplesScraped: 120,
					samplesPostMetricRelabeling: 118,
				},
				{
					targetId: target.id,
					scrapedAt: scrapedAt + 15_000,
					error: "target returned HTTP 503",
					subTargetKey: "branch-1",
					durationMs: 1100,
				},
			])

			const checks = yield* service.listChecks(orgId, target.id, {})
			assert.lengthOf(checks, 2)
			assert.strictEqual(checks[0]?.checkedAt, scrapedAt + 15_000)
			assert.strictEqual(checks[0]?.error, "target returned HTTP 503")
			assert.strictEqual(checks[0]?.subTargetKey, "branch-1")
			assert.strictEqual(checks[0]?.durationMs, 1100)
			assert.isNull(checks[0]?.samplesScraped)
			assert.strictEqual(checks[1]?.checkedAt, scrapedAt)
			assert.isNull(checks[1]?.error)
			assert.strictEqual(checks[1]?.subTargetKey, "")
			assert.strictEqual(checks[1]?.durationMs, 250)
			assert.strictEqual(checks[1]?.samplesScraped, 120)
			assert.strictEqual(checks[1]?.samplesPostRelabel, 118)

			const limited = yield* service.listChecks(orgId, target.id, { limit: 1 })
			assert.lengthOf(limited, 1)
			assert.strictEqual(limited[0]?.checkedAt, scrapedAt + 15_000)
			const secondPage = yield* service.listChecks(orgId, target.id, { limit: 1, offset: 1 })
			assert.lengthOf(secondPage, 1)
			assert.strictEqual(secondPage[0]?.checkedAt, scrapedAt)
			const windowed = yield* service.listChecks(orgId, target.id, {
				startTime: scrapedAt - 1,
				endTime: scrapedAt + 1,
			})
			assert.lengthOf(windowed, 1)
			assert.strictEqual(windowed[0]?.checkedAt, scrapedAt)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("manual probes update the target but record no check rows", () => {
		const testDb = createTestDb(trackedDbs)
		const fetchStub = (async () => new Response("up 1\n", { status: 200 })) as typeof fetch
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

			yield* TestClock.setTime(1750000000000)
			const probed = yield* runtime
				.probe(orgId, target.id)
				.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchStub))
			assert.isTrue(probed.success)
			assert.isNotNull(probed.lastScrapeAt)

			const checks = yield* service.listChecks(orgId, target.id, {})
			assert.lengthOf(checks, 0)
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

	it.effect("manual probes fail a 200 that carries no Prometheus metrics", () => {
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

			globalThis.fetch = async () => new Response("<html>login</html>", { status: 200 })
			const probed = yield* runtime.probe(orgId, target.id)
			assert.isFalse(probed.success)
			assert.strictEqual(probed.lastScrapeError, "Response contained no Prometheus metrics")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("manual probes judge an endless body by a bounded prefix", () => {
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

			const pulled = { count: 0 }
			// 7 bytes per line, so chunk boundaries cut lines and the cap lands mid-line.
			const chunk = new TextEncoder().encode(Str.repeat(10_000)("up 1.5\n"))
			const fetchStub = (async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull: (controller) => {
							pulled.count++
							controller.enqueue(chunk)
						},
					}),
					{ status: 200 },
				)) as typeof fetch
			const probed = yield* runtime
				.probe(orgId, target.id)
				.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchStub))
			assert.isTrue(probed.success)
			assert.isBelow(pulled.count, 200)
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

	it.effect("folds a batch of results per target into one final row state", () => {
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
			// Sequential application semantics: the last success sets lastScrapeAt and
			// clears the error, then a later failure re-sets the error while leaving
			// lastScrapeAt on the last good scrape.
			yield* runtime.recordScrapeResults([
				{ targetId: target.id, scrapedAt: now - 3000, error: "first boom" },
				{ targetId: target.id, scrapedAt: now - 2000, error: null },
				{ targetId: target.id, scrapedAt: now - 1000, error: "later boom" },
			])

			const after = yield* service.get(orgId, target.id)
			assert.strictEqual(after.lastScrapeError, "later boom")
			assert.strictEqual(
				after.lastScrapeAt === null
					? null
					: DateTime.toEpochMillis(DateTime.makeUnsafe(after.lastScrapeAt)),
				now - 2000,
			)
			// Every result still gets its own check row.
			const checks = yield* service.listChecks(orgId, target.id, {})
			assert.lengthOf(checks, 3)
		}).pipe(Effect.provide(makeLayer(testDb)))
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

	it.effect("delete removes the target and returns its id; a later get is NotFound", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* ScrapeTargetsService
			const orgId = asOrgId("org_1")
			const target = yield* service.create(
				orgId,
				new CreateScrapeTargetRequest({
					name: "Node Exporter",
					url: "https://metrics.example.com/metrics",
					scrapeIntervalSeconds: asScrapeIntervalSeconds(15),
				}),
			)

			const deleted = yield* service.delete(orgId, target.id)
			assert.strictEqual(deleted.id, target.id)

			const afterList = yield* service.list(orgId)
			assert.lengthOf(afterList.targets, 0)
			const getError = yield* service.get(orgId, target.id).pipe(Effect.flip)
			assert.strictEqual(getError._tag, "@maple/http/errors/ScrapeTargetNotFoundError")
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
		"createAndProbeScrapeTarget runs exactly one initial probe for enabled, disabled, and managed targets and zero on validation failure",
		() => {
			const testDb = createTestDb(trackedDbs)
			const fetchCalls: Array<string> = []
			const fetchStub = (async (input: string | URL | Request) => {
				fetchCalls.push(
					typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
				)
				return new Response("up 1\n", { status: 200 })
			}) as typeof fetch

			return Effect.gen(function* () {
				const service = yield* ScrapeTargetsService
				const base = yield* ScrapeTargetRuntimeService
				const probes: Array<Promise<void>> = []
				const runtime = {
					probe: (orgId: OrgId, targetId: ScrapeTargetId) => {
						// Register before the fork and wait through the database write after fetch.
						const finished = makeGate()
						probes.push(finished.promise)
						return base
							.probe(orgId, targetId)
							.pipe(Effect.ensuring(Effect.sync(finished.resolve)))
					},
				}
				const orgId = asOrgId("org_1")

				const enabled = yield* createAndProbeScrapeTarget(
					service,
					runtime,
					orgId,
					new CreateScrapeTargetRequest({
						name: "Enabled",
						url: "https://enabled.example.com/metrics",
					}),
				)
				const disabled = yield* createAndProbeScrapeTarget(
					service,
					runtime,
					orgId,
					new CreateScrapeTargetRequest({
						name: "Disabled",
						url: "https://disabled.example.com/metrics",
						enabled: false,
					}),
				)
				const managed = yield* createAndProbeScrapeTarget(
					service,
					runtime,
					orgId,
					new CreateScrapeTargetRequest({
						name: "Managed",
						url: "https://managed.example.com/metrics",
					}),
					{ allowManaged: true },
				)

				const invalid = yield* createAndProbeScrapeTarget(
					service,
					runtime,
					orgId,
					new CreateScrapeTargetRequest({ name: "Missing URL" }),
				).pipe(Effect.flip)
				assert.strictEqual(invalid._tag, "@maple/http/errors/ScrapeTargetValidationError")

				assert.strictEqual(probes.length, 3)
				yield* Effect.promise(() => Promise.all(probes))

				assert.sameMembers(fetchCalls, [
					"https://enabled.example.com/metrics",
					"https://disabled.example.com/metrics",
					"https://managed.example.com/metrics",
				])

				for (const target of [enabled, disabled, managed]) {
					const stored = yield* service.get(orgId, target.id)
					assert.isNotNull(stored.lastScrapeAt)
					assert.isNull(stored.lastScrapeError)
				}
			}).pipe(
				Effect.provideService(FetchHttpClient.Fetch, fetchStub),
				Effect.provide([makeLayer(testDb), Layer.succeed(FetchHttpClient.Fetch, fetchStub)]),
			)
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
})

describe("summarizeScrapeResults", () => {
	it("folds each target's results in input order without losing the newest report", () => {
		const a = asScrapeTargetId("11111111-1111-4111-8111-111111111111")
		const b = asScrapeTargetId("22222222-2222-4222-8222-222222222222")
		const summary = summarizeScrapeResults([
			{ targetId: a, scrapedAt: 3_000, error: null },
			{ targetId: b, scrapedAt: 2_000, error: "timeout", subTargetKey: "main" },
			{ targetId: a, scrapedAt: 1_000, error: "connection refused" },
			{ targetId: b, scrapedAt: 1_500, error: "boom" },
		])

		assert.strictEqual(summary.size, 2)
		// Success then failure: the error wins, lastScrapeAt stays at the good scrape,
		// updatedAt follows the last applied result while reportedAt is the max.
		assert.deepStrictEqual(summary.get(a), {
			lastScrapeAt: 3_000,
			lastScrapeError: "connection refused",
			updatedAt: 1_000,
			reportedAt: 3_000,
		})
		assert.deepStrictEqual(summary.get(b), {
			lastScrapeAt: null,
			lastScrapeError: "boom",
			updatedAt: 1_500,
			reportedAt: 2_000,
		})
	})
})
