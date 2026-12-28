import { afterEach, assert, describe, it } from "@effect/vitest"
import { nth } from "@maple/backend-testing/nth"
import {
	ConfigProvider,
	DateTime,
	Deferred,
	Effect,
	Fiber,
	Layer,
	Schema,
	Array as Arr,
	String as Str,
	Option,
} from "effect"
import { TestClock } from "effect/testing"
import { OrgId, UserId, SupabaseProjectUpdateRequest } from "@maple/domain/http"
import { SupabaseProjectRef } from "@maple/primitives"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import { SupabaseOAuthService } from "@maple/backend-integrations/oauth/SupabaseOAuthService"
import {
	FAKE_CLIENT_ID,
	FAKE_CLIENT_SECRET,
	type FakeCall,
	type FakeLogDrain,
	fakeProject,
	makeFakeSupabase,
} from "./supabase/__fixtures__/fake-supabase-api"
import { mapleDrainDescription, SupabaseConnectionService } from "./SupabaseConnectionService"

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

type Fake = ReturnType<typeof makeFakeSupabase>

const makeLayer = (testDb: TestDb, fake: Fake) =>
	Layer.mergeAll(SupabaseConnectionService.layer, SupabaseOAuthService.layer).pipe(
		Layer.provide(testDb.layer),
		Layer.provide(EnvTestLive),
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))),
		Layer.merge(fake.layer),
	)

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
const asRef = Schema.decodeUnknownSync(SupabaseProjectRef)
const ORG = asOrgId("org_a")
const USER = asUserId("user_a")

const REF_A = "abcdefghijklmnopqrst"
const REF_B = "bcdefghijklmnopqrstu"
const REF_C = "cdefghijklmnopqrstuv"
const OTHER_ORG_REF = "zyxwvutsrqponmlkjihg"

/** The callback's sequence: start, consent (the fake sees the PKCE challenge), exchange, bind. */
const finalize = (fake: Fake) =>
	Effect.gen(function* () {
		const oauth = yield* SupabaseOAuthService
		const connection = yield* SupabaseConnectionService
		const { redirectUrl, state } = yield* oauth.startConnect(ORG, asUserId("user_a"), {
			callbackUrl: "https://api.example.com/api/integrations/supabase/callback",
		})
		fake.state.codeChallenge = new URL(redirectUrl).searchParams.get("code_challenge")
		const granted = yield* oauth.completeConnect("code", state, {
			orgId: ORG,
			userId: asUserId("user_a"),
		})
		return yield* connection.finalizeConnect(
			granted.orgId,
			granted.connectedByUserId,
			granted.organization,
		)
	})

/** The callback, then the dashboard's sync once the popup reports success. */
const connect = (fake: Fake) =>
	Effect.gen(function* () {
		yield* finalize(fake)
		return yield* (yield* SupabaseConnectionService).sync(ORG)
	})

const projectRow = (testDb: TestDb, ref: string) =>
	Effect.promise(() =>
		queryFirstRow<{ name: string; status: string; metrics_enabled: boolean; removed_at: Date | null }>(
			testDb,
			"SELECT name, status, metrics_enabled, removed_at FROM supabase_projects WHERE project_ref = $1",
			[ref],
		),
	)

const sourceRow = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow<{
			platform: string
			kind: string
			name: string
			last_poll_ok_at: Date | null
			last_poll_error: string | null
			disconnected_at: Date | null
		}>(
			testDb,
			"SELECT s.platform, s.kind, s.name, s.last_poll_ok_at, s.last_poll_error, s.disconnected_at FROM sources s JOIN supabase_connections c ON c.source_id = s.id WHERE c.org_id = $1",
			["org_a"],
		),
	)

const apiCalls = (fake: Fake, path: string) =>
	Arr.filter(fake.state.calls, (call) => call.path === path).length

describe("SupabaseConnectionService", () => {
	it.effect("a sync that cannot run says why instead of looking done", () => {
		const testDb = createTestDb(trackedDbs)
		const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
		return Effect.gen(function* () {
			yield* connect(fake)
			yield* Effect.promise(() =>
				executeSql(testDb, "UPDATE supabase_connections SET discovery_lease_until = $1", [
					DateTime.formatIso(DateTime.makeUnsafe(60_000)),
				]),
			)
			const held = yield* Effect.flip((yield* SupabaseConnectionService).sync(ORG))
			assert.strictEqual(held._tag, "@maple/http/errors/IntegrationsUpstreamError")
			assert.include(held.message, "already running")
			assert.strictEqual(apiCalls(fake, "/v1/projects"), 1)
		}).pipe(Effect.provide(makeLayer(testDb, fake)))
	})

	it.effect("a sync that broke on Maple's side does not blame a slow Supabase", () => {
		const testDb = createTestDb(trackedDbs)
		const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
		return Effect.gen(function* () {
			yield* finalize(fake)
			yield* Effect.promise(() =>
				executeSql(testDb, "ALTER TABLE supabase_projects RENAME TO supabase_projects_gone"),
			)
			const failed = yield* Effect.flip((yield* SupabaseConnectionService).sync(ORG))
			assert.strictEqual(failed._tag, "@maple/http/errors/IntegrationsPersistenceError")
		}).pipe(Effect.provide(makeLayer(testDb, fake)))
	})

	it.effect("connect binds the granted organization, creates its source and discovers its projects", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(trackedDbs)
				const fake = makeFakeSupabase({
					projects: [
						fakeProject(REF_B, { name: "billing" }),
						fakeProject(REF_A, { name: "app" }),
						fakeProject(OTHER_ORG_REF, {
							organization_id: "otherorg",
							organization_slug: "otherorg",
						}),
					],
				})
				yield* Effect.gen(function* () {
					// The callback binds without discovering, so the popup never waits on Supabase's API.
					const bound = yield* finalize(fake)
					assert.isTrue(bound.connected)
					assert.isNull(bound.lastDiscoveryAt)
					assert.deepStrictEqual(bound.projects, [])
					assert.strictEqual(apiCalls(fake, "/v1/projects"), 0)

					const status = yield* (yield* SupabaseConnectionService).sync(ORG)
					assert.isTrue(status.connected)
					assert.isFalse(status.revoked)
					assert.strictEqual(status.organization?.name, "Acme")
					assert.strictEqual(status.connectedByUserId, "user_a")
					assert.strictEqual(status.lastDiscoveryAt, 0)
					assert.isNull(status.lastDiscoveryError)
					// Only the granted organization's projects, by name, metrics on and drains off by default.
					assert.deepStrictEqual(
						Arr.map(status.projects, (project) => [
							project.ref,
							project.name,
							project.metricsEnabled,
							project.logDrainEnabled,
						]),
						[
							[REF_A, "app", true, false],
							[REF_B, "billing", true, false],
						],
					)
					const source = yield* sourceRow(testDb)
					assert.strictEqual(source?.platform, "supabase")
					assert.strictEqual(source?.kind, "integration")
					assert.strictEqual(source?.name, "Supabase Acme")
					assert.isNotNull(source?.last_poll_ok_at ?? null)
				}).pipe(Effect.provide(makeLayer(testDb, fake)))
			}
			{
				// updateProject toggles metrics and rejects a project the org does not have
				const testDb = createTestDb(trackedDbs)
				const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
				yield* Effect.gen(function* () {
					const service = yield* SupabaseConnectionService
					yield* connect(fake)
					const status = yield* service.updateProject(
						ORG,
						USER,
						asRef(REF_A),
						new SupabaseProjectUpdateRequest({ metricsEnabled: false }),
					)
					assert.isFalse(status.projects[0]?.metricsEnabled ?? true)
					const error = yield* service
						.updateProject(
							ORG,
							USER,
							asRef(OTHER_ORG_REF),
							new SupabaseProjectUpdateRequest({ metricsEnabled: true }),
						)
						.pipe(Effect.flip)
					assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsNotFoundError")
				}).pipe(Effect.provide(makeLayer(testDb, fake)))
			}
		}),
	)

	it.effect("a revoked grant marks the connection revoked and later discoveries skip it", () => {
		const testDb = createTestDb(trackedDbs)
		const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
		return Effect.gen(function* () {
			const service = yield* SupabaseConnectionService
			yield* connect(fake)
			fake.state.validAccessTokens.clear()
			fake.state.refreshRevoked = true
			yield* TestClock.adjust("1 hour")
			const failed = yield* service.discoverOrg(ORG)
			assert.include(failed.error ?? "", "Reconnect Supabase")

			const status = yield* service.getStatus(ORG)
			assert.isTrue(status.revoked)
			assert.include(status.lastDiscoveryError ?? "", "Reconnect Supabase")
			// The project list stays as last seen rather than being emptied by a failed read.
			assert.strictEqual(status.projects.length, 1)
			assert.isNotNull((yield* sourceRow(testDb))?.disconnected_at ?? null)

			const callsBefore = fake.state.calls.length
			yield* TestClock.adjust("1 hour")
			const skipped = yield* service.discoverOrg(ORG)
			assert.strictEqual(skipped.skipped, "grant revoked")
			const all = yield* service.discoverAllOrgs
			assert.deepStrictEqual(all, { orgs: 1, discovered: 0, skipped: 1, failures: 0 })
			assert.strictEqual(fake.state.calls.length, callsBefore)
		}).pipe(Effect.provide(makeLayer(testDb, fake)))
	})

	it.effect("reconnecting to a different Supabase organization removes the old one's projects", () => {
		const testDb = createTestDb(trackedDbs)
		const fake = makeFakeSupabase({ projects: [fakeProject(REF_A), fakeProject(REF_B)] })
		return Effect.gen(function* () {
			yield* connect(fake)
			const other = { id: "otherorgidotherorgid", slug: "otherorg", name: "Other" }
			fake.state.organizations = [other]
			fake.state.projects = [
				fakeProject(REF_C, { organization_id: other.id, organization_slug: other.slug }),
			]
			yield* TestClock.adjust("1 minute")

			const status = yield* finalize(fake)
			assert.strictEqual(status.organization?.name, "Other")
			assert.deepStrictEqual(status.projects, [])
			assert.isNotNull((yield* projectRow(testDb, REF_A))?.removed_at ?? null)
			assert.isNotNull((yield* projectRow(testDb, REF_B))?.removed_at ?? null)
			// The new organization is due for the next sweep rather than waiting out the interval.
			assert.strictEqual((yield* (yield* SupabaseConnectionService).discoverAllOrgs).discovered, 1)
			assert.deepStrictEqual(
				Arr.map(
					(yield* (yield* SupabaseConnectionService).getStatus(ORG)).projects,
					(project) => project.ref,
				),
				[REF_C],
			)
		}).pipe(Effect.provide(makeLayer(testDb, fake)))
	})

	it.effect("reconnecting to the same organization keeps its projects", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(trackedDbs)
				const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
				yield* Effect.gen(function* () {
					yield* connect(fake)
					const status = yield* finalize(fake)
					assert.deepStrictEqual(
						Arr.map(status.projects, (project) => project.ref),
						[REF_A],
					)
				}).pipe(Effect.provide(makeLayer(testDb, fake)))
			}
			{
				// disconnect revokes the grant and removes the connection, projects, source and tokens
				const testDb = createTestDb(trackedDbs)
				const fake = makeFakeSupabase({ projects: [fakeProject(REF_A), fakeProject(REF_B)] })
				yield* Effect.gen(function* () {
					const service = yield* SupabaseConnectionService
					yield* connect(fake)
					assert.deepStrictEqual(yield* service.disconnect(ORG), {
						disconnected: true,
						drainsRemoved: true,
						grantRevoked: true,
					})
					assert.strictEqual(apiCalls(fake, "/v1/oauth/revoke"), 1)

					const counts = yield* Effect.promise(() =>
						queryFirstRow<{
							connections: number
							projects: number
							sources: number
							grants: number
						}>(
							testDb,
							`SELECT
						(SELECT count(*)::int FROM supabase_connections) AS connections,
						(SELECT count(*)::int FROM supabase_projects) AS projects,
						(SELECT count(*)::int FROM sources WHERE platform = 'supabase') AS sources,
						(SELECT count(*)::int FROM oauth_connections WHERE provider = 'supabase') AS grants`,
						),
					)
					assert.deepStrictEqual(counts, { connections: 0, projects: 0, sources: 0, grants: 0 })
					assert.isFalse((yield* service.getStatus(ORG)).connected)
					assert.deepStrictEqual(yield* service.disconnect(ORG), {
						disconnected: false,
						drainsRemoved: true,
						grantRevoked: true,
					})
				}).pipe(Effect.provide(makeLayer(testDb, fake)))
			}
		}),
	)
})

const drainRow = (testDb: TestDb, ref: string) =>
	Effect.promise(() =>
		queryFirstRow<{
			log_drain_enabled: boolean
			log_drain_id: string | null
			log_drain_source_id: string | null
			log_drain_error: string | null
			logs_enabled: boolean
		}>(
			testDb,
			"SELECT log_drain_enabled, log_drain_id, log_drain_source_id, log_drain_error, logs_enabled FROM supabase_projects WHERE project_ref = $1",
			[ref],
		),
	)

const tokenSourceCount = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow<{ count: number }>(
			testDb,
			"SELECT count(*)::int AS count FROM sources WHERE kind = 'token'",
		),
	).pipe(Effect.map((row) => row?.count ?? -1))

const drainCalls = (fake: Fake, method: string) =>
	Arr.filter(
		fake.state.calls,
		(call: FakeCall) => call.method === method && Str.includes("/analytics/log-drains")(call.path),
	)

const DrainBody = Schema.fromJsonString(
	Schema.Struct({
		data: Schema.Struct({
			type: Schema.String,
			attributes: Schema.Struct({
				name: Schema.String,
				backend_type: Schema.String,
				config: Schema.Struct({
					endpoint: Schema.String,
					protocol: Schema.String,
					gzip: Schema.Boolean,
					headers: Schema.Record(Schema.String, Schema.String),
				}),
			}),
		}),
	}),
)

/** Drains a customer set up in the Supabase dashboard, configs as the v2 list returns them. */
const DATADOG_DRAIN: FakeLogDrain = {
	id: "drain-datadog",
	attributes: {
		name: "soc2-archive",
		backend_type: "datadog",
		config: { api_key: "dd-secret-key", region: "US1" },
	},
}
const S3_DRAIN: FakeLogDrain = {
	id: "drain-s3",
	attributes: {
		name: "audit-bucket",
		backend_type: "s3",
		config: { s3_bucket: "acme-audit", access_key_id: "AKIA", secret_access_key: "s3-secret" },
	},
}
const MANUAL_MAPLE_DRAIN: FakeLogDrain = {
	id: "drain-manual-maple",
	attributes: {
		name: "maple by hand",
		backend_type: "otlp",
		config: {
			endpoint: "https://ingest.example.com/v1/logs",
			headers: { Authorization: "Bearer maple_src_handmade" },
		},
	},
}

describe("SupabaseConnectionService log drains", () => {
	it.effect(
		"enabling mints a logs-only token source, creates an OTLP drain that sends as it and stops polling",
		() =>
			Effect.gen(function* () {
				{
					const testDb = createTestDb(trackedDbs)
					const fake = makeFakeSupabase({ projects: [fakeProject(REF_A, { name: "app" })] })
					yield* Effect.gen(function* () {
						const service = yield* SupabaseConnectionService
						yield* connect(fake)
						yield* Effect.promise(() =>
							executeSql(
								testDb,
								"UPDATE supabase_projects SET logs_enabled = true WHERE project_ref = $1",
								[REF_A],
							),
						)
						const status = yield* service.updateProject(
							ORG,
							USER,
							asRef(REF_A),
							new SupabaseProjectUpdateRequest({
								logDrainEnabled: true,
							}),
						)

						const create = nth(drainCalls(fake, "POST"), 0)
						assert.strictEqual(create.path, `/v2/projects/${REF_A}/analytics/log-drains`)
						const body = Schema.decodeSync(DrainBody)(create.body)
						const authorization = body.data.attributes.config.headers.Authorization ?? ""
						assert.deepStrictEqual(
							{
								...body.data.attributes,
								config: { ...body.data.attributes.config, headers: {} },
							},
							{
								name: "Maple",
								backend_type: "otlp",
								config: {
									endpoint: "https://ingest.example.com/v1/logs",
									protocol: "http/protobuf",
									gzip: true,
									headers: {},
								},
							},
						)
						assert.strictEqual(body.data.type, "log_drain")
						assert.match(authorization, /^Bearer maple_src_/)

						const row = yield* drainRow(testDb, REF_A)
						const stored = fake.state.drains.get(REF_A) ?? []
						assert.isTrue(row?.log_drain_enabled ?? false)
						assert.strictEqual(row?.log_drain_id, stored[0]?.id)
						// The drain now delivers this project's logs, so polling them too would store them twice.
						assert.isFalse(row?.logs_enabled ?? true)
						const source = yield* Effect.promise(() =>
							queryFirstRow<{
								platform: string
								kind: string
								name: string
								key_prefix: string
								allowed_signals: unknown
								resource_attributes: unknown
							}>(
								testDb,
								"SELECT platform, kind, name, key_prefix, allowed_signals, resource_attributes FROM sources WHERE id = $1",
								[row?.log_drain_source_id ?? ""],
							),
						)
						assert.deepStrictEqual(
							{ platform: source?.platform, kind: source?.kind, name: source?.name },
							{ platform: "supabase", kind: "token", name: "Supabase logs: app" },
						)
						// The drain sends the token this source was minted with.
						assert.isTrue(Str.startsWith(`Bearer ${source?.key_prefix ?? "?"}`)(authorization))
						assert.deepStrictEqual(source?.allowed_signals, ["logs"])
						assert.deepStrictEqual(source?.resource_attributes, [
							{ key: "supabase.project.ref", value: REF_A, mode: "set" },
							{ key: "supabase.project.name", value: "app", mode: "set" },
							{ key: "service.name", value: "supabase", mode: "default" },
						])
						const project = nth(status.projects, 0)
						assert.deepStrictEqual(
							[
								project.logDrainEnabled,
								project.logDrainError,
								project.logDrainSourceId,
								project.logsEnabled,
							],
							[true, null, row?.log_drain_source_id, false],
						)
						assert.deepStrictEqual(
							Arr.map(project.logDrains, (drain) => [
								drain.name,
								drain.toMaple,
								drain.managedByMaple,
							]),
							[["Maple", true, true]],
						)
					}).pipe(Effect.provide(makeLayer(testDb, fake)))
				}
				{
					// on a Free plan the refused drain listing surfaces the plan error and creates nothing
					const testDb = createTestDb(trackedDbs)
					// Live 2026-10-22: Free answers the drain listing 403 before a create could answer 402.
					const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)], drainListStatus: 403 })
					yield* Effect.gen(function* () {
						const service = yield* SupabaseConnectionService
						yield* connect(fake)
						const error = yield* service
							.updateProject(
								ORG,
								USER,
								asRef(REF_A),
								new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
							)
							.pipe(Effect.flip)
						assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsPlanRequiredError")
						assert.strictEqual(error.message, "Log drains need a Supabase Pro plan or higher.")
						assert.strictEqual(drainCalls(fake, "POST").length, 0)
						assert.strictEqual(yield* tokenSourceCount(testDb), 0)
						assert.isFalse((yield* service.getStatus(ORG)).projects[0]?.logDrainEnabled ?? true)
					}).pipe(Effect.provide(makeLayer(testDb, fake)))
				}
			}),
	)

	it.effect("a Free plan 402 deletes the minted source and surfaces the plan error", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(trackedDbs)
				const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)], drainCreateStatus: 402 })
				yield* Effect.gen(function* () {
					const service = yield* SupabaseConnectionService
					yield* connect(fake)
					const error = yield* service
						.updateProject(
							ORG,
							USER,
							asRef(REF_A),
							new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
						)
						.pipe(Effect.flip)
					assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsPlanRequiredError")
					assert.strictEqual(error.message, "Log drains need a Supabase Pro plan or higher.")
					assert.strictEqual(yield* tokenSourceCount(testDb), 0)
					const row = yield* drainRow(testDb, REF_A)
					assert.deepStrictEqual(
						[row?.log_drain_enabled, row?.log_drain_id, row?.log_drain_source_id],
						[false, null, null],
					)
					// A create is never retried, so a slow success cannot become two drains.
					assert.strictEqual(drainCalls(fake, "POST").length, 1)
				}).pipe(Effect.provide(makeLayer(testDb, fake)))
			}
			{
				// a drain to Maple set up in Supabase blocks enabling, so logs are not stored twice
				const testDb = createTestDb(trackedDbs)
				const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
				fake.state.drains.set(REF_A, [MANUAL_MAPLE_DRAIN])
				yield* Effect.gen(function* () {
					const service = yield* SupabaseConnectionService
					yield* connect(fake)
					const error = yield* service
						.updateProject(
							ORG,
							USER,
							asRef(REF_A),
							new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
						)
						.pipe(Effect.flip)
					assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsValidationError")
					assert.include(error.message, `"maple by hand"`)
					assert.strictEqual(drainCalls(fake, "POST").length, 0)
					assert.strictEqual(yield* tokenSourceCount(testDb), 0)
				}).pipe(Effect.provide(makeLayer(testDb, fake)))
			}
			{
				// a create that fails after Supabase stored it is swept, so no drain is billed unrecorded
				const testDb = createTestDb(trackedDbs)
				const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
				fake.state.drains.set(REF_A, [DATADOG_DRAIN])
				fake.state.drainCreateFailsAfterStore = true
				yield* Effect.gen(function* () {
					const service = yield* SupabaseConnectionService
					yield* connect(fake)
					const error = yield* service
						.updateProject(
							ORG,
							USER,
							asRef(REF_A),
							new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
						)
						.pipe(Effect.flip)
					assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsUpstreamError")
					assert.deepStrictEqual(fake.state.drains.get(REF_A), [DATADOG_DRAIN])
					assert.strictEqual(yield* tokenSourceCount(testDb), 0)
					// A 5xx is transient for every other call, but a create is never retried.
					assert.strictEqual(drainCalls(fake, "POST").length, 1)
				}).pipe(Effect.provide(makeLayer(testDb, fake)))
			}
			{
				// another org's or deployment's Maple drain is treated as foreign and never swept
				const testDb = createTestDb(trackedDbs)
				const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
				const elsewhere: FakeLogDrain = {
					id: "drain-other-install",
					attributes: {
						name: "Maple",
						description: mapleDrainDescription("org_other", "ingest.eu.example.com"),
						backend_type: "otlp",
						config: { endpoint: "https://ingest.eu.example.com/v1/logs" },
					},
				}
				fake.state.drains.set(REF_A, [elsewhere])
				yield* Effect.gen(function* () {
					const service = yield* SupabaseConnectionService
					const connected = yield* connect(fake)
					assert.deepStrictEqual(
						Arr.map(nth(connected.projects, 0)?.logDrains, (drain) => [
							drain.managedByMaple,
							drain.toMaple,
						]),
						[[false, false]],
					)
					yield* service.updateProject(
						ORG,
						USER,
						asRef(REF_A),
						new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
					)
					const ids = Arr.map(fake.state.drains.get(REF_A) ?? [], (drain) => drain.id)
					assert.strictEqual(ids.length, 2)
					assert.include(ids, "drain-other-install")
				}).pipe(Effect.provide(makeLayer(testDb, fake)))
			}
		}),
	)

	it.effect("a disable that lands while the drain is being created wins, and the drain is undone", () => {
		const testDb = createTestDb(trackedDbs)
		const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
		return Effect.gen(function* () {
			const service = yield* SupabaseConnectionService
			yield* connect(fake)
			// The disable's write, as it lands between the create and the enable's final write.
			fake.state.afterDrainCreate = () =>
				executeSql(
					testDb,
					"UPDATE supabase_projects SET log_drain_enabled = false WHERE project_ref = $1 AND log_drain_id IS NULL",
					[REF_A],
				)
			const status = yield* service.updateProject(
				ORG,
				USER,
				asRef(REF_A),
				new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
			)
			assert.isFalse(status.projects[0]?.logDrainEnabled ?? true)
			assert.deepStrictEqual(fake.state.drains.get(REF_A), [])
			assert.strictEqual(yield* tokenSourceCount(testDb), 0)
		}).pipe(Effect.provide(makeLayer(testDb, fake)))
	})

	it.effect("reconnecting to another organization revokes the old projects' drain sources", () => {
		const testDb = createTestDb(trackedDbs)
		const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
		return Effect.gen(function* () {
			const service = yield* SupabaseConnectionService
			yield* connect(fake)
			yield* service.updateProject(
				ORG,
				USER,
				asRef(REF_A),
				new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
			)
			assert.strictEqual(yield* tokenSourceCount(testDb), 1)

			// A token source the customer made themselves, which the switch must leave alone.
			const drainSource = (yield* drainRow(testDb, REF_A))?.log_drain_source_id ?? ""
			const customerSource = "0b6f3d8e-7c51-4f0a-9d2e-5a1c3b4e6f70"
			yield* Effect.promise(async () => {
				await executeSql(testDb, "CREATE TEMP TABLE copied AS SELECT * FROM sources WHERE id = $1", [
					drainSource,
				])
				await executeSql(
					testDb,
					"UPDATE copied SET id = $1, key_hash = 'customer-hash', name = 'customer'",
					[customerSource],
				)
				await executeSql(testDb, "INSERT INTO sources SELECT * FROM copied")
			})

			const other = { id: "otherorgidotherorgid", slug: "otherorg", name: "Other" }
			fake.state.organizations = [other]
			fake.state.projects = []
			yield* TestClock.adjust("1 minute")
			yield* finalize(fake)
			const remaining = yield* Effect.promise(() =>
				queryFirstRow<{ ids: Array<string> }>(
					testDb,
					"SELECT array_agg(id) AS ids FROM sources WHERE kind = 'token'",
				),
			)
			assert.deepStrictEqual(remaining?.ids, [customerSource])
			const row = yield* drainRow(testDb, REF_A)
			assert.deepStrictEqual(
				[row?.log_drain_enabled, row?.log_drain_id, row?.log_drain_source_id],
				[false, null, null],
			)
		}).pipe(Effect.provide(makeLayer(testDb, fake)))
	})

	it.effect("turning polling on sees a drain to Maple set up since the last discovery", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(trackedDbs)
				const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
				yield* Effect.gen(function* () {
					const service = yield* SupabaseConnectionService
					yield* connect(fake)
					// A refused listing (Free plan) falls back to the snapshot, which knows no drain.
					fake.state.drainListStatus = 403
					yield* service.updateProject(
						ORG,
						USER,
						asRef(REF_A),
						new SupabaseProjectUpdateRequest({ logsEnabled: true }),
					)

					fake.state.drainListStatus = null
					fake.state.drains.set(REF_A, [MANUAL_MAPLE_DRAIN])
					const error = yield* service
						.updateProject(
							ORG,
							USER,
							asRef(REF_A),
							new SupabaseProjectUpdateRequest({ logsEnabled: true }),
						)
						.pipe(Effect.flip)
					assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsValidationError")
					// The live listing also refreshed the snapshot the card reads.
					const project = nth((yield* service.getStatus(ORG)).projects, 0)
					assert.deepStrictEqual(
						Arr.map(project.logDrains, (drain) => drain.id),
						[MANUAL_MAPLE_DRAIN.id],
					)
				}).pipe(Effect.provide(makeLayer(testDb, fake)))
			}
			{
				// discovery lists every project's drains by destination, never their secrets
				const testDb = createTestDb(trackedDbs)
				const fake = makeFakeSupabase({ projects: [fakeProject(REF_A), fakeProject(REF_B)] })
				fake.state.drains.set(REF_A, [DATADOG_DRAIN, S3_DRAIN])
				fake.state.drains.set(REF_B, [MANUAL_MAPLE_DRAIN])
				yield* Effect.gen(function* () {
					const status = yield* connect(fake)
					const byRef = new Map(Arr.map(status.projects, (project) => [project.ref, project]))
					assert.deepStrictEqual(byRef.get(asRef(REF_A))?.logDrains, [
						{
							id: "drain-datadog",
							name: "soc2-archive",
							backendType: "datadog",
							destination: "US1",
							toMaple: false,
							managedByMaple: false,
						},
						{
							id: "drain-s3",
							name: "audit-bucket",
							backendType: "s3",
							destination: "s3://acme-audit",
							toMaple: false,
							managedByMaple: false,
						},
					])
					assert.deepStrictEqual(byRef.get(asRef(REF_B))?.logDrains, [
						{
							id: "drain-manual-maple",
							name: "maple by hand",
							backendType: "otlp",
							destination: "ingest.example.com",
							toMaple: true,
							managedByMaple: false,
						},
					])
					assert.strictEqual(byRef.get(asRef(REF_A))?.logDrainsCheckedAt, 0)
					const stored = yield* Effect.promise(() =>
						queryFirstRow<{ text: string }>(
							testDb,
							"SELECT string_agg(log_drains_json::text, ' ') AS text FROM supabase_projects",
						),
					)
					for (const secret of ["dd-secret-key", "s3-secret", "maple_src_handmade"]) {
						assert.notInclude(stored?.text ?? "", secret)
					}
				}).pipe(Effect.provide(makeLayer(testDb, fake)))
			}
		}),
	)

	it.effect("disabling deletes the drain upstream and its source, then clears the row", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(trackedDbs)
				const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
				fake.state.drains.set(REF_A, [DATADOG_DRAIN])
				yield* Effect.gen(function* () {
					const service = yield* SupabaseConnectionService
					yield* connect(fake)
					yield* service.updateProject(
						ORG,
						USER,
						asRef(REF_A),
						new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
					)
					const drainId = (yield* drainRow(testDb, REF_A))?.log_drain_id
					const status = yield* service.updateProject(
						ORG,
						USER,
						asRef(REF_A),
						new SupabaseProjectUpdateRequest({ logDrainEnabled: false }),
					)

					assert.deepStrictEqual(
						Arr.map(drainCalls(fake, "DELETE"), (call) => call.path),
						[`/v2/projects/${REF_A}/analytics/log-drains/${drainId ?? "?"}`],
					)
					// The customer's own drain is never touched.
					assert.deepStrictEqual(fake.state.drains.get(REF_A), [DATADOG_DRAIN])
					assert.strictEqual(yield* tokenSourceCount(testDb), 0)
					assert.isFalse(status.projects[0]?.logDrainEnabled ?? true)
					assert.deepStrictEqual(
						Arr.map(nth(status.projects, 0)?.logDrains, (drain) => drain.id),
						["drain-datadog"],
					)
					assert.isNull((yield* drainRow(testDb, REF_A))?.log_drain_id ?? null)
				}).pipe(Effect.provide(makeLayer(testDb, fake)))
			}
			{
				// disabling a drain already deleted upstream still cleans up
				const testDb = createTestDb(trackedDbs)
				const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
				yield* Effect.gen(function* () {
					const service = yield* SupabaseConnectionService
					yield* connect(fake)
					yield* service.updateProject(
						ORG,
						USER,
						asRef(REF_A),
						new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
					)
					fake.state.drains.clear()
					const status = yield* service.updateProject(
						ORG,
						USER,
						asRef(REF_A),
						new SupabaseProjectUpdateRequest({ logDrainEnabled: false }),
					)
					assert.isFalse(status.projects[0]?.logDrainEnabled ?? true)
					assert.strictEqual(yield* tokenSourceCount(testDb), 0)
				}).pipe(Effect.provide(makeLayer(testDb, fake)))
			}
			{
				// disconnect deletes Maple's drains upstream and their sources, and leaves the customer's
				const testDb = createTestDb(trackedDbs)
				const fake = makeFakeSupabase({ projects: [fakeProject(REF_A), fakeProject(REF_B)] })
				fake.state.drains.set(REF_A, [DATADOG_DRAIN])
				yield* Effect.gen(function* () {
					const service = yield* SupabaseConnectionService
					yield* connect(fake)
					yield* service.updateProject(
						ORG,
						USER,
						asRef(REF_A),
						new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
					)
					yield* service.updateProject(
						ORG,
						USER,
						asRef(REF_B),
						new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
					)
					assert.strictEqual(yield* tokenSourceCount(testDb), 2)

					yield* service.disconnect(ORG)
					assert.deepStrictEqual(
						[fake.state.drains.get(REF_A), fake.state.drains.get(REF_B)],
						[[DATADOG_DRAIN], []],
					)
					assert.strictEqual(yield* tokenSourceCount(testDb), 0)
				}).pipe(Effect.provide(makeLayer(testDb, fake)))
			}
		}),
	)

	it.effect("discovery flags a drain deleted upstream or a deleted source, and never recreates it", () => {
		const testDb = createTestDb(trackedDbs)
		const fake = makeFakeSupabase({ projects: [fakeProject(REF_A), fakeProject(REF_B)] })
		return Effect.gen(function* () {
			const service = yield* SupabaseConnectionService
			yield* connect(fake)
			yield* service.updateProject(
				ORG,
				USER,
				asRef(REF_A),
				new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
			)
			yield* service.updateProject(
				ORG,
				USER,
				asRef(REF_B),
				new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
			)
			fake.state.drains.set(REF_A, [])
			const sourceB = (yield* drainRow(testDb, REF_B))?.log_drain_source_id ?? ""
			yield* Effect.promise(() => executeSql(testDb, "DELETE FROM sources WHERE id = $1", [sourceB]))
			const creates = drainCalls(fake, "POST").length

			yield* TestClock.adjust("1 hour")
			yield* service.discoverOrg(ORG)
			const status = yield* service.getStatus(ORG)
			const byRef = new Map(Arr.map(status.projects, (project) => [project.ref, project]))
			assert.include(byRef.get(asRef(REF_A))?.logDrainError ?? "", "removed in Supabase")
			assert.include(
				byRef.get(asRef(REF_B))?.logDrainError ?? "",
				"source this log drain sends as was deleted",
			)
			assert.isTrue(byRef.get(asRef(REF_A))?.logDrainEnabled ?? false)
			assert.strictEqual(drainCalls(fake, "POST").length, creates)

			// Turning it on again (the explicit action) recreates the drain and clears the flag.
			const recreated = yield* service.updateProject(
				ORG,
				USER,
				asRef(REF_A),
				new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
			)
			const again = Option.getOrThrow(
				Arr.findFirst(recreated.projects, (project) => project.ref === REF_A),
			)
			assert.deepStrictEqual([again.logDrainEnabled, again.logDrainError], [true, null])
			assert.strictEqual((fake.state.drains.get(REF_A) ?? []).length, 1)
		}).pipe(Effect.provide(makeLayer(testDb, fake)))
	})

	it.effect(
		"a concurrent enableDrain loses the pending claim without deleting the healthy in-flight drain",
		() => {
			const testDb = createTestDb(trackedDbs)
			const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
			return Effect.gen(function* () {
				const service = yield* SupabaseConnectionService
				yield* connect(fake)

				const firstCreated = yield* Deferred.make<void>()
				const releaseFirst = yield* Deferred.make<void>()
				const runForked = Effect.runPromiseWith(yield* Effect.context())
				// Pause Request 1 right after upstream drain creation (row is pending: logDrainEnabled=true, logDrainId=null).
				fake.state.afterDrainCreate = () =>
					runForked(
						Deferred.succeed(firstCreated, undefined).pipe(
							Effect.andThen(Deferred.await(releaseFirst)),
						),
					)

				const first = yield* Effect.forkChild(
					service.updateProject(
						ORG,
						USER,
						asRef(REF_A),
						new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
					),
					{ startImmediately: true },
				)
				yield* Deferred.await(firstCreated)

				// Even if a second upstream create would fail, the concurrent enable loses the CAS claim
				// before minting a source, creating a drain, or sweeping orphans.
				fake.state.drainCreateStatus = 500
				yield* service.updateProject(
					ORG,
					USER,
					asRef(REF_A),
					new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
				)
				assert.strictEqual(drainCalls(fake, "DELETE").length, 0)
				assert.strictEqual(drainCalls(fake, "POST").length, 1)
				assert.strictEqual((fake.state.drains.get(REF_A) ?? []).length, 1)

				yield* Deferred.succeed(releaseFirst, undefined)
				const status = yield* Fiber.join(first)
				const project = Option.getOrThrow(
					Arr.findFirst(status.projects, (item) => item.ref === REF_A),
				)
				assert.isTrue(project.logDrainEnabled)
				assert.isNull(project.logDrainError)
				const row = yield* drainRow(testDb, REF_A)
				assert.isTrue(row?.log_drain_enabled ?? false)
				assert.isNotNull(row?.log_drain_id)
				assert.isNotNull(row?.log_drain_source_id)
				assert.strictEqual((fake.state.drains.get(REF_A) ?? []).length, 1)
			}).pipe(Effect.provide(makeLayer(testDb, fake)))
		},
	)

	it.effect("inspectDrains skips error classification while an enable is pending", () => {
		const testDb = createTestDb(trackedDbs)
		const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
		return Effect.gen(function* () {
			const service = yield* SupabaseConnectionService
			yield* connect(fake)
			// Advance the clock before starting enable so discovery is due without timing out the in-flight create.
			yield* TestClock.adjust("1 hour")

			const firstCreated = yield* Deferred.make<void>()
			const releaseFirst = yield* Deferred.make<void>()
			const runForked = Effect.runPromiseWith(yield* Effect.context())
			fake.state.afterDrainCreate = () =>
				runForked(
					Deferred.succeed(firstCreated, undefined).pipe(
						Effect.andThen(Deferred.await(releaseFirst)),
					),
				)

			const enableFiber = yield* Effect.forkChild(
				service.updateProject(
					ORG,
					USER,
					asRef(REF_A),
					new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
				),
				{ startImmediately: true },
			)
			yield* Deferred.await(firstCreated)

			// Advance the clock and run discovery while the row is pending so discovery updates
			// `updated_at` on `supabase_projects`; the drain-enable claim must survive and persist its IDs.
			yield* TestClock.adjust("5 seconds")
			yield* service.discoverOrg(ORG)

			const duringPending = yield* service.getStatus(ORG)
			const pendingProject = Option.getOrThrow(
				Arr.findFirst(duringPending.projects, (item) => item.ref === REF_A),
			)
			assert.isTrue(pendingProject.logDrainEnabled)
			assert.isNull(pendingProject.logDrainError)
			// Confirm inspectDrains actually ran against the pending row.
			assert.isAbove(pendingProject.logDrainsCheckedAt ?? 0, 0)

			yield* Deferred.succeed(releaseFirst, undefined)
			const after = yield* Fiber.join(enableFiber)
			const finishedProject = Option.getOrThrow(
				Arr.findFirst(after.projects, (item) => item.ref === REF_A),
			)
			assert.isTrue(finishedProject.logDrainEnabled)
			assert.isNull(finishedProject.logDrainError)
			const storedRow = yield* drainRow(testDb, REF_A)
			assert.isNotNull(storedRow?.log_drain_id)
			assert.isNotNull(storedRow?.log_drain_source_id)
		}).pipe(Effect.provide(makeLayer(testDb, fake)))
	})

	it.effect("recovers an abandoned stale pending enable while excluding a live pending enable", () => {
		const testDb = createTestDb(trackedDbs)
		const fake = makeFakeSupabase({ projects: [fakeProject(REF_A), fakeProject(REF_B)] })
		return Effect.gen(function* () {
			const service = yield* SupabaseConnectionService
			const now = Date.parse("2026-11-17T12:00:00Z")
			yield* TestClock.setTime(now)
			yield* connect(fake)

			// Seed REF_A as an abandoned pending enable (3 minutes old -> past 2 min lease), even with
			// a fresh updated_at from an unrelated discovery/metrics write.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`UPDATE supabase_projects
					 SET log_drain_enabled = true, log_drain_id = NULL, log_drain_source_id = NULL, log_drain_error = NULL,
					     log_drains_checked_at = $1, updated_at = $2
					 WHERE project_ref = $3`,
					[
						DateTime.formatIso(DateTime.makeUnsafe(now - 3 * 60_000)),
						DateTime.formatIso(DateTime.makeUnsafe(now)),
						REF_A,
					],
				),
			)
			// Seed REF_B as a live pending enable (10 seconds old -> within 2 min lease).
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`UPDATE supabase_projects
					 SET log_drain_enabled = true, log_drain_id = NULL, log_drain_source_id = NULL, log_drain_error = NULL,
					     log_drains_checked_at = $1, updated_at = $1
					 WHERE project_ref = $2`,
					[DateTime.formatIso(DateTime.makeUnsafe(now - 10_000)), REF_B],
				),
			)

			// Live pending enable on REF_B is still excluded: no drain created.
			yield* service.updateProject(
				ORG,
				USER,
				asRef(REF_B),
				new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
			)
			assert.strictEqual(drainCalls(fake, "POST").length, 0)
			const liveRow = yield* drainRow(testDb, REF_B)
			assert.isTrue(liveRow?.log_drain_enabled ?? false)
			assert.isNull(liveRow?.log_drain_id)

			// Stale pending enable on REF_A is reclaimed and creates the drain cleanly.
			const recovered = yield* service.updateProject(
				ORG,
				USER,
				asRef(REF_A),
				new SupabaseProjectUpdateRequest({ logDrainEnabled: true }),
			)
			const projectA = Option.getOrThrow(
				Arr.findFirst(recovered.projects, (item) => item.ref === REF_A),
			)
			assert.isTrue(projectA.logDrainEnabled)
			assert.isNull(projectA.logDrainError)
			assert.strictEqual(drainCalls(fake, "POST").length, 1)
			const staleRow = yield* drainRow(testDb, REF_A)
			assert.isTrue(staleRow?.log_drain_enabled ?? false)
			assert.isNotNull(staleRow?.log_drain_id)
			assert.isNotNull(staleRow?.log_drain_source_id)
		}).pipe(Effect.provide(makeLayer(testDb, fake)))
	})
})
