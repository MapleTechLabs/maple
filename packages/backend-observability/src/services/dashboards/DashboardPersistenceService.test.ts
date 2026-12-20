// BOUNDARY-FILE: Test doubles preserve opaque values so the consuming boundary can be exercised.
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Cause, ConfigProvider, Effect, Exit, Layer, Option, Schema, DateTime, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import {
	DashboardId,
	DashboardDocument,
	DashboardConcurrencyError,
	DashboardNotFoundError,
	DashboardPersistenceError,
	DashboardStoredConfigInvalidError,
	DashboardValidationError,
	IsoDateTimeString,
	OrgId,
	PortableDashboardDocument,
	UserId,
} from "@maple/domain/http"
import { Database, DatabaseError } from "@maple/backend-platform/DatabaseLive"
import { DashboardPersistenceService } from "./DashboardPersistenceService"
import { Env } from "@maple/backend-platform/Env"

import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend-testing/test-pglite"
import { at } from "@maple/backend-testing/indexed"

const trackedDbs: TestDb[] = []

// A Database layer that builds successfully but fails every query, exercising
// the service's `mapError(toPersistenceError)` path. The unreachable-URL
// approach instead fails during migration in layer construction, surfacing a
// raw DatabaseError that never reaches the service's mapping.
const failingDatabaseLayer = Layer.succeed(
	Database,
	Database.of({
		execute: () =>
			Effect.fail(new DatabaseError({ message: "simulated query failure", cause: new Error("boom") })),
	}),
)

afterEach(() => cleanupTestDbs(trackedDbs))

const getError = <A, E>(exit: Exit.Exit<A, E>): unknown => {
	if (!Exit.isFailure(exit)) return undefined

	const failure = Option.getOrUndefined(Exit.findErrorOption(exit))
	if (failure !== undefined) return failure

	return Cause.squash(exit.cause)
}

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			MCP_PORT: "3473",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
		}),
	)

const makeLayer = (testDb: TestDb) =>
	DashboardPersistenceService.layer.pipe(
		Layer.provide(testDb.layer),
		Layer.provide(Env.layer),
		Layer.provide(testConfig()),
	)

const asDashboardId = Schema.decodeUnknownSync(DashboardId)
const asIsoDateTimeString = Schema.decodeUnknownSync(IsoDateTimeString)
const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
const org = asOrgId("org_a")
const user = asUserId("user_a")

const makePortableDashboard = (
	overrides: Partial<PortableDashboardDocument> = {},
): PortableDashboardDocument =>
	new PortableDashboardDocument({
		name: "Portable Dashboard",
		timeRange: {
			type: "relative",
			value: "12h",
		},
		widgets: [],
		...overrides,
	})

describe("DashboardPersistenceService", () => {
	it.effect("lists dashboards only for the requested org", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(trackedDbs)

				yield* Effect.gen(function* () {
					const persistence = yield* DashboardPersistenceService
					const { document: orgA } = yield* persistence.create(
						asOrgId("org_a"),
						asUserId("user_a"),
						makePortableDashboard({ name: "Org A" }),
					)
					yield* persistence.create(
						asOrgId("org_b"),
						asUserId("user_b"),
						makePortableDashboard({ name: "Org B" }),
					)
					const dashboards = yield* persistence.list(asOrgId("org_a"))

					assert.strictEqual(dashboards.dashboards.length, 1)
					assert.strictEqual(at(dashboards.dashboards, 0).document.id, orgA.id)
					assert.strictEqual(at(dashboards.dashboards, 0).document.name, "Org A")
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// mutate replaces the stored document for the same org/id
				const testDb = createTestDb(trackedDbs)
				const later = asIsoDateTimeString(
					DateTime.formatIso(DateTime.makeUnsafe("2026-01-01T01:00:00.000Z")),
				)

				yield* Effect.gen(function* () {
					const persistence = yield* DashboardPersistenceService
					const { document: created } = yield* persistence.create(
						org,
						user,
						makePortableDashboard({ name: "First Name" }),
					)
					yield* persistence.mutate(org, user, created.id, (current) =>
						Effect.succeed(
							new DashboardDocument({ ...current, name: "Second Name", updatedAt: later }),
						),
					)
					const dashboards = yield* persistence.list(org)

					assert.strictEqual(dashboards.dashboards.length, 1)
					assert.strictEqual(at(dashboards.dashboards, 0).document.name, "Second Name")
					assert.strictEqual(at(dashboards.dashboards, 0).document.updatedAt, later)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// returns DashboardNotFoundError when deleting a missing dashboard
				const testDb = createTestDb(trackedDbs)

				yield* Effect.gen(function* () {
					const persistence = yield* DashboardPersistenceService
					const exit = yield* Effect.exit(
						persistence.delete(asOrgId("org_a"), asDashboardId("missing")),
					)
					const failure = getError(exit)

					assert.isTrue(Exit.isFailure(exit))
					assert.instanceOf(failure, DashboardNotFoundError)
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// maps database/driver errors to DashboardPersistenceError
				const failingLayer = DashboardPersistenceService.layer.pipe(
					Layer.provide(failingDatabaseLayer),
				)

				yield* Effect.gen(function* () {
					const persistence = yield* DashboardPersistenceService
					const exit = yield* Effect.exit(persistence.list(asOrgId("org_a")))
					const failure = getError(exit)

					assert.isTrue(Exit.isFailure(exit))
					assert.instanceOf(failure, DashboardPersistenceError)
				}).pipe(Effect.provide(failingLayer))
			}
		}),
	)

	describe("schema versioning", () => {
		/** Inserts a row straight into storage, bypassing the write path's stamping. */
		const insertRawDashboard = (testDb: TestDb, id: string, payload: unknown) =>
			Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO dashboards (org_id, id, name, payload_json, created_at, updated_at, created_by, updated_by, version)
					 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
					[
						"org_a",
						id,
						"Legacy",
						JSON.stringify(payload),
						"2026-01-01T00:00:00.000Z",
						"2026-01-01T00:00:00.000Z",
						"user_a",
						"user_a",
						1,
					],
				),
			)

		const legacyPayload = (id: string) => ({
			// No `schemaVersion` key: exactly how every pre-versioning row is stored.
			id,
			name: "Legacy",
			timeRange: { type: "relative", value: "12h" },
			widgets: [
				{
					id: "w1",
					visualization: "chart",
					dataSource: {
						endpoint: "custom_query_builder_timeseries",
						params: {
							queries: [{ id: "a", name: "A", dataSource: "traces", aggregation: "count" }],
						},
					},
					display: {},
					layout: { x: 0, y: 0, w: 6, h: 4 },
				},
			],
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		})

		it.effect("refuses a stored payload it cannot fully decode", () => {
			const testDb = createTestDb(trackedDbs)

			return Effect.gen(function* () {
				const persistence = yield* DashboardPersistenceService
				const corrupt = { ...legacyPayload("dash-corrupt"), widgets: [{ id: "no-layout" }] }
				yield* insertRawDashboard(testDb, "dash-corrupt", corrupt)

				const exit = yield* Effect.exit(
					persistence.get(asOrgId("org_a"), asDashboardId("dash-corrupt")),
				)

				assert.isTrue(Exit.isFailure(exit))
				const error = getError(exit)
				assert.instanceOf(error, DashboardStoredConfigInvalidError)
				assert.strictEqual(error.component, "document")
				assert.strictEqual(error.error.retryable, false)
			}).pipe(Effect.provide(makeLayer(testDb)))
		})
	})

	describe("optimistic concurrency", () => {
		const rename = (name: string) => (current: DashboardDocument) =>
			Effect.succeed(new DashboardDocument({ ...current, name }))

		it.effect("rejects an edit based on a stale version with a 409 conflict", () => {
			const testDb = createTestDb(trackedDbs)

			return Effect.gen(function* () {
				const persistence = yield* DashboardPersistenceService
				const { document: created } = yield* persistence.create(
					org,
					user,
					makePortableDashboard({ name: "v1" }),
				)
				// Both editors loaded version 1; the first save wins.
				yield* persistence.mutate(org, user, created.id, rename("first"), { expectedVersion: 1 })
				const exit = yield* Effect.exit(
					persistence.mutate(org, user, created.id, rename("second"), { expectedVersion: 1 }),
				)

				const error = getError(exit)
				assert.instanceOf(error, DashboardConcurrencyError)
				assert.strictEqual(error.error.code, "dashboard_concurrent_update")
				const { document: stored } = yield* persistence.get(org, created.id)
				assert.strictEqual(stored.name, "first")
			}).pipe(Effect.provide(makeLayer(testDb)))
		})
	})

	it.effect(
		"rejects a document with duplicate widget ids and keeps a board stored with duplicate widget ids editable",
		() =>
			Effect.gen(function* () {
				{
					const testDb = createTestDb(trackedDbs)

					yield* Effect.gen(function* () {
						const persistence = yield* DashboardPersistenceService
						const exit = yield* Effect.exit(
							persistence.create(
								org,
								user,
								makePortableDashboard({
									widgets: [
										{
											id: "same",
											visualization: "chart",
											dataSource: {
												kind: "query",
												resultShape: "timeseries",
												queries: [],
											},
											display: {},
											layout: { x: 0, y: 0, w: 4, h: 4 },
										},
										{
											id: "same",
											visualization: "chart",
											dataSource: {
												kind: "query",
												resultShape: "timeseries",
												queries: [],
											},
											display: {},
											layout: { x: 0, y: 0, w: 4, h: 4 },
										},
									],
								}),
							),
						)

						const error = getError(exit)
						assert.instanceOf(error, DashboardValidationError)
						assert.deepStrictEqual(error.details, ["Duplicate widget id: same"])
						assert.strictEqual((yield* persistence.list(org)).dashboards.length, 0)
					}).pipe(Effect.provide(makeLayer(testDb)))
				}

				{
					const testDb = createTestDb(trackedDbs)

					yield* Effect.gen(function* () {
						const persistence = yield* DashboardPersistenceService
						const { document: created } = yield* persistence.create(
							org,
							user,
							makePortableDashboard({
								widgets: [
									{
										id: "same",
										visualization: "chart",
										dataSource: { kind: "query", resultShape: "timeseries", queries: [] },
										display: {},
										layout: { x: 0, y: 0, w: 4, h: 4 },
									},
								],
							}),
						)
						// Stored before the rule existed: the widget appears twice.
						yield* Effect.promise(() =>
							executeSql(
								testDb,
								`UPDATE dashboards SET payload_json = jsonb_set(payload_json, '{widgets}', (payload_json->'widgets') || (payload_json->'widgets')) WHERE id = $1`,
								[created.id],
							),
						)

						yield* persistence.mutate(org, user, created.id, (current) =>
							Effect.succeed(new DashboardDocument({ ...current, name: "renamed" })),
						)

						const { document: stored } = yield* persistence.get(org, created.id)
						assert.strictEqual(stored.name, "renamed")
						assert.strictEqual(stored.widgets.length, 2)
					}).pipe(Effect.provide(makeLayer(testDb)))
				}
			}),
	)

	const rawSqlWidget = (id: string, sql: string) => ({
		id,
		visualization: "stat" as const,
		dataSource: { kind: "raw_sql" as const, sql },
		display: {},
		layout: { x: 0, y: 0, w: 4, h: 4 },
	})
	const UNBOUNDED_SQL = "SELECT count() AS value FROM logs WHERE $__orgFilter"
	const BOUNDED_SQL = "SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)"

	it.effect("rejects route-shaped raw_sql_chart widgets without $__timeFilter", () => {
		const testDb = createTestDb(trackedDbs)

		return Effect.gen(function* () {
			const persistence = yield* DashboardPersistenceService
			const routeWidget = {
				id: "w-route-sql",
				title: "Route SQL",
				visualization: "stat" as const,
				dataSource: {
					kind: "route" as const,
					endpoint: "raw_sql_chart",
					params: { sql: UNBOUNDED_SQL },
				},
				display: {},
				layout: { x: 0, y: 0, w: 4, h: 4 },
			}
			const error = yield* Effect.flip(
				persistence.create(org, user, makePortableDashboard({ widgets: [routeWidget] })),
			)
			assert.instanceOf(error, DashboardValidationError)
			assert.include(error.message, "w-route-sql")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("restores a version whose raw SQL predates the time-bound rule", () => {
		const testDb = createTestDb(trackedDbs)

		return Effect.gen(function* () {
			const persistence = yield* DashboardPersistenceService
			const { document: created } = yield* persistence.create(
				org,
				user,
				makePortableDashboard({ widgets: [rawSqlWidget("w", BOUNDED_SQL)] }),
			)
			// History written before the rule existed.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`UPDATE dashboard_versions SET snapshot_json = jsonb_set(snapshot_json, '{widgets,0,dataSource,sql}', to_jsonb($2::text)) WHERE dashboard_id = $1`,
					[created.id, UNBOUNDED_SQL],
				),
			)
			const { versions } = yield* persistence.listVersions(org, created.id)
			const restored = yield* persistence.restoreVersion(org, user, created.id, at(versions, 0).id)

			const restoredSql = restored.document.widgets[0]?.dataSource
			assert.deepInclude(restoredSql, { sql: UNBOUNDED_SQL })
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("pages the list in SQL newest first, ties broken by id", () => {
		const testDb = createTestDb(trackedDbs)

		return Effect.gen(function* () {
			const persistence = yield* DashboardPersistenceService
			// Two created in the same millisecond share updatedAt, so only the id orders them.
			const { document: a } = yield* persistence.create(org, user, makePortableDashboard({ name: "a" }))
			const { document: b } = yield* persistence.create(org, user, makePortableDashboard({ name: "b" }))
			yield* TestClock.adjust("1 second")
			const { document: newest } = yield* persistence.create(
				org,
				user,
				makePortableDashboard({ name: "c" }),
			)

			const first = yield* persistence.listPage(org, { limit: 2 })
			assert.isNotNull(first.next)
			const second = yield* persistence.listPage(org, { limit: 2, after: first.next })
			assert.isNull(second.next)

			const tied = [a.id, b.id].sort().reverse()
			assert.deepStrictEqual(
				Arr.map([...first.dashboards, ...second.dashboards], (d) => d.document.id),
				[newest.id, ...tied],
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})
