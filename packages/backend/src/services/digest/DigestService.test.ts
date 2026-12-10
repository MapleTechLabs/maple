import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Array as Arr, Option, Schema } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { TestClock } from "effect/testing"
import { AuthorizationUnavailableError, OrgId, UserId, WarehouseQueryError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import type { WeeklyDigestProps } from "@maple/email/weekly-digest-core"
import * as PG from "@maple-dev/effect-orm/postgres"
import { DigestSubscriptions } from "@maple/db/tables"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { EmailService } from "@maple/backend/platform/EmailService"
import { Env } from "@maple/backend/platform/Env"
import { OrgProductService } from "@maple/backend/services/org/OrgProductService"
import { ProductId } from "@maple/domain/product"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { compiledQueryReading, makeWarehouseServiceStub } from "@maple/backend/testing/warehouse-test-support"
import { EdgeCacheService, makeEdgeCacheService, makeMemoryBackend } from "@maple/cache"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { OrgMembershipService } from "@maple/backend/services/auth/OrgMembershipService"
import { DigestService, digestRecipientsOf } from "./DigestService"
import { MAX_DIGEST_GROUPS_PER_TICK } from "./weekly-digest-tick"
import { quarantineOrgWarehouse } from "@maple/backend/services/warehouse/warehouse-org-quarantine"

const createdDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(createdDbs))

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3476",
			MCP_PORT: "3477",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

// Monday 2026-07-06 09:00 UTC, when the default schedule (Monday, 09:00, UTC) is due.
// All seeded timestamps derive from this epoch so
// rows and the service (which reads Clock.currentTimeMillis) share one
// time base.
const TICK_MS = Date.UTC(2026, 6, 6, 9, 0, 0)

interface StubOverviewRow {
	serviceName: string
	environment: string
	serviceNamespace: string
	throughput: number
	estimatedSpanCount: number
	errorCount: number
	estimatedErrorCount: number
	p95LatencyMs: number
	period: "current" | "previous"
}

const overview = (over: Partial<StubOverviewRow> & { serviceName: string }) => ({
	environment: "production",
	serviceNamespace: "",
	throughput: over.estimatedSpanCount ?? 100,
	estimatedSpanCount: 100,
	errorCount: 2,
	estimatedErrorCount: 2,
	spanCount: over.estimatedSpanCount ?? 100,
	p50LatencyMs: 20,
	p95LatencyMs: 50,
	p99LatencyMs: 80,
	firstSeen: "2026-06-01 00:00:00",
	commits: [],
	period: "current",
	...over,
})

/** One current-period service row so hasDigestContent() passes. */
const overviewRow = overview({ serviceName: "checkout-api" })

/** A `tracesBreakdownQuery` row; only the fields the digest reads vary. */
const breakdownRow = (name: string, count: number, errorRate: number, p95Duration: number) => ({
	name,
	count,
	spanCount: count,
	avgDuration: 0,
	p50Duration: 0,
	p95Duration,
	p99Duration: 0,
	errorRate,
	satisfiedCount: 0,
	toleratingCount: 0,
	apdexScore: 0,
})

/** The `groupBy: "all"` summary breakdown: one row for the window. */
const summaryRow = (count: number, errorRate: number, p95Duration: number) =>
	breakdownRow("all", count, errorRate, p95Duration)

/** A daily `tracesTimeseriesQuery` bucket. */
const seriesRow = (bucket: string, count: number, errorRate: number) => ({
	...breakdownRow("", count, errorRate, 0),
	bucket,
	groupName: "all",
	estimatedSpanCount: count,
})

/**
 * Query context → wire rows, decoded through each query's real row schema.
 * Anything unlisted answers with no rows. Both windows of a summary or
 * namespace breakdown share one context, so they share one fixture.
 */
type WarehouseFixture = Readonly<Record<string, ReadonlyArray<Record<string, unknown>>>>

type SeenQuery = { context: string; sql: string }

const defaultFixture = {
	digestServiceOverviewCompare: [overviewRow],
	digestTracesSummary: [summaryRow(100, 0.02, 50)],
} satisfies WarehouseFixture

const makeWarehouseStub = (
	fixture: WarehouseFixture = defaultFixture,
	seen?: Array<SeenQuery>,
	/** Query contexts that should fail, simulating a warehouse blip. */
	failing: ReadonlySet<string> = new Set(),
) =>
	Layer.succeed(
		WarehouseQueryService,
		makeWarehouseServiceStub({
			compiledQuery: compiledQueryReading((compiled, options) => {
				const context = options?.context ?? ""
				seen?.push({ context, sql: compiled.sql })
				if (failing.has(context)) {
					return Effect.fail(
						new WarehouseQueryError({
							message: `stubbed failure for ${context}`,
							pipeName: context,
						}),
					)
				}
				return Effect.succeed(fixture[context] ?? [])
			}),
		}),
	)

interface DirectoryMember {
	readonly role: string
	readonly customPermissions?: ReadonlyArray<Policy.Permission>
}

/**
 * Clerk's memberships by user id; without them the deployment has no directory (self-hosted).
 * `clerk.down` fails the org listing while set; `clerk.listings` counts them.
 */
const makeDirectory = (
	members?: ReadonlyMap<string, DirectoryMember>,
	clerk: { down: boolean; listings: number } = { down: false, listings: 0 },
) =>
	Layer.mock(OrgMembershipService)(
		members === undefined
			? { directory: "none" }
			: {
					directory: "clerk",
					orgGrants: () =>
						Effect.suspend(() => {
							clerk.listings++
							return clerk.down
								? Effect.fail(new AuthorizationUnavailableError({ message: "Clerk is down" }))
								: Effect.succeed(
										new Map(
											Arr.map(
												Arr.fromIterable(members),
												([userId, member]) =>
													[
														UserId.make(userId),
														Policy.grantsOf(
															[member.role],
															member.customPermissions,
														),
													] as const,
											),
										),
									)
						}),
				},
	)

const makeHarness = (
	fixture: WarehouseFixture = defaultFixture,
	seen?: Array<SeenQuery>,
	failing?: ReadonlySet<string>,
	directory?: ReadonlyMap<string, DirectoryMember>,
	clerk?: { down: boolean; listings: number },
	products: Layer.Layer<OrgProductService, never, Env> = OrgProductService.layer,
) => {
	const sends: string[] = []
	const messages: Array<{
		to: string
		html: string
		headers: Readonly<Record<string, string>>
		fromName: string | undefined
	}> = []
	const emailStub = Layer.succeed(EmailService, {
		isConfigured: true,
		send: (to, _subject, html, options) =>
			Effect.sync(() => {
				sends.push(to)
				messages.push({ to, html, headers: options?.headers ?? {}, fromName: options?.fromName })
			}),
	})
	const edgeCache = makeEdgeCacheService(makeMemoryBackend())
	const testDb = createTestDb(createdDbs)
	const base = testDb.layer.pipe(Layer.provideMerge(Env.layer), Layer.provide(testConfig()))
	const layer = Layer.effect(DigestService, DigestService.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				emailStub,
				products,
				makeWarehouseStub(fixture, seen, failing),
				Layer.succeed(EdgeCacheService, edgeCache),
				SecureRandom.layerWebCrypto,
				makeDirectory(directory, clerk),
			),
		),
		Layer.provideMerge(base),
	)
	return { sends, messages, layer, edgeCache }
}

const seedSub = (
	overrides: Partial<PG.InsertRowOf<typeof DigestSubscriptions>> & { email: string; id?: string },
) =>
	Effect.gen(function* () {
		const database = yield* Database
		const id = overrides.id ?? randomUUID()
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(DigestSubscriptions).values({
					id,
					orgId: OrgId.make("org_digest_test"),
					userId: `user-${id}`,
					enabled: true,
					dayOfWeek: 1,
					timezone: "UTC",
					createdAt: TICK_MS,
					updatedAt: TICK_MS,
					...overrides,
				}),
			),
		)
		return id
	})

const getSub = (id: string) =>
	Effect.gen(function* () {
		const database = yield* Database
		const rows = yield* database.execute((db) =>
			db.run(
				PG.from(DigestSubscriptions)
					.select()
					.where(($) => [$.id.eq(id)]),
			),
		)
		const row = rows[0]
		if (row === undefined) {
			return yield* Effect.die(`subscription ${id} not found`)
		}
		return row
	})

describe("DigestService.runDigestTick", () => {
	it.effect("sends exactly one email per due subscription and records timestamps", () => {
		const { sends, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const aId = yield* seedSub({ email: "a@example.com" })
			const bId = yield* seedSub({ email: "b@example.com" })

			const digest = yield* DigestService
			const result = yield* digest.runDigestTick()

			assert.deepStrictEqual(sends.sort(), ["a@example.com", "b@example.com"])
			assert.strictEqual(result.sentCount, 2)
			assert.strictEqual(result.errorCount, 0)

			for (const id of [aId, bId]) {
				const row = yield* getSub(id)
				assert.strictEqual(row.lastSentAt, TICK_MS)
				assert.strictEqual(row.lastAttemptedAt, TICK_MS)
			}
		}).pipe(Effect.provide(layer))
	})

	it.effect("sends only to subscribers whose role still reads telemetry", () => {
		const directory = new Map<string, DirectoryMember>([
			["user-reader", { role: "org:custom", customPermissions: ["telemetry:read"] }],
			["user-blind", { role: "org:custom", customPermissions: ["billing:manage"] }],
		])
		const { sends, layer } = makeHarness(defaultFixture, undefined, undefined, directory)
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			yield* seedSub({ email: "reader@example.com", userId: "user-reader" })
			yield* seedSub({ email: "blind@example.com", userId: "user-blind" })
			yield* seedSub({ email: "departed@example.com", userId: "user-departed" })

			const digest = yield* DigestService
			const result = yield* digest.runDigestTick()

			assert.deepStrictEqual(sends, ["reader@example.com"])
			assert.strictEqual(result.sentCount, 1)
		}).pipe(Effect.provide(layer))
	})

	it.effect("lists the org once a tick, and leaves the window open when the listing fails", () => {
		const directory = new Map<string, DirectoryMember>([
			["user-a", { role: "org:member" }],
			["user-b", { role: "org:member" }],
		])
		const clerk = { down: true, listings: 0 }
		const { sends, layer } = makeHarness(defaultFixture, undefined, undefined, directory, clerk)
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const aId = yield* seedSub({ email: "a@example.com", userId: "user-a" })
			yield* seedSub({ email: "b@example.com", userId: "user-b" })
			const digest = yield* DigestService

			const failed = yield* digest.runDigestTick()
			assert.deepStrictEqual([sends, failed.sentCount, clerk.listings], [[], 0, 1])
			// Not claimed, so the next tick that day tries again.
			assert.strictEqual((yield* getSub(aId)).lastAttemptedAt, null)

			clerk.down = false
			yield* TestClock.setTime(TICK_MS + 15 * 60 * 1000)
			const retried = yield* digest.runDigestTick()
			assert.deepStrictEqual(sends.sort(), ["a@example.com", "b@example.com"])
			assert.deepStrictEqual([retried.sentCount, clerk.listings], [2, 2])
		}).pipe(Effect.provide(layer))
	})

	it.effect("sends only to subscribers whose own day, hour and zone have come round", () => {
		const { sends, layer } = makeHarness()
		return Effect.gen(function* () {
			// 09:00 UTC Monday is 11:00 in Berlin, 02:00 in Los Angeles and 18:00 Monday in Tokyo.
			yield* TestClock.setTime(TICK_MS)
			yield* seedSub({ email: "berlin@example.com", timezone: "Europe/Berlin", sendHour: 10 })
			yield* seedSub({ email: "la@example.com", timezone: "America/Los_Angeles", sendHour: 9 })
			yield* seedSub({ email: "tokyo@example.com", timezone: "Asia/Tokyo", dayOfWeek: 2, sendHour: 0 })

			const digest = yield* DigestService
			yield* digest.runDigestTick()

			assert.deepStrictEqual(sends, ["berlin@example.com"])
		}).pipe(Effect.provide(layer))
	})

	it.effect("does not re-send to a sub already attempted today when another sub is claimed", () => {
		const { sends, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			// B was attempted earlier today but its lastSentAt never landed
			// (e.g. bookkeeping write failed after the email went out). It still
			// looks "due" by lastSentAt but must NOT be claimed again today.
			yield* seedSub({
				email: "b@example.com",
				lastAttemptedAt: TICK_MS - 15 * 60 * 1000,
			})
			// D is a fresh subscription (never attempted) — claimable.
			yield* seedSub({ email: "d@example.com" })

			const digest = yield* DigestService
			const result = yield* digest.runDigestTick()

			assert.deepStrictEqual(sends, ["d@example.com"])
			assert.strictEqual(result.sentCount, 1)
			assert.strictEqual(result.errorCount, 0)
		}).pipe(Effect.provide(layer))
	})

	it.effect("sends nothing to an org that ingested no data this week", () => {
		const { sends, layer } = makeHarness({})
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const id = yield* seedSub({ email: "a@example.com" })

			const digest = yield* DigestService
			const result = yield* digest.runDigestTick()

			assert.deepStrictEqual(sends, [])
			assert.strictEqual(result.sentCount, 0)
			assert.strictEqual(result.errorCount, 0)

			// Claimed for the day so later ticks don't re-query, but never marked sent.
			const row = yield* getSub(id)
			assert.strictEqual(row.lastSentAt, null)
			assert.strictEqual(row.lastAttemptedAt, TICK_MS)
		}).pipe(Effect.provide(layer))
	})

	it.effect("sends nothing to an org that only had data the previous week", () => {
		const { sends, layer } = makeHarness({
			digestServiceOverviewCompare: [overview({ serviceName: "checkout-api", period: "previous" })],
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			yield* seedSub({ email: "a@example.com" })

			const digest = yield* DigestService
			const result = yield* digest.runDigestTick()

			assert.deepStrictEqual(sends, [])
			assert.strictEqual(result.sentCount, 0)
		}).pipe(Effect.provide(layer))
	})

	it.effect("renders a bounded number of orgs per tick and leaves the rest for the next one", () => {
		const { sends, layer } = makeHarness()
		const orgCount = MAX_DIGEST_GROUPS_PER_TICK + 2
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			yield* Effect.forEach(Arr.range(1, orgCount), (n) =>
				seedSub({ email: `org${n}@example.com`, orgId: OrgId.make(`org_digest_${n}`) }),
			)

			const digest = yield* DigestService
			const first = yield* digest.runDigestTick()
			assert.strictEqual(first.sentCount, MAX_DIGEST_GROUPS_PER_TICK)

			yield* TestClock.adjust("15 minutes")
			const second = yield* digest.runDigestTick()
			assert.strictEqual(second.sentCount, 2)
			assert.strictEqual(new Set(sends).size, orgCount)
		}).pipe(Effect.provide(layer))
	})

	it.effect("quarantined orgs ahead in line do not use up the per-tick budget", () => {
		const { sends, layer, edgeCache } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const parkedIds = yield* Effect.forEach(Arr.range(1, MAX_DIGEST_GROUPS_PER_TICK), (n) =>
				Effect.gen(function* () {
					const orgId = `org_parked_${n}`
					yield* quarantineOrgWarehouse(edgeCache, orgId, TICK_MS)
					return yield* seedSub({ email: `parked${n}@example.com`, orgId: OrgId.make(orgId) })
				}),
			)
			yield* seedSub({ email: "healthy@example.com", orgId: OrgId.make("org_healthy") })

			const digest = yield* DigestService
			yield* digest.runDigestTick()

			assert.deepStrictEqual(sends, ["healthy@example.com"])
			const parked = yield* getSub(parkedIds[0] ?? "")
			assert.strictEqual(parked.lastAttemptedAt, null)
		}).pipe(Effect.provide(layer))
	})

	it.effect("a second tick the same day sends nothing", () => {
		const { sends, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			yield* seedSub({ email: "a@example.com" })

			const digest = yield* DigestService
			yield* digest.runDigestTick()
			assert.deepStrictEqual(sends, ["a@example.com"])

			yield* TestClock.setTime(TICK_MS + 15 * 60 * 1000)
			const second = yield* digest.runDigestTick()

			assert.deepStrictEqual(sends, ["a@example.com"])
			assert.strictEqual(second.sentCount, 0)
			assert.strictEqual(second.errorCount, 0)
		}).pipe(Effect.provide(layer))
	})

	it.effect("one local send window gets one attempt even when it crosses UTC midnight", () => {
		const { sends, layer } = makeHarness()
		return Effect.gen(function* () {
			// Monday 15:00 in Los Angeles is 22:00 UTC; the local Monday runs on past UTC midnight.
			const firstTickMs = Date.UTC(2026, 6, 6, 22, 0, 0)
			yield* TestClock.setTime(firstTickMs)
			const id = yield* seedSub({
				email: "la@example.com",
				timezone: "America/Los_Angeles",
				sendHour: 15,
			})

			const digest = yield* DigestService
			yield* digest.runDigestTick()
			assert.deepStrictEqual(sends, ["la@example.com"])

			// The email went out but the lastSentAt write was lost.
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.update(DigestSubscriptions)
						.set({ lastSentAt: null })
						.where(($) => [$.id.eq(id)]),
				),
			)

			// Tuesday 00:15 UTC is still Monday 17:15 in Los Angeles.
			yield* TestClock.setTime(Date.UTC(2026, 6, 7, 0, 15, 0))
			const second = yield* digest.runDigestTick()

			assert.deepStrictEqual(sends, ["la@example.com"])
			assert.strictEqual(second.sentCount, 0)
			assert.strictEqual((yield* getSub(id)).lastAttemptedAt, firstTickMs)
		}).pipe(Effect.provide(layer))
	})
})

describe("DigestService.unsubscribeByToken", () => {
	it.effect("a product's org gets its digest from the product, unsubscribing on the product's app", () => {
		const { messages, layer } = makeHarness(
			defaultFixture,
			undefined,
			undefined,
			undefined,
			undefined,
			OrgProductService.fixed({
				productId: Schema.decodeSync(ProductId)("acme"),
				name: "Acme",
				baseUrl: "https://app.acme.test",
				fromName: "Acme",
			}),
		)
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			yield* seedSub({ email: "a@example.com" })
			yield* (yield* DigestService).runDigestTick()
			const sent = Option.getOrUndefined(Arr.findFirst(messages, (m) => m.to === "a@example.com"))
			assert.isDefined(sent)
			assert.include(sent.html, "https://app.acme.test/unsubscribe?token=")
			assert.strictEqual(sent.fromName, "Acme")
		}).pipe(Effect.provide(layer))
	})

	it.effect("each recipient gets their own link, and it opts them out without a session", () => {
		const { messages, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const aId = yield* seedSub({ email: "a@example.com" })
			const bId = yield* seedSub({ email: "b@example.com" })

			const digest = yield* DigestService
			yield* digest.runDigestTick()

			const toA = Option.getOrUndefined(Arr.findFirst(messages, (m) => m.to === "a@example.com"))
			assert.isDefined(toA)
			const header = toA.headers["List-Unsubscribe"] ?? ""
			assert.strictEqual(toA.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click")
			const token = decodeURIComponent(/token=([^>]+)>/.exec(header)?.[1] ?? "")
			assert.include(toA.html, `/unsubscribe?token=${encodeURIComponent(token)}`)
			assert.notInclude(
				Option.getOrUndefined(Arr.findFirst(messages, (m) => m.to === "b@example.com"))?.html ?? "",
				encodeURIComponent(token),
			)

			const result = yield* digest.unsubscribeByToken(token)
			assert.strictEqual(result.kind, "digest")
			// Idempotent: a mail client and a human click may both arrive.
			yield* digest.unsubscribeByToken(token)

			const a = yield* getSub(aId)
			assert.strictEqual(a.enabled, false)
			assert.isNotNull(a.optedOutAt)
			assert.strictEqual(a.webAnalyticsEnabled, true)
			assert.strictEqual((yield* getSub(bId)).enabled, true)
		}).pipe(Effect.provide(layer))
	})

	it.effect("rejects a tampered token", () => {
		const { layer } = makeHarness()
		return Effect.gen(function* () {
			const digest = yield* DigestService
			const error = yield* digest.unsubscribeByToken(`digest.${randomUUID()}.forged`).pipe(Effect.flip)
			assert.strictEqual(error._tag, "@maple/http/errors/DigestUnsubscribeTokenInvalidError")
		}).pipe(Effect.provide(layer))
	})
})

const ORG_ID = OrgId.make("org_digest_test")

/**
 * The overview query groups by (serviceName, environment) and also carries a
 * namespace, so a service running in two environments arrives as two rows that
 * differ in nothing the old code looked at.
 */
const multiEnvFixture = {
	digestServiceOverviewCompare: [
		overview({
			serviceName: "api",
			environment: "production",
			serviceNamespace: "edge",
			estimatedSpanCount: 1_000_000,
			estimatedErrorCount: 4_000,
			p95LatencyMs: 120,
			period: "current",
		}),
		overview({
			serviceName: "api",
			environment: "staging",
			serviceNamespace: "edge",
			estimatedSpanCount: 5_000,
			estimatedErrorCount: 500,
			p95LatencyMs: 900,
			period: "current",
		}),
		overview({
			serviceName: "api",
			environment: "production",
			serviceNamespace: "edge",
			estimatedSpanCount: 900_000,
			estimatedErrorCount: 3_000,
			period: "previous",
		}),
		overview({
			serviceName: "api",
			environment: "staging",
			serviceNamespace: "edge",
			estimatedSpanCount: 4_500,
			estimatedErrorCount: 400,
			period: "previous",
		}),
	],
	digestTracesSummary: [summaryRow(1_005_000, 0.004, 130)],
	// True namespace grain — a service's traffic can be split across namespaces,
	// which is exactly what summing the overview rows could not express.
	digestNamespaceBreakdown: [
		breakdownRow("edge", 700_000, 0.003, 110),
		breakdownRow("checkout", 305_000, 0.006, 210),
	],
} satisfies WarehouseFixture

const findService = (props: WeeklyDigestProps, environment: string) => {
	const match = Option.getOrUndefined(Arr.findFirst(props.services, (s) => s.environment === environment))
	assert.isDefined(match, `no service row for environment ${environment}`)
	return match
}

describe("DigestService.generateDigestData", () => {
	it.effect("compares each service against its own environment, not the last row seen", () => {
		const { layer } = makeHarness(multiEnvFixture)
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID)

			// Keyed on the service name alone, production (1,000,000) would have
			// been compared against the staging previous row (4,500) — a +22,122%
			// chip on a service that actually grew 11%.
			const production = findService(props, "production")
			assert.deepStrictEqual(production.requestsDelta, {
				kind: "pct",
				value: ((1_000_000 - 900_000) / 900_000) * 100,
			})

			const staging = findService(props, "staging")
			assert.deepStrictEqual(staging.requestsDelta, {
				kind: "pct",
				value: ((5_000 - 4_500) / 4_500) * 100,
			})
		}).pipe(Effect.provide(layer))
	})

	it.effect("carries environment and namespace onto every service row", () => {
		const { layer } = makeHarness(multiEnvFixture)
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID)

			assert.deepStrictEqual(
				Arr.map(props.services, (s) => `${s.name}/${s.namespace}/${s.environment}`).sort(),
				["api/edge/production", "api/edge/staging"],
			)
		}).pipe(Effect.provide(layer))
	})

	it.effect("groups services by environment with per-group subtotals", () => {
		const { layer } = makeHarness(multiEnvFixture)
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID)

			assert.deepStrictEqual(
				Arr.map(props.environmentGroups, (g) => [g.environment, g.requests]),
				[
					["production", 1_000_000],
					["staging", 5_000],
				],
			)
			// With fewer services than the render cap the header total and the
			// visible rows coincide; the >10 case is covered separately.
			for (const group of props.environmentGroups) {
				assert.strictEqual(
					group.requests,
					Arr.reduce(group.services, 0, (sum, s) => sum + s.requests),
				)
			}
		}).pipe(Effect.provide(layer))
	})

	it.effect("breaks totals down by environment and by namespace", () => {
		const { layer } = makeHarness(multiEnvFixture)
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID)

			// Environment IS a grouping key on the overview query, so summing its
			// rows is exact.
			assert.deepStrictEqual(
				Arr.map(props.breakdown.environments, (r) => [r.label, r.requests]),
				[
					["production", 1_000_000],
					["staging", 5_000],
				],
			)
			// Namespace is NOT: the overview reports only a dominant `argMax`
			// namespace ("edge" on every row here), so summing those rows would file
			// all 1,005,000 requests under "edge". The namespace-grouped query shows
			// the traffic is really split with "checkout".
			assert.deepStrictEqual(
				Arr.map(props.breakdown.namespaces, (r) => [r.label, r.requests]),
				[
					["edge", 700_000],
					["checkout", 305_000],
				],
			)
		}).pipe(Effect.provide(layer))
	})

	it.effect("reports a service with no previous week as new rather than +100%", () => {
		const { layer } = makeHarness({
			...multiEnvFixture,
			digestServiceOverviewCompare: [
				overview({ serviceName: "fresh", estimatedSpanCount: 50_000, period: "current" }),
			],
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID)

			assert.deepStrictEqual(props.services[0]?.requestsDelta, { kind: "new" })
		}).pipe(Effect.provide(layer))
	})

	it.effect("suppresses a percentage computed off a negligible previous week", () => {
		const { layer } = makeHarness({
			...multiEnvFixture,
			digestServiceOverviewCompare: [
				overview({ serviceName: "spiky", estimatedSpanCount: 40_000, period: "current" }),
				overview({ serviceName: "spiky", estimatedSpanCount: 3, period: "previous" }),
			],
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID)

			// The honest answer is "+1,333,233%", which is not worth an email chip.
			assert.deepStrictEqual(props.services[0]?.requestsDelta, { kind: "none" })
		}).pipe(Effect.provide(layer))
	})

	it.effect("takes P95 from the merged-quantile summary, never a weighted mean", () => {
		const { layer } = makeHarness(multiEnvFixture)
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID)

			// A throughput-weighted mean of the per-service P95s (120ms at 1M and
			// 900ms at 5k) lands near 124ms. The summary row says 130ms, and that
			// is the only one of the two that is actually a quantile.
			assert.strictEqual(props.summary.p95Latency.valueMs, 130)
		}).pipe(Effect.provide(layer))
	})

	it.effect("uses sample-weighted counts, so requests match the sparkline's source", () => {
		const { layer } = makeHarness({
			...multiEnvFixture,
			digestDailySeries: [
				seriesRow("2026-06-29 00:00:00", 500_000, 0.004),
				seriesRow("2026-06-30 00:00:00", 505_000, 0.004),
			],
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID)

			// Both come from the same day-aligned window and the same weighted
			// count, so the bars add up to the headline number.
			assert.strictEqual(
				Arr.reduce(props.series, 0, (sum, point) => sum + point.requests),
				props.summary.requests.value,
			)
		}).pipe(Effect.provide(layer))
	})

	it.effect("scopes every warehouse query when the subscription names a slice", () => {
		const seen: Array<SeenQuery> = []
		const { layer } = makeHarness(multiEnvFixture, seen)
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID, {
				environments: ["production"],
				namespaces: ["edge"],
			})

			const scoped = Arr.filter(seen, (call) =>
				[
					"digestServiceOverviewCompare",
					"digestTracesSummary",
					"digestDailySeries",
					"digestNamespaceBreakdown",
				].includes(call.context),
			)
			assert.isAbove(scoped.length, 0)
			for (const call of scoped) {
				assert.include(call.sql, "DeploymentEnv IN ('production')")
				assert.include(call.sql, "ServiceNamespace IN ('edge')")
			}

			// `error_events` has a deployment env column but no namespace one.
			const errors = Option.getOrUndefined(
				Arr.findFirst(seen, (call) => call.context === "digestTopErrors"),
			)
			assert.include(errors?.sql, "DeploymentEnv IN ('production')")
			assert.notInclude(errors?.sql, "ServiceNamespace")

			// `service_usage` has neither column, so the scope is approximated by
			// service membership and the email says so.
			const usage = Option.getOrUndefined(
				Arr.findFirst(seen, (call) => call.context === "digestServiceUsageCompare"),
			)
			assert.include(usage?.sql, "ServiceName IN ('api')")
			assert.isTrue(props.ingestion.approximate)
			assert.deepStrictEqual(props.scope, { environments: ["production"], namespaces: ["edge"] })
		}).pipe(Effect.provide(layer))
	})

	it.effect("leaves an unscoped digest unfiltered and exact", () => {
		const seen: Array<SeenQuery> = []
		const { layer } = makeHarness(multiEnvFixture, seen)
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID)

			for (const call of seen) {
				assert.notInclude(call.sql, "DeploymentEnv IN")
				assert.notInclude(call.sql, "ServiceNamespace IN")
				assert.notInclude(call.sql, "ServiceName IN")
			}
			assert.isFalse(props.ingestion.approximate)
		}).pipe(Effect.provide(layer))
	})
})

describe("DigestService.generateDigestData — comparison identity", () => {
	it.effect("still matches a service whose dominant namespace changed week to week", () => {
		// `serviceOverviewQuery` reports `argMax(cServiceNamespace, …)` — the
		// busiest namespace, display metadata rather than row identity. Keying the
		// comparison on it made a service whose busiest namespace shifted look new.
		const { layer } = makeHarness({
			...multiEnvFixture,
			digestServiceOverviewCompare: [
				overview({
					serviceName: "api",
					serviceNamespace: "checkout",
					estimatedSpanCount: 1_000_000,
					period: "current",
				}),
				overview({
					serviceName: "api",
					serviceNamespace: "edge",
					estimatedSpanCount: 900_000,
					period: "previous",
				}),
			],
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID)

			assert.deepStrictEqual(props.services[0]?.requestsDelta, {
				kind: "pct",
				value: ((1_000_000 - 900_000) / 900_000) * 100,
			})
		}).pipe(Effect.provide(layer))
	})

	it.effect("compares whole environments, not the rendered top ten against everything", () => {
		// Twelve services in one environment: only ten are rendered, but the header
		// total and its delta must cover the environment, or a flat week reports a
		// decline purely because two rows did not fit.
		const many = (period: "current" | "previous") =>
			Array.from({ length: 12 }, (_, index) =>
				overview({
					serviceName: `svc-${index}`,
					estimatedSpanCount: 10_000,
					period,
				}),
			)
		const { layer } = makeHarness({
			...multiEnvFixture,
			digestServiceOverviewCompare: [...many("current"), ...many("previous")],
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID)

			const group = props.environmentGroups[0]
			assert.strictEqual(group?.services.length, 10, "renders the top ten")
			assert.strictEqual(group?.requests, 120_000, "but totals all twelve")
			assert.deepStrictEqual(group?.requestsDelta, { kind: "pct", value: 0 })
		}).pipe(Effect.provide(layer))
	})
})

describe("DigestService.generateDigestData — scope containment", () => {
	it.effect("scopes errors by service membership, not just by environment", () => {
		// `error_events` has no namespace column, so a namespace-only scope would
		// otherwise pull top errors from the whole org into a scoped digest.
		const seen: Array<SeenQuery> = []
		const { layer } = makeHarness(multiEnvFixture, seen)
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			yield* digest.generateDigestData(ORG_ID, { environments: [], namespaces: ["edge"] })

			const errors = Option.getOrUndefined(
				Arr.findFirst(seen, (call) => call.context === "digestTopErrors"),
			)
			assert.include(errors?.sql, "ServiceName IN ('api')")
			assert.notInclude(errors?.sql, "DeploymentEnv IN", "no environment in this scope")
		}).pipe(Effect.provide(layer))
	})

	it.effect("treats a scope that matches nothing as empty, not as unfiltered", () => {
		const seen: Array<SeenQuery> = []
		const { layer } = makeHarness({ ...multiEnvFixture, digestServiceOverviewCompare: [] }, seen)
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID, {
				environments: [],
				namespaces: ["nonexistent"],
			})

			// Dropping the filter here would have shown org-wide ingestion and
			// org-wide errors inside a digest claiming to cover one namespace.
			assert.isUndefined(
				Option.getOrUndefined(
					Arr.findFirst(seen, (call) => call.context === "digestServiceUsageCompare"),
				),
			)
			assert.isUndefined(
				Option.getOrUndefined(Arr.findFirst(seen, (call) => call.context === "digestTopErrors")),
			)
			assert.strictEqual(props.ingestion.totalBytes, 0)
			assert.deepStrictEqual(props.topErrors, [])
		}).pipe(Effect.provide(layer))
	})

	const errorRow = {
		fingerprintHash: "111",
		errorLabel: "Boom",
		sampleMessage: "Boom",
		count: 10,
		affectedServicesCount: 1,
		firstSeen: "2026-07-01 00:00:00",
		lastSeen: "2026-07-05 00:00:00",
		serviceNames: [],
	}

	it.effect("badges an error new only when the previous window genuinely lacks it", () => {
		const { layer } = makeHarness({
			...multiEnvFixture,
			digestTopErrors: [errorRow],
			digestPreviousErrors: [],
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID)

			assert.strictEqual(props.topErrors[0]?.isNew, true)
		}).pipe(Effect.provide(layer))
	})

	it.effect("does not badge every error new when the previous-window lookup fails", () => {
		const { layer } = makeHarness(
			{ ...multiEnvFixture, digestTopErrors: [errorRow], digestPreviousErrors: [] },
			undefined,
			new Set(["digestPreviousErrors"]),
		)
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const props = yield* digest.generateDigestData(ORG_ID)

			// A warehouse blip must not invent first-seen badges. Losing the badge is
			// the safe direction; the digest itself still sends.
			assert.strictEqual(props.topErrors[0]?.isNew, false)
		}).pipe(Effect.provide(layer))
	})
})

describe("DigestService.runDigestTick — stored scope handling", () => {
	it.effect("a malformed scope column widens that digest instead of aborting the tick", () => {
		const { sends, layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			yield* seedSub({ email: "broken@example.com", namespacesJson: "{not json" })
			yield* seedSub({ email: "fine@example.com" })

			const digest = yield* DigestService
			const result = yield* digest.runDigestTick()

			// A throw while partitioning subscriptions would have taken the healthy
			// subscriber down with the bad row.
			assert.deepStrictEqual(sends.sort(), ["broken@example.com", "fine@example.com"])
			assert.strictEqual(result.errorCount, 0)
		}).pipe(Effect.provide(layer))
	})
})

describe("DigestService — subscriber opt-out", () => {
	it.effect("the Clerk sweep re-enables a returning member but not one who opted out", () => {
		const { layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const database = yield* Database

			const optedOut = yield* seedSub({ email: "opted-out@example.com" })
			const departed = yield* seedSub({ email: "departed@example.com" })
			const optedOutUser = UserId.make(`user-${optedOut}`)
			const departedUser = UserId.make(`user-${departed}`)

			yield* digest.upsertSubscription(ORG_ID, optedOutUser, {
				email: "opted-out@example.com",
				enabled: false,
			})
			// What the sweep itself does to a member it no longer sees in the org.
			yield* database.execute((db) =>
				db.run(
					PG.update(DigestSubscriptions)
						.set({ enabled: false })
						.where(($) => [$.id.eq(departed)]),
				),
			)

			yield* digest.reconcileSubscriptions([
				{ orgId: ORG_ID, userId: optedOutUser, email: "opted-out@example.com" },
				{ orgId: ORG_ID, userId: departedUser, email: "departed@example.com" },
			])

			assert.strictEqual((yield* getSub(optedOut)).enabled, false)
			assert.strictEqual((yield* getSub(departed)).enabled, true)
		}).pipe(Effect.provide(layer))
	})

	it.effect("deleting a subscription records the opt-out instead of erasing it", () => {
		const { layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const id = yield* seedSub({ email: "gone@example.com" })
			const userId = UserId.make(`user-${id}`)

			yield* digest.deleteSubscription(ORG_ID, userId)
			yield* digest.reconcileSubscriptions([{ orgId: ORG_ID, userId, email: "gone@example.com" }])

			// A hard delete here would be undone by the very next sweep.
			const row = yield* getSub(id)
			assert.strictEqual(row.enabled, false)
			assert.notStrictEqual(row.optedOutAt, null)
		}).pipe(Effect.provide(layer))
	})
})

describe("digestRecipientsOf", () => {
	it("enrolls only members with an address whose role reads telemetry", () => {
		const member = (userId: string, role: string, publicMetadata: unknown = {}) => ({
			role,
			public_metadata: publicMetadata,
			public_user_data: { identifier: `${userId}@example.com`, user_id: userId },
		})
		const customRole = (list: ReadonlyArray<Policy.Permission>) => ({
			[Policy.MEMBERSHIP_ROLE_METADATA_KEY]: {
				id: "role_abcdefabcdef",
				permissions: Policy.encodePermissions(list),
			},
		})
		const recipients = digestRecipientsOf(ORG_ID, [
			member("user-analyst", "org:analyst"),
			member("user-reader", "org:custom", customRole(["telemetry:read"])),
			member("user-billing", "org:custom", customRole(["billing:manage"])),
			member("user-unset", "org:custom"),
			{ role: "org:admin", public_metadata: {} },
		])
		assert.deepStrictEqual(
			Arr.map(recipients, (recipient) => recipient.userId),
			["user-analyst", "user-reader"],
		)
	})
})

describe("DigestService.reconcileSubscriptions", () => {
	const subsOf = (orgId: OrgId) =>
		Effect.gen(function* () {
			const database = yield* Database
			return yield* database.execute((db) =>
				db.run(
					PG.from(DigestSubscriptions)
						.select()
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
		})

	it.effect("subscribes every member of every org, past one statement's worth of rows", () => {
		const { layer } = makeHarness()
		const otherOrg = OrgId.make("org_digest_other")
		const member = (orgId: OrgId, index: number) => ({
			orgId,
			userId: UserId.make(`user-${index}`),
			email: `member-${index}@example.com`,
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService

			yield* digest.reconcileSubscriptions([
				...Arr.makeBy(520, (index) => member(ORG_ID, index)),
				...Arr.makeBy(3, (index) => member(otherOrg, index)),
			])

			const first = yield* subsOf(ORG_ID)
			assert.strictEqual(new Set(Arr.map(first, (row) => row.userId)).size, 520)
			assert.strictEqual(new Set(Arr.map(first, (row) => row.id)).size, 520)
			assert.isTrue(
				Arr.every(
					first,
					(row) =>
						row.enabled &&
						row.dayOfWeek === 1 &&
						row.timezone === "UTC" &&
						row.createdAt === TICK_MS,
				),
			)
			assert.deepStrictEqual(Arr.map(yield* subsOf(otherOrg), (row) => row.email).sort(), [
				"member-0@example.com",
				"member-1@example.com",
				"member-2@example.com",
			])
		}).pipe(Effect.provide(layer))
	})

	it.effect("stops every digest of an org Clerk no longer lists", () => {
		const { layer } = makeHarness()
		const deletedOrg = OrgId.make("org_digest_deleted")
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			yield* digest.reconcileSubscriptions([
				{ orgId: deletedOrg, userId: UserId.make("user-gone"), email: "gone@example.com" },
				{ orgId: ORG_ID, userId: UserId.make("user-kept"), email: "kept@example.com" },
			])

			// The org is deleted: Clerk lists only the other one now.
			yield* digest.reconcileSubscriptions([
				{ orgId: ORG_ID, userId: UserId.make("user-kept"), email: "kept@example.com" },
			])

			const [gone] = yield* subsOf(deletedOrg)
			assert.strictEqual(gone?.enabled, false)
			assert.strictEqual(gone?.webAnalyticsEnabled, false)
			assert.isTrue(Arr.every(yield* subsOf(ORG_ID), (row) => row.enabled))
		}).pipe(Effect.provide(layer))
	})

	it.effect("updates a stored email and keeps one row for a member Clerk lists twice", () => {
		const { layer } = makeHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const digest = yield* DigestService
			const existing = yield* seedSub({
				email: "old@example.com",
				dayOfWeek: 4,
				timezone: "Europe/Berlin",
			})
			const existingUser = UserId.make(`user-${existing}`)
			const repeated = UserId.make("user-repeated")

			yield* digest.reconcileSubscriptions([
				{ orgId: ORG_ID, userId: repeated, email: "first@example.com" },
				{ orgId: ORG_ID, userId: existingUser, email: "new@example.com" },
				{ orgId: ORG_ID, userId: repeated, email: "second@example.com" },
			])

			// The sweep owns the email and nothing else on a row that already exists.
			const kept = yield* getSub(existing)
			assert.strictEqual(kept.email, "new@example.com")
			assert.strictEqual(kept.dayOfWeek, 4)
			assert.strictEqual(kept.timezone, "Europe/Berlin")
			const rows = Arr.filter(yield* subsOf(ORG_ID), (row) => row.userId === repeated)
			assert.deepStrictEqual(
				Arr.map(rows, (row) => row.email),
				["second@example.com"],
			)
		}).pipe(Effect.provide(layer))
	})
})
