import { afterEach, assert, describe, it } from "@effect/vitest"
import { nth } from "@maple/backend/testing/nth"
import {
	ConfigProvider,
	Effect,
	Exit,
	Fiber,
	Layer,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
	DateTime,
	Option,
} from "effect"
import { TestClock } from "effect/testing"
import { FetchHttpClient } from "effect/http"
import { OrgId, UserId } from "@maple/domain/http"
import { Env } from "@maple/backend/platform/Env"
import { cleanupTestDbs, createTestDb, queryFirstRow, type TestDb } from "@maple/backend/testing/test-pglite"
import { OrgIngestKeysService } from "@maple/backend/services/org/OrgIngestKeysService"
import { publicSourceId } from "@maple/backend/services/integrations/integration-sources"
import { SourceId } from "@maple/primitives"
import { nextWindow, RailwayMetricsService } from "./RailwayMetricsService"

const now = Date.UTC(2026, 9, 3, 12, 30, 30)
const minute = 60_000

describe("nextWindow", () => {
	it("backfills one hour on a fresh environment, ending two minutes behind now on a sample boundary", () => {
		const window = nextWindow(null, now)
		const end = Date.UTC(2026, 9, 3, 12, 28, 0)
		assert.deepStrictEqual(window, { startMs: end - 60 * minute, endMs: end })
	})

	it("continues from the watermark", () => {
		const watermark = Date.UTC(2026, 9, 3, 12, 20, 0)
		assert.deepStrictEqual(nextWindow(watermark, now), {
			startMs: watermark,
			endMs: Date.UTC(2026, 9, 3, 12, 28, 0),
		})
	})

	it("returns null when the environment is caught up", () => {
		assert.strictEqual(nextWindow(Date.UTC(2026, 9, 3, 12, 28, 0), now), null)
	})

	it("catches up a long gap six hours at a time from the watermark, skipping nothing", () => {
		const watermark = now - 48 * 60 * minute
		const window = nextWindow(watermark, now)
		assert.deepStrictEqual(window, {
			startMs: watermark,
			endMs: watermark + 6 * 60 * minute,
		})
	})
})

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
			MAPLE_INGEST_PUBLIC_URL: "https://ingest.test",
		}),
	)

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)

interface StubOptions {
	/** Response for any Railway call: "ok", a GraphQL auth error, or HTTP 429. */
	readonly railway?: "ok" | "unauthorized" | "rate_limited"
	readonly ingestStatus?: number
	/** Pages of the `projects` connection, served by cursor. Defaults to one page with `shop`. */
	readonly projectPages?: ReadonlyArray<ReadonlyArray<ProjectNode>>
	/** Runs before each Railway call is answered, e.g. to save a new token mid-poll. */
	readonly beforeRailway?: () => Promise<void>
}

interface ProjectNode {
	readonly id: string
	readonly name: string
	readonly environments: ReadonlyArray<{
		readonly id: string
		readonly name: string
		readonly isEphemeral: boolean
	}>
}

const SHOP: ProjectNode = {
	id: "prj_1",
	name: "shop",
	environments: [
		{ id: "env_prod", name: "production", isEphemeral: false },
		{ id: "env_pr", name: "pr-12", isEphemeral: true },
	],
}

const projectEdge = (project: ProjectNode) => ({
	node: {
		id: project.id,
		name: project.name,
		environments: { edges: Arr.map(project.environments, (node) => ({ node })) },
		services: { edges: [{ node: { id: "svc_api", name: "api" } }] },
	},
})

interface StubCalls {
	readonly railway: Array<{ readonly query: string; readonly authorization: string | null }>
	readonly ingest: Array<{ readonly body: unknown; readonly authorization: string | null }>
}

const decodeRequestBody = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			query: Schema.optionalKey(Schema.String),
			variables: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
		}),
	),
)

const IngestPayload = Schema.Struct({
	resourceMetrics: Schema.Array(
		Schema.Struct({
			resource: Schema.Struct({
				attributes: Schema.Array(
					Schema.Struct({
						key: Schema.String,
						value: Schema.Struct({ stringValue: Schema.String }),
					}),
				),
			}),
		}),
	),
})

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const stubFetch = (calls: StubCalls, options: StubOptions = {}) => {
	const stub = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
		const headers = new Headers(init?.headers)
		const text = await new Response(init?.body ?? null).text()
		const body = decodeRequestBody(text)
		if (new URL(url).host === "ingest.test") {
			calls.ingest.push({ body: text, authorization: headers.get("authorization") })
			return json({}, options.ingestStatus ?? 200)
		}
		const query = body.query ?? ""
		calls.railway.push({ query, authorization: headers.get("authorization") })
		await options.beforeRailway?.()
		if (options.railway === "rate_limited") {
			return new Response("slow down", { status: 429, headers: { "retry-after": "60" } })
		}
		if (options.railway === "unauthorized") return json({ errors: [{ message: "Not Authorized" }] })
		if (Str.includes("apiToken")(query)) {
			return json({ data: { apiToken: { workspaces: [{ id: "ws_1", name: "Acme" }] } } })
		}
		if (Str.includes("projects(")(query)) {
			const pages = options.projectPages ?? [[SHOP]]
			const cursor = Arr.findFirst(
				Rec.values(body.variables ?? {}),
				(value): value is string => typeof value === "string" && Str.startsWith("cursor_")(value),
			)
			const page = Option.match(cursor, {
				onNone: () => 0,
				onSome: (value) => Number(Str.slice("cursor_".length)(value)),
			})
			const hasNextPage = page + 1 < pages.length
			return json({
				data: {
					projects: {
						edges: Arr.map(pages[page] ?? [], projectEdge),
						pageInfo: { hasNextPage, endCursor: hasNextPage ? `cursor_${page + 1}` : null },
					},
				},
			})
		}
		// Inside the first poll's window [11:28, 12:28).
		const ts = Date.UTC(2026, 9, 3, 12, 0, 0) / 1000
		return json({
			data: {
				metrics: [
					{
						measurement: "CPU_USAGE",
						tags: { serviceId: "svc_api", deploymentInstanceId: "rep_1", region: null },
						values: [
							{ ts, value: 0.5 },
							{ ts: ts + 60, value: 0.75 },
						],
					},
				],
			},
		})
	}) as typeof fetch
	globalThis.fetch = stub
	return stub
}

const makeLayer = (testDb: TestDb, stub: typeof fetch) =>
	Layer.effect(RailwayMetricsService, RailwayMetricsService.make).pipe(
		Layer.provide(Layer.mergeAll(FetchHttpClient.layer, OrgIngestKeysService.layer)),
		Layer.provide(Layer.succeed(FetchHttpClient.Fetch, stub)),
		Layer.provide(testDb.layer),
		Layer.provide(Env.layer),
		Layer.provide(makeConfig()),
	)

const run = <A, E>(testDb: TestDb, stub: typeof fetch, effect: Effect.Effect<A, E, RailwayMetricsService>) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(now)
		return yield* effect
	}).pipe(Effect.provideService(FetchHttpClient.Fetch, stub), Effect.provide(makeLayer(testDb, stub)))

const resetWatermarks = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow(testDb, "UPDATE railway_environments SET watermark_at = NULL RETURNING id"),
	)

describe("RailwayMetricsService", () => {
	const orgId = asOrgId("org_railway")
	const userId = asUserId("user_1")

	it.effect("connect stores an encrypted token and discovers non-ephemeral environments", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: StubCalls = { railway: [], ingest: [] }
		const stub = stubFetch(calls)
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				const railway = yield* RailwayMetricsService
				const status = yield* railway.connect(orgId, userId, "  rw_token_123  ")
				assert.isTrue(status.connected)
				assert.strictEqual(status.workspaceNames, "Acme")
				assert.deepStrictEqual(
					Arr.map(status.environments, (environment) => [
						environment.environmentName,
						environment.serviceCount,
					]),
					[["production", 1]],
				)
				assert.isTrue(
					Arr.every(calls.railway, (call) => call.authorization === "Bearer rw_token_123"),
				)
				// The metrics probe ran before the token was saved.
				assert.isTrue(Arr.some(calls.railway, (call) => Str.includes("metrics(")(call.query)))
				// The first hour was pulled inline, so nothing waits on the cron.
				assert.isNotNull(nth(status.environments, 0).lastSyncedAt)
				assert.isNotNull(status.lastSyncedAt)
				const row = yield* Effect.promise(() =>
					queryFirstRow<{ token_ciphertext: string }>(
						testDb,
						"SELECT token_ciphertext FROM railway_connections WHERE org_id = $1",
						[orgId],
					),
				)
				assert.notInclude(row!.token_ciphertext, "rw_token_123")
			}),
		)
	})

	it.effect("a reconnect keeps the connection's source and disconnect removes it", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: StubCalls = { railway: [], ingest: [] }
		const sourceIds = () =>
			Effect.promise(() =>
				testDb.pglite.query<{ id: string }>(
					"SELECT s.id FROM sources s JOIN railway_connections c ON c.source_id = s.id",
				),
			).pipe(Effect.map((result) => Arr.map(result.rows, (row) => row.id)))
		return run(
			testDb,
			stubFetch(calls),
			Effect.gen(function* () {
				const railway = yield* RailwayMetricsService
				yield* railway.connect(orgId, userId, "rw_token_123")
				const first = yield* sourceIds()
				assert.lengthOf(first, 1)
				yield* railway.connect(orgId, userId, "rw_token_456")
				assert.deepStrictEqual(yield* sourceIds(), first)

				yield* railway.disconnect(orgId)
				const left = yield* Effect.promise(() =>
					testDb.pglite.query("SELECT id FROM sources WHERE kind = 'integration'"),
				)
				assert.deepStrictEqual(left.rows, [])
			}),
		)
	})

	it.effect("a paused source reads nothing and resumes from now", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: StubCalls = { railway: [], ingest: [] }
		return run(
			testDb,
			stubFetch(calls),
			Effect.gen(function* () {
				const railway = yield* RailwayMetricsService
				yield* railway.connect(orgId, userId, "rw_token_123")
				yield* resetWatermarks(testDb)
				yield* Effect.promise(() =>
					queryFirstRow(
						testDb,
						"UPDATE sources SET paused_at = now() WHERE kind = 'integration' RETURNING id",
					),
				)
				const before = { railway: calls.railway.length, ingest: calls.ingest.length }

				const summary = yield* railway.pollOrg(orgId)
				assert.strictEqual(summary.skipped, "source paused")
				assert.deepStrictEqual({ railway: calls.railway.length, ingest: calls.ingest.length }, before)
				const environment = yield* Effect.promise(() =>
					queryFirstRow<{ watermark_at: Date }>(
						testDb,
						"SELECT watermark_at FROM railway_environments WHERE environment_id = 'env_prod'",
					),
				)
				// Nothing of the paused window is read after a resume.
				assert.strictEqual(
					DateTime.toEpochMillis(DateTime.makeUnsafe(environment!.watermark_at)),
					Date.UTC(2026, 9, 3, 12, 28, 0),
				)
			}),
		)
	})

	it.effect("connect rejects a token Railway does not accept", () => {
		const testDb = createTestDb(trackedDbs)
		const stub = stubFetch({ railway: [], ingest: [] }, { railway: "unauthorized" })
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				const railway = yield* RailwayMetricsService
				const exit = yield* Effect.exit(railway.connect(orgId, userId, "rw_bad_token"))
				assert.isTrue(Exit.isFailure(exit))
				const status = yield* railway.getStatus(orgId)
				assert.isFalse(status.connected)
			}),
		)
	})

	it.effect("connect ships the first hour to ingest and advances the watermark", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: StubCalls = { railway: [], ingest: [] }
		const stub = stubFetch(calls)
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				const railway = yield* RailwayMetricsService
				yield* railway.connect(orgId, userId, "rw_token_123")
				assert.strictEqual(calls.ingest.length, 1)
				assert.match(nth(calls.ingest, 0).authorization ?? "", /^Bearer maple_pk_/)
				const source = yield* Effect.promise(() =>
					queryFirstRow<{ id: string; name: string }>(
						testDb,
						"SELECT id, name FROM sources WHERE platform = 'railway'",
					),
				)
				assert.isDefined(source)
				const payload = Schema.decodeUnknownSync(Schema.fromJsonString(IngestPayload))(
					nth(calls.ingest, 0).body,
				)
				const stamped = Arr.map(payload.resourceMetrics, (resource) =>
					Option.getOrUndefined(
						Option.map(
							Arr.findFirst(
								resource.resource.attributes,
								(attr) => attr.key === "maple_source_id",
							),
							(attr) => attr.value.stringValue,
						),
					),
				)
				assert.isAbove(stamped.length, 0)
				const expected = publicSourceId(Schema.decodeSync(SourceId)(source.id))
				assert.deepStrictEqual(
					stamped,
					Arr.map(stamped, () => expected),
				)

				const environment = yield* Effect.promise(() =>
					queryFirstRow<{ watermark_at: Date }>(
						testDb,
						"SELECT watermark_at FROM railway_environments WHERE environment_id = 'env_prod'",
					),
				)
				assert.strictEqual(
					DateTime.toEpochMillis(DateTime.makeUnsafe(environment!.watermark_at)),
					Date.UTC(2026, 9, 3, 12, 28, 0),
				)

				// Caught up: a poll in the same minute makes no Railway calls.
				const again = yield* railway.pollOrg(orgId)
				assert.strictEqual(again.callsMade, 0)
				assert.strictEqual(calls.ingest.length, 1)
			}),
		)
	})

	it.effect("sync polls a behind environment now and returns the refreshed status", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: StubCalls = { railway: [], ingest: [] }
		const stub = stubFetch(calls)
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				const railway = yield* RailwayMetricsService
				yield* railway.connect(orgId, userId, "rw_token_123")
				yield* resetWatermarks(testDb)
				const status = yield* railway.sync(orgId)
				assert.strictEqual(calls.ingest.length, 2)
				assert.isNotNull(nth(status.environments, 0).lastSyncedAt)
			}),
		)
	})

	it.effect("refuses to poll with a stored token that is not in the v2 envelope", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: StubCalls = { railway: [], ingest: [] }
		const stub = stubFetch(calls)
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				const railway = yield* RailwayMetricsService
				yield* railway.connect(orgId, userId, "rw_token_123")
				const stored = {
					ciphertext: Buffer.from("old").toString("base64"),
					iv: Buffer.alloc(12, 1).toString("base64"),
					tag: Buffer.alloc(16, 2).toString("base64"),
				}
				yield* Effect.promise(() =>
					queryFirstRow(
						testDb,
						`UPDATE railway_connections SET token_ciphertext = $1, token_iv = $2, token_tag = $3
						 WHERE org_id = $4 RETURNING id`,
						[stored.ciphertext, stored.iv, stored.tag, orgId],
					),
				)
				yield* resetWatermarks(testDb)
				const before = calls.railway.length
				const error = yield* railway.pollOrg(orgId).pipe(Effect.flip)
				assert.strictEqual(error.message, "Failed to decrypt the Railway token")
				assert.strictEqual(calls.railway.length, before)
			}),
		)
	})

	it.effect("a rate-limited poll holds the lease and leaves the watermark alone", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: StubCalls = { railway: [], ingest: [] }
		return Effect.gen(function* () {
			const okStub = stubFetch(calls)
			yield* run(
				testDb,
				okStub,
				RailwayMetricsService.use((railway) => railway.connect(orgId, userId, "rw_token_123")),
			)
			// Connect already caught up; put the environment behind so the poll has work to do.
			yield* resetWatermarks(testDb)
			const limitedStub = stubFetch(calls, { railway: "rate_limited" })
			// The SDK retries a 429 with backoff before giving up; let its sleeps elapse.
			const summary = yield* run(
				testDb,
				limitedStub,
				Effect.gen(function* () {
					const fiber = yield* Effect.forkChild(
						RailwayMetricsService.use((railway) => railway.pollOrg(orgId)),
					)
					yield* TestClock.adjust("1 minute")
					return yield* Fiber.join(fiber)
				}),
			)
			assert.strictEqual(summary.failures, 1)
			const rows = yield* Effect.promise(() =>
				Promise.all([
					queryFirstRow<{ hold_until: Date | null }>(
						testDb,
						"SELECT hold_until FROM railway_connections WHERE org_id = $1",
						[orgId],
					),
					queryFirstRow<{ watermark_at: Date | null }>(
						testDb,
						"SELECT watermark_at FROM railway_environments WHERE environment_id = 'env_prod'",
					),
				]),
			)
			assert.isAbove(
				DateTime.toEpochMillis(DateTime.makeUnsafe(rows[0]!.hold_until!)),
				now + 10 * minute,
			)
			assert.isNull(rows[1]!.watermark_at)
			const held = yield* run(
				testDb,
				limitedStub,
				RailwayMetricsService.use((railway) => railway.pollOrg(orgId)),
			)
			assert.strictEqual(held.skipped, "lease held")
		})
	})

	for (const ingestStatus of [401, 403]) {
		it.effect(`an ingest ${ingestStatus} holds the lease instead of re-posting every tick`, () => {
			const testDb = createTestDb(trackedDbs)
			const calls: StubCalls = { railway: [], ingest: [] }
			return Effect.gen(function* () {
				const okStub = stubFetch(calls)
				yield* run(
					testDb,
					okStub,
					RailwayMetricsService.use((railway) => railway.connect(orgId, userId, "rw_token_123")),
				)
				yield* resetWatermarks(testDb)
				const refusedStub = stubFetch(calls, { ingestStatus })
				const summary = yield* run(
					testDb,
					refusedStub,
					RailwayMetricsService.use((railway) => railway.pollOrg(orgId)),
				)
				assert.strictEqual(summary.failures, 1)
				assert.strictEqual(calls.ingest.length, 2)
				const connection = yield* Effect.promise(() =>
					queryFirstRow<{ hold_until: Date | null }>(
						testDb,
						"SELECT hold_until FROM railway_connections WHERE org_id = $1",
						[orgId],
					),
				)
				assert.isAbove(
					DateTime.toEpochMillis(DateTime.makeUnsafe(connection!.hold_until!)),
					now + 30 * minute,
				)
				const held = yield* run(
					testDb,
					refusedStub,
					RailwayMetricsService.use((railway) => railway.pollOrg(orgId)),
				)
				assert.strictEqual(held.skipped, "lease held")
				assert.strictEqual(calls.ingest.length, 2)
			})
		})
	}

	it.effect("a token rejected while polling pauses the connection", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: StubCalls = { railway: [], ingest: [] }
		return Effect.gen(function* () {
			const okStub = stubFetch(calls)
			yield* run(
				testDb,
				okStub,
				RailwayMetricsService.use((railway) => railway.connect(orgId, userId, "rw_token_123")),
			)
			// Connect already caught up; put the environment behind so the poll has work to do.
			yield* resetWatermarks(testDb)
			const revokedStub = stubFetch(calls, { railway: "unauthorized" })
			yield* run(
				testDb,
				revokedStub,
				RailwayMetricsService.use((railway) => railway.pollOrg(orgId)),
			)
			const status = yield* run(
				testDb,
				revokedStub,
				RailwayMetricsService.use((railway) => railway.getStatus(orgId)),
			)
			assert.isTrue(status.authFailed)
			const all = yield* run(
				testDb,
				revokedStub,
				RailwayMetricsService.use((railway) => railway.pollAllOrgs),
			)
			assert.strictEqual(all.orgs, 0)
		})
	})

	it.effect("a rejected token neither pauses nor marks a token saved while the poll ran", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: StubCalls = { railway: [], ingest: [] }
		return Effect.gen(function* () {
			yield* run(
				testDb,
				stubFetch(calls),
				RailwayMetricsService.use((railway) => railway.connect(orgId, userId, "rw_token_123")),
			)
			yield* resetWatermarks(testDb)
			const savedMidPoll = stubFetch(calls, {
				railway: "unauthorized",
				beforeRailway: async () => {
					await testDb.pglite.query(
						"UPDATE railway_connections SET token_ciphertext = 'saved-mid-poll'",
					)
				},
			})
			yield* run(
				testDb,
				savedMidPoll,
				RailwayMetricsService.use((railway) => railway.pollOrg(orgId)),
			)
			const row = yield* Effect.promise(() =>
				queryFirstRow<{
					auth_failed_at: Date | null
					last_error: string | null
					disconnected_at: Date | null
				}>(
					testDb,
					"SELECT c.auth_failed_at, c.last_error, s.disconnected_at FROM railway_connections c JOIN sources s ON s.id = c.source_id",
				),
			)
			assert.isNull(row!.auth_failed_at)
			assert.isNull(row!.last_error)
			assert.isNull(row!.disconnected_at)
		})
	})

	it.effect("a pass that fails after a new token is saved leaves the new token's source alone", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: StubCalls = { railway: [], ingest: [] }
		return Effect.gen(function* () {
			yield* run(
				testDb,
				stubFetch(calls),
				RailwayMetricsService.use((railway) => railway.connect(orgId, userId, "rw_token_123")),
			)
			yield* resetWatermarks(testDb)
			const refusedAfterSave = stubFetch(calls, {
				ingestStatus: 403,
				beforeRailway: async () => {
					await testDb.pglite.query(
						"UPDATE railway_connections SET token_ciphertext = 'saved-mid-poll'",
					)
				},
			})
			yield* run(
				testDb,
				refusedAfterSave,
				RailwayMetricsService.use((railway) => railway.pollOrg(orgId)),
			)
			const source = yield* Effect.promise(() =>
				queryFirstRow<{ last_poll_error: string | null }>(
					testDb,
					"SELECT s.last_poll_error FROM sources s JOIN railway_connections c ON c.source_id = s.id",
				),
			)
			assert.isNull(source!.last_poll_error)
		})
	})

	it.effect("each tick reports onto the source and a reconnect clears a rejected token", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: StubCalls = { railway: [], ingest: [] }
		const readSource = () =>
			Effect.promise(() =>
				queryFirstRow<{
					last_poll_ok_at: Date | null
					last_poll_error: string | null
					disconnected_at: Date | null
				}>(
					testDb,
					"SELECT s.last_poll_ok_at, s.last_poll_error, s.disconnected_at FROM sources s JOIN railway_connections c ON c.source_id = s.id",
				),
			)
		const behindAndUnleased = Effect.promise(() =>
			queryFirstRow(
				testDb,
				"UPDATE railway_connections SET lease_until = NULL, hold_until = NULL RETURNING id",
			),
		).pipe(Effect.andThen(resetWatermarks(testDb)))
		return Effect.gen(function* () {
			const okStub = stubFetch(calls)
			const connect = RailwayMetricsService.use((railway) =>
				railway.connect(orgId, userId, "rw_token_123"),
			)
			yield* run(testDb, okStub, connect)
			const healthy = yield* readSource()
			assert.isNotNull(healthy!.last_poll_ok_at)
			assert.isNull(healthy!.last_poll_error)

			yield* behindAndUnleased
			const refusedStub = stubFetch(calls, { ingestStatus: 403 })
			yield* run(
				testDb,
				refusedStub,
				RailwayMetricsService.use((railway) => railway.pollOrg(orgId)),
			)
			const failed = yield* readSource()
			const connection = yield* Effect.promise(() =>
				queryFirstRow<{ last_error: string | null }>(
					testDb,
					"SELECT last_error FROM railway_connections",
				),
			)
			assert.isNotNull(failed!.last_poll_error)
			assert.strictEqual(failed!.last_poll_error, connection!.last_error)
			assert.isNull(failed!.disconnected_at)

			yield* behindAndUnleased
			const revokedStub = stubFetch(calls, { railway: "unauthorized" })
			yield* run(
				testDb,
				revokedStub,
				RailwayMetricsService.use((railway) => railway.pollOrg(orgId)),
			)
			const rejected = yield* readSource()
			assert.isNotNull(rejected!.disconnected_at)
			assert.match(rejected!.last_poll_error ?? "", /Reconnect Railway/)

			yield* run(testDb, stubFetch(calls), connect)
			const reconnected = yield* readSource()
			assert.isNull(reconnected!.disconnected_at)
			assert.isNull(reconnected!.last_poll_error)
		})
	})

	it.effect("discovery follows the projects cursor across pages", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: StubCalls = { railway: [], ingest: [] }
		const blog: ProjectNode = {
			id: "prj_2",
			name: "blog",
			environments: [{ id: "env_blog", name: "production", isEphemeral: false }],
		}
		const stub = stubFetch(calls, { projectPages: [[SHOP], [blog]] })
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				const railway = yield* RailwayMetricsService
				const status = yield* railway.connect(orgId, userId, "rw_token_123")
				assert.deepStrictEqual(
					Arr.map(status.environments, (environment) => environment.projectName),
					["blog", "shop"],
				)
			}),
		)
	})

	it.effect("a full environment page keeps the environments it could not see", () => {
		const testDb = createTestDb(trackedDbs)
		const calls: StubCalls = { railway: [], ingest: [] }
		const fullPage: ProjectNode = {
			...SHOP,
			environments: Array.from({ length: 100 }, (_, index) => ({
				id: `env_${index}`,
				name: `env-${index}`,
				isEphemeral: false,
			})),
		}
		const shortPage: ProjectNode = {
			...SHOP,
			environments: [{ id: "env_0", name: "env-0", isEphemeral: false }],
		}
		const hasProd = (status: {
			readonly environments: ReadonlyArray<{ readonly environmentId: string }>
		}) => Arr.some(status.environments, (environment) => environment.environmentId === "env_prod")
		return Effect.gen(function* () {
			const connect = RailwayMetricsService.use((railway) =>
				railway.connect(orgId, userId, "rw_token_123"),
			)
			yield* run(testDb, stubFetch(calls), connect)
			// A full page may be truncated, so env_prod (missing from it) stays enabled.
			assert.isTrue(
				hasProd(yield* run(testDb, stubFetch(calls, { projectPages: [[fullPage]] }), connect)),
			)
			// A short page is complete, so env_prod is disabled.
			assert.isFalse(
				hasProd(yield* run(testDb, stubFetch(calls, { projectPages: [[shortPage]] }), connect)),
			)
		})
	})
})
