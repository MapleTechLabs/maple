import { afterEach, assert, describe, it } from "@effect/vitest"
import { nth } from "@maple/backend/testing/nth"
import {
	ConfigProvider,
	Effect,
	Layer,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
	DateTime,
	Option,
} from "effect"
import { TestClock } from "effect/testing"
import * as VendorFake from "@maple/backend/testing/vendor-fake"
import { OrgId, UserId } from "@maple/domain/http"
import { SourceId, SupabaseProjectRef } from "@maple/primitives"
import { EnvTestLive } from "@maple/backend/testing/env-test-support"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import { SupabaseOAuthService } from "@maple/backend/services/auth/SupabaseOAuthService"
import { publicSourceId } from "@maple/backend/services/integrations/integration-sources"
import {
	FAKE_CLIENT_ID,
	FAKE_CLIENT_SECRET,
	type FakeLogRow,
	fakeProject,
	makeFakeSupabase,
} from "./supabase/__fixtures__/fake-supabase-api"
import sample from "./supabase/__fixtures__/supabase-logs-sample.json" with { type: "json" }
import { SupabaseConnectionService } from "./SupabaseConnectionService"
import { SupabaseLogsService } from "./SupabaseLogsService"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const config = {
	PORT: "3472",
	TINYBIRD_HOST: "https://api.tinybird.co",
	TINYBIRD_TOKEN: "test-token",
	MAPLE_AUTH_MODE: "self_hosted",
	MAPLE_ROOT_PASSWORD: "test-root-password",
	MAPLE_DEFAULT_ORG_ID: "default",
	MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64"),
	MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
	MAPLE_INGEST_PUBLIC_URL: "https://ingest.example.com",
	SUPABASE_OAUTH_CLIENT_ID: FAKE_CLIENT_ID,
	SUPABASE_OAUTH_CLIENT_SECRET: FAKE_CLIENT_SECRET,
}

const minute = 60_000
const NOW = Date.UTC(2026, 9, 21, 18, 0, 0)
/** Where a freshly enabled project starts, and where its first window ends. */
const ENABLED_FROM = NOW - 5 * minute
const HORIZON = NOW - minute

const IngestBody = Schema.Struct({
	resourceLogs: Schema.Array(
		Schema.Struct({
			resource: Schema.Struct({
				attributes: Schema.Array(
					Schema.Struct({
						key: Schema.String,
						value: Schema.Struct({ stringValue: Schema.String }),
					}),
				),
			}),
			scopeLogs: Schema.Array(
				Schema.Struct({
					logRecords: Schema.Array(
						Schema.Struct({
							timeUnixNano: Schema.String,
							severityText: Schema.String,
							body: Schema.Struct({ stringValue: Schema.String }),
							attributes: Schema.Array(
								Schema.Struct({
									key: Schema.String,
									value: Schema.Struct({ stringValue: Schema.String }),
								}),
							),
						}),
					),
				}),
			),
		}),
	),
})
const decodeIngestBody = Schema.decodeUnknownSync(Schema.fromJsonString(IngestBody))

const SampleRows = Schema.Struct({
	result: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			timestamp: Schema.String,
			source: Schema.String,
			event_message: Schema.String,
			log_attributes: Schema.Record(Schema.String, Schema.String),
		}),
	),
})
const sampleRows = Schema.decodeSync(SampleRows)(sample).result

/** A fake Supabase plus a fake ingest gateway that records each OTLP body it accepts. */
const makeWorld = () => {
	const supabase = makeFakeSupabase({
		projects: [fakeProject(REF_A, { name: "app" }), fakeProject(REF_B, { name: "billing" })],
	})
	const bodies: Array<typeof IngestBody.Type> = []
	const authorizations: Array<string | null> = []
	/** `failRequest` answers that request (1-based, counted across ticks) with a 503, once. */
	const ingest = {
		status: 200,
		bodies,
		authorizations,
		requests: 0,
		failRequest: 0,
		onRequest: undefined as (() => Promise<void> | void) | undefined,
	}
	const api = VendorFake.make({
		routes: [
			{
				respond: async (request) => {
					if (request.url.host !== "ingest.example.com") return undefined
					ingest.requests += 1
					await ingest.onRequest?.()
					if (ingest.requests === ingest.failRequest) return VendorFake.text("unavailable", 503)
					if (ingest.status >= 300) return VendorFake.text("unavailable", ingest.status)
					ingest.bodies.push(decodeIngestBody(request.body))
					ingest.authorizations.push(request.authorization)
					return VendorFake.json({})
				},
			},
			...supabase.routes,
		],
	})
	return { supabase, ingest, layer: api.layer }
}
type World = ReturnType<typeof makeWorld>

const makeLayer = (testDb: TestDb, world: World) =>
	Layer.mergeAll(
		SupabaseLogsService.layer,
		SupabaseConnectionService.layer,
		SupabaseOAuthService.layer,
	).pipe(
		Layer.provide(testDb.layer),
		Layer.provide(EnvTestLive),
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))),
		Layer.merge(world.layer),
	)

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
const asRef = Schema.decodeUnknownSync(SupabaseProjectRef)
const ORG = asOrgId("org_a")
const REF_A = "abcdefghijklmnopqrst"
const REF_B = "bcdefghijklmnopqrstu"

/** Connects Supabase through the OAuth callback's sequence and turns on logs for project A. */
const connectWithLogs = (world: World) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(NOW)
		const oauth = yield* SupabaseOAuthService
		const connection = yield* SupabaseConnectionService
		const { redirectUrl, state } = yield* oauth.startConnect(ORG, asUserId("user_a"), {
			callbackUrl: "https://api.example.com/api/integrations/supabase/callback",
		})
		world.supabase.state.codeChallenge = new URL(redirectUrl).searchParams.get("code_challenge")
		const granted = yield* oauth.completeConnect("code", state, {
			orgId: ORG,
			userId: asUserId("user_a"),
		})
		yield* connection.finalizeConnect(granted.orgId, granted.connectedByUserId, granted.organization)
		yield* connection.sync(granted.orgId)
		yield* (yield* SupabaseLogsService).setLogsEnabled(ORG, asRef(REF_A), true)
	})

const logsRow = (testDb: TestDb, ref = REF_A) =>
	Effect.promise(() =>
		queryFirstRow<{
			watermark: number | null
			boundary: Array<string>
			error: string | null
			polled: number | null
		}>(
			testDb,
			`SELECT (extract(epoch FROM logs_watermark_at) * 1000)::float8 AS watermark, logs_boundary_ids AS boundary,
			 logs_error AS error, (extract(epoch FROM logs_last_polled_at) * 1000)::float8 AS polled
			 FROM supabase_projects WHERE project_ref = $1`,
			[ref],
		),
	).pipe(Effect.map((row) => row!))

const logsCalls = (world: World, ref = REF_A) =>
	Arr.filter(
		world.supabase.state.calls,
		(call) => call.path === `/v1/projects/${ref}/analytics/endpoints/logs`,
	)

const sentRecords = (world: World) =>
	Arr.flatMap(world.ingest.bodies, (body) =>
		Arr.flatMap(body.resourceLogs, (resource) =>
			Arr.flatMap(resource.scopeLogs, (scope) => scope.logRecords),
		),
	)

const uidOf = (record: { attributes: ReadonlyArray<{ key: string; value: { stringValue: string } }> }) =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(record.attributes, (attribute) => attribute.key === "log.record.uid"),
			(attribute) => attribute.value.stringValue,
		),
	)

/** `2026-10-21T17:55:00.000000`-style column text for an epoch ms. */
const columnTime = (ms: number) => Str.replace("Z", "000")(DateTime.formatIso(DateTime.makeUnsafe(ms)))

const row = (id: string, ms: number, overrides: Partial<FakeLogRow> = {}): FakeLogRow => ({
	id,
	timestamp: columnTime(ms),
	source: "postgres_logs",
	event_message: `message ${id}`,
	log_attributes: { "parsed.error_severity": "LOG" },
	...overrides,
})

const run = <A, E>(
	testDb: TestDb,
	world: World,
	effect: Effect.Effect<A, E, SupabaseLogsService | SupabaseConnectionService | SupabaseOAuthService>,
) => effect.pipe(Effect.provide(makeLayer(testDb, world)))

describe("SupabaseLogsService", () => {
	it.effect(
		"the first poll reads the five minutes before enabling up to a minute ago and sends them as OTLP logs",
		() => {
			const testDb = createTestDb(trackedDbs)
			const world = makeWorld()
			const fixture = Option.getOrThrow(
				Arr.findFirst(
					sampleRows,
					(item) =>
						item.source === "postgres_logs" &&
						item.log_attributes["parsed.error_severity"] === "ERROR",
				),
			)
			world.supabase.state.logs = [
				row("too-old", ENABLED_FROM - 1),
				{ ...fixture, timestamp: "2026-10-21T17:55:30.123456" },
				row("too-new", HORIZON + 10),
			]
			return run(
				testDb,
				world,
				Effect.gen(function* () {
					yield* connectWithLogs(world)
					const summary = yield* (yield* SupabaseLogsService).pollAllOrgs
					assert.deepStrictEqual(summary, { orgs: 1, rows: 1, failures: 0, skipped: 0 })

					const [call] = logsCalls(world)
					assert.strictEqual(
						call?.search.get("sql"),
						"select id, timestamp, source, event_message, log_attributes from logs where timestamp >= '2026-10-21 17:55:00.000000' and timestamp < '2026-10-21 17:59:00.000000' order by timestamp asc, id asc limit 1000",
					)
					// Only project A opted in; B is never queried.
					assert.strictEqual(logsCalls(world, REF_B).length, 0)

					const records = sentRecords(world)
					assert.deepStrictEqual(Arr.map(records, uidOf), [fixture.id])
					assert.strictEqual(nth(records, 0).severityText, "ERROR")
					assert.strictEqual(
						nth(records, 0).timeUnixNano,
						`${(ENABLED_FROM + 30_000) / 1000}123456000`,
					)
					assert.strictEqual(nth(records, 0).body.stringValue, fixture.event_message)

					const sourceId = yield* Effect.promise(() =>
						queryFirstRow<{ source_id: string }>(
							testDb,
							"SELECT source_id FROM supabase_connections WHERE org_id = $1",
							[ORG],
						),
					)
					const resource = Rec.fromEntries(
						Arr.map(
							nth(nth(world.ingest.bodies, 0).resourceLogs, 0).resource.attributes,
							(attribute) => [attribute.key, attribute.value.stringValue],
						),
					)
					assert.deepStrictEqual(resource, {
						"service.name": "supabase",
						"supabase.project.ref": REF_A,
						"supabase.project.name": "app",
						"supabase.project.region": "us-east-1",
						"supabase.organization.slug": "jylmnjimcybytpydxgbu",
						maple_source_id: publicSourceId(Schema.decodeSync(SourceId)(sourceId!.source_id)),
					})
					assert.match(world.ingest.authorizations[0] ?? "", /^Bearer /)

					const after = yield* logsRow(testDb)
					assert.strictEqual(after.watermark, HORIZON)
					assert.deepStrictEqual(after.boundary, [])
					assert.strictEqual(after.polled, NOW)

					const status = yield* (yield* SupabaseConnectionService).getStatus(ORG)
					const project = Option.getOrThrow(
						Arr.findFirst(status.projects, (item) => item.ref === REF_A),
					)
					assert.deepStrictEqual(
						[project.logsEnabled, project.logsLastPolledAt, project.logsError],
						[true, NOW, null],
					)
				}),
			)
		},
	)

	it.effect("stops iterating immediately when lease.write returns false (lease lost mid-poll)", () =>
		Effect.gen(function* () {
			{
				// Case 1: lease lost between ingest chunks within a single page.
				const testDb = createTestDb(trackedDbs)
				const world = makeWorld()
				// 300 rows splits into 2 ingest chunks (INGEST_CHUNK = 250) on page 1.
				const windowStart = NOW - 130 * minute
				world.supabase.state.logs = Array.from({ length: 300 }, (_, index) =>
					row(`chunk_log_${Str.padStart(4, "0")(String(index))}`, windowStart + (index + 1) * 100),
				)
				yield* run(
					testDb,
					world,
					Effect.gen(function* () {
						yield* connectWithLogs(world)
						yield* Effect.promise(() =>
							executeSql(
								testDb,
								"UPDATE supabase_projects SET logs_watermark_at = to_timestamp($1 / 1000.0) WHERE project_ref = $2",
								[windowStart, REF_A],
							),
						)
						world.ingest.onRequest = async () => {
							if (world.ingest.requests === 1) {
								await executeSql(
									testDb,
									"UPDATE supabase_projects SET logs_lease_until = to_timestamp($1 / 1000.0) WHERE project_ref = $2",
									[NOW + 30 * minute, REF_A],
								)
							}
						}

						const summary = yield* (yield* SupabaseLogsService).pollAllOrgs
						// Stopped immediately after chunk 1's failed lease.write: no chunk 2, no page 2.
						assert.strictEqual(world.ingest.requests, 1)
						assert.strictEqual(logsCalls(world).length, 1)
						assert.strictEqual(summary.rows, 250)
					}),
				)
			}
			{
				// Case 2: lease lost at page completion before stepping to the next window.
				const testDb = createTestDb(trackedDbs)
				const world = makeWorld()
				const windowStart = NOW - 130 * minute
				world.supabase.state.logs = [
					row("page1_log", windowStart + minute),
					row("page2_log", NOW - 10 * minute),
				]
				yield* run(
					testDb,
					world,
					Effect.gen(function* () {
						yield* connectWithLogs(world)
						yield* Effect.promise(() =>
							executeSql(
								testDb,
								"UPDATE supabase_projects SET logs_watermark_at = to_timestamp($1 / 1000.0) WHERE project_ref = $2",
								[windowStart, REF_A],
							),
						)
						world.ingest.onRequest = async () => {
							if (world.ingest.requests === 1) {
								await executeSql(
									testDb,
									"UPDATE supabase_projects SET logs_lease_until = to_timestamp($1 / 1000.0) WHERE project_ref = $2",
									[NOW + 30 * minute, REF_A],
								)
							}
						}

						const summary = yield* (yield* SupabaseLogsService).pollAllOrgs
						// Stopped after page 1's failed lease.write: page 2 is never queried.
						assert.strictEqual(world.ingest.requests, 1)
						assert.strictEqual(logsCalls(world).length, 1)
						assert.strictEqual(summary.rows, 1)
					}),
				)
			}
		}),
	)
})
