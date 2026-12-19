import { randomUUID } from "node:crypto"
import { assert, describe, expect, it } from "@effect/vitest"
import { ErrorIncidentId, ErrorIssueId, OrgId, TraceId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import { ErrorIncidents, ErrorIssueFingerprints, ErrorIssues } from "@maple/db/tables"
import { Clock, Effect, Layer, Option, Schema, Array as Arr, DateTime, Order } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { useFreshTestDb } from "@maple/backend/testing/test-pglite"
import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import {
	WarehouseQueryService,
	type WarehouseQueryServiceApi,
} from "@maple/backend/services/warehouse/WarehouseQueryService"
import { ErrorActorsService } from "./ErrorActorsService"
import { ErrorIssueReadModelsService } from "./ErrorIssueReadModelsService"
import { ErrorIssueWorkflowService } from "./ErrorIssueWorkflowService"
import {
	type SymbolicateRequest,
	StackSymbolicator,
} from "@maple/backend/services/sourcemaps/StackSymbolicator"
import { fakeCompiledQuery } from "@maple/backend/testing/warehouse-test-support"
import { WarehouseSchemaDriftError } from "@maple/domain/http"

// Compile-time guard: cache, Env, notifications, WorkerEnvironment, and the
// broad ErrorsService cannot enter this layer without making this fail.
const readRequirements: Layer.Layer<
	ErrorIssueReadModelsService,
	never,
	Database | WarehouseQueryService | ErrorIssueWorkflowService
> = Layer.effect(ErrorIssueReadModelsService, ErrorIssueReadModelsService.make)

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asIssueId = Schema.decodeUnknownSync(ErrorIssueId)
const asIncidentId = Schema.decodeUnknownSync(ErrorIncidentId)
const asTraceId = Schema.decodeUnknownSync(TraceId)
const SAMPLE_TRACE_ID = asTraceId("0af7651916cd43dd8448eb211c80319c")

const ORG = asOrgId("org_error_read_models")
const OTHER_ORG = asOrgId("org_error_read_models_other")
const freshDb = useFreshTestDb()

const BUNDLE_URL = "https://shop.example.com/assets/index-Bx81.js"
const DEBUG_ID = "6c5e2b1a-1f2e-4d3c-8b7a-0123456789ab"

/** What the warehouse holds for the issue detail reads, by query context. */
const WAREHOUSE_ROWS = new Map<string, ReadonlyArray<Record<string, unknown>>>([
	["errorIssueEnvFingerprints", [{ fingerprintHash: "fp-checkout", lastSeen: "2026-11-05 10:00:00" }]],
	["errorIssueTimeseries", [{ bucket: "2026-11-05 10:00:00", count: 4 }]],
	[
		"errorIssueSampleTraces",
		[
			{
				traceId: "0af7651916cd43dd8448eb211c80319c",
				spanId: "b7ad6b7169203331",
				serviceName: "checkout-api",
				timestamp: "2026-11-05 10:01:02",
				exceptionMessage: "upstream timed out",
				durationMicros: 1500,
				deploymentEnv: "production",
				serviceVersion: "",
				userId: "",
			},
		],
	],
	["errorIssueEnvironments", [{ name: "production", count: 4 }]],
	[
		"errorIssueLatestStacktrace",
		[
			{
				timestamp: "2026-11-05 10:01:02",
				stacktrace: `TypeError: boom\n    at a (${BUNDLE_URL}:1:1)`,
				serviceName: "checkout-web",
				serviceVersion: "2.4.0",
				traceId: "0af7651916cd43dd8448eb211c80319c",
				spanId: "b7ad6b7169203331",
			},
		],
	],
	[
		"errorIssueLatestStackSpan",
		[
			{
				traceId: "0af7651916cd43dd8448eb211c80319c",
				spanId: "b7ad6b7169203331",
				spanName: "click",
				spanKind: "Internal",
				spanFingerprint: "",
				eventsName: JSON.stringify(["log", "exception"]),
				eventsAttributes: JSON.stringify([
					{ "maple.exception.debug_ids": "{}" },
					{ "maple.exception.debug_ids": JSON.stringify({ [BUNDLE_URL]: DEBUG_ID }) },
				]),
			},
		],
	],
])

/** A cluster that has not applied migration 0057 rejects any read naming `UserId`. */
const missingUserId = (sql: string) =>
	new WarehouseSchemaDriftError({
		message: `Unknown expression identifier \`UserId\` in scope ${sql}`,
		pipeName: "errorIssueSampleTraces",
		clickhouseType: "UNKNOWN_IDENTIFIER",
	})

const makeWarehouseStub = (
	contexts: Array<string>,
	sqls: Array<string>,
	stubOptions: {
		withoutUserId?: boolean
		rows?: ReadonlyMap<string, ReadonlyArray<Record<string, unknown>>>
	} = {},
): WarehouseQueryServiceApi => ({
	query: () => Effect.die(new Error("unexpected pipe query")),
	rawSqlQuery: () => Effect.die(new Error("unexpected raw SQL query")),
	crossOrgQuery: () => Effect.die(new Error("unexpected cross-org query")),
	compiledQuery: fakeCompiledQuery<WarehouseSchemaDriftError>((_tenant, compiled, options) => {
		const sql = compiled.sql
		return Effect.sync(() => {
			contexts.push(options?.context ?? "")
			sqls.push(sql)
		}).pipe(
			Effect.andThen(
				stubOptions.withoutUserId === true && /\bUserId\b/.test(sql)
					? Effect.fail(missingUserId(sql))
					: Effect.void,
			),
			Effect.andThen(
				compiled
					.decodeRows(
						stubOptions.rows?.get(options?.context ?? "") ??
							WAREHOUSE_ROWS.get(options?.context ?? "") ??
							[],
					)
					.pipe(Effect.orDie),
			),
		)
	}),
	compiledQueryBounded: () => Effect.die(new Error("unexpected bounded query")),
	compiledQueryWithCapabilities: () => Effect.die(new Error("unexpected capability-aware query")),
	compiledQueryFirst: () => Effect.die(new Error("unexpected first-row query")),
	warmRoute: () => Effect.void,
	ingest: () => Effect.void,
	asExecutor: () => {
		throw new Error("asExecutor is not supported by this test stub")
	},
})

const makeLayer = (
	contexts: Array<string>,
	sqls: Array<string> = [],
	stubOptions: {
		withoutUserId?: boolean
		symbolicator?: Layer.Layer<StackSymbolicator>
		rows?: ReadonlyMap<string, ReadonlyArray<Record<string, unknown>>>
	} = {},
) => {
	const database = freshDb().layer
	const actors = ErrorActorsService.layer.pipe(Layer.provide(database))
	const workflow = Layer.effect(ErrorIssueWorkflowService, ErrorIssueWorkflowService.make).pipe(
		Layer.provide(AuditLogService.layerMemory),
		Layer.provide(database),
		Layer.provide(actors),
	)
	const warehouse = Layer.succeed(WarehouseQueryService, makeWarehouseStub(contexts, sqls, stubOptions))
	const readModels = readRequirements.pipe(
		Layer.provide(stubOptions.symbolicator ?? Layer.empty),
		Layer.provide(database),
		Layer.provide(warehouse),
		Layer.provide(workflow),
	)
	return Layer.mergeAll(readModels, workflow, actors).pipe(Layer.provideMerge(database))
}

const seedIssue = (
	orgId: OrgId,
	issueId: ErrorIssueId,
	now: number,
	overrides: Partial<PG.InsertRowOf<typeof ErrorIssues>> = {},
) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorIssues).values({
					id: issueId,
					orgId,
					fingerprintHash: `fp-${issueId}`,
					serviceName: "checkout-api",
					exceptionType: "TimeoutError",
					exceptionMessage: "upstream timed out",
					topFrame: "handler.ts:42",
					firstSeenAt: now - 60_000,
					lastSeenAt: now,
					createdAt: now,
					updatedAt: now,
					...overrides,
				}),
			),
		)
	})

describe("ErrorIssueReadModelsService", () => {
	it.effect("serves org-scoped issue and incident projections from the narrow graph", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const database = yield* Database
				const readModels = yield* ErrorIssueReadModelsService
				const now = yield* Clock.currentTimeMillis
				const issueId = asIssueId(randomUUID())
				const hiddenIssueId = asIssueId(randomUUID())
				const incidentId = asIncidentId(randomUUID())

				yield* seedIssue(ORG, issueId, now, { fingerprintHash: "fp-checkout" })
				yield* seedIssue(OTHER_ORG, hiddenIssueId, now + 1_000, {
					fingerprintHash: "fp-hidden",
				})
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorIncidents).values({
							id: incidentId,
							orgId: ORG,
							issueId,
							status: "open",
							reason: "first_seen",
							firstTriggeredAt: now - 30_000,
							lastTriggeredAt: now,
							createdAt: now,
							updatedAt: now,
						}),
					),
				)

				const listed = yield* readModels.listIssues(ORG, {
					deploymentEnv: "production",
				})
				assert.deepStrictEqual(
					Arr.map(listed.issues, (issue) => issue.id),
					[issueId],
				)
				const counts = yield* readModels.countOpenIssuesByService(ORG)
				expect(counts).toEqual([{ serviceName: "checkout-api", openCount: 1 }])
				const detail = yield* readModels.getIssue(ORG, issueId, {})
				assert.strictEqual(detail.issue.id, issueId)
				assert.strictEqual(detail.issue.hasOpenIncident, true)
				assert.lengthOf(detail.incidents, 1)
				// The detail panel's warehouse sections carry what the warehouse holds for the issue.
				assert.deepStrictEqual(
					Arr.map(detail.timeseries, (point) => point.count),
					[4],
				)
				assert.deepStrictEqual(
					Arr.map(detail.sampleTraces, (trace) => [
						Option.getOrNull(trace.traceId),
						trace.durationMicros,
					]),
					[[SAMPLE_TRACE_ID, 1500]],
				)
				assert.deepStrictEqual(
					Arr.map(detail.environments, (env) => [env.name, env.count]),
					[["production", 4]],
				)

				const issueIncidents = yield* readModels.listIssueIncidents(ORG, issueId)
				const openIncidents = yield* readModels.listOpenIncidents(ORG)
				assert.deepStrictEqual(
					Arr.map(issueIncidents.incidents, (incident) => incident.id),
					[incidentId],
				)
				assert.deepStrictEqual(
					Arr.map(openIncidents.incidents, (incident) => incident.id),
					[incidentId],
				)
				// A batch over several issue ids reads every one's incidents; an id with none adds nothing.
				const batched = yield* readModels.listIncidentsOfIssues(
					ORG,
					[issueId, asIssueId("00000000-0000-4000-8000-000000000000")],
					{ limit: 10 },
				)
				assert.deepStrictEqual(
					Arr.map(batched.incidents, (incident) => incident.id),
					[incidentId],
				)
			}).pipe(Effect.provide(makeLayer([])))

			{
				// keeps only issues introduced or regressed after an instant
				const contexts: Array<string> = []
				yield* Effect.gen(function* () {
					const readModels = yield* ErrorIssueReadModelsService
					const now = yield* Clock.currentTimeMillis
					const fresh = asIssueId(randomUUID())
					const regressed = asIssueId(randomUUID())
					const ongoing = asIssueId(randomUUID())

					yield* seedIssue(ORG, fresh, now, { firstSeenAt: now - 60_000 })
					yield* seedIssue(ORG, regressed, now, {
						firstSeenAt: now - 86_400_000,
						lastRegressedAt: now - 30_000,
					})
					yield* seedIssue(ORG, ongoing, now, { firstSeenAt: now - 86_400_000 })

					const listed = yield* readModels.listIssues(ORG, {
						introducedAfter: DateTime.formatIso(DateTime.makeUnsafe(now - 120_000)),
					})
					expect(
						Arr.sort(
							Arr.map(listed.issues, (issue) => issue.id),
							Order.String,
						),
					).toEqual(Arr.sort([fresh, regressed], Order.String))
				}).pipe(Effect.provide(makeLayer(contexts)))
			}
		}),
	)

	it.effect("searches type, message and service case-insensitively", () =>
		Effect.gen(function* () {
			{
				const contexts: Array<string> = []
				yield* Effect.gen(function* () {
					const readModels = yield* ErrorIssueReadModelsService
					const now = yield* Clock.currentTimeMillis
					const byMessage = asIssueId(randomUUID())
					const byService = asIssueId(randomUUID())
					const unrelated = asIssueId(randomUUID())

					yield* seedIssue(ORG, byMessage, now, {
						exceptionMessage: "Stripe webhook signature mismatch",
					})
					yield* seedIssue(ORG, byService, now - 1_000, { serviceName: "stripe-sync" })
					yield* seedIssue(ORG, unrelated, now - 2_000)

					const found = yield* readModels.listIssues(ORG, { search: "STRIPE" })
					expect(Arr.map(found.issues, (issue) => issue.id)).toEqual([byMessage, byService])

					// LIKE wildcards in the term are literal, not "match everything".
					const literal = yield* readModels.listIssues(ORG, { search: "%" })
					assert.lengthOf(literal.issues, 0)
				}).pipe(Effect.provide(makeLayer(contexts)))
			}
			{
				// reads an issue's affected users over its aliases, and none for an alert issue
				const contexts: Array<string> = []
				const sqls: Array<string> = []
				yield* Effect.gen(function* () {
					const database = yield* Database
					const readModels = yield* ErrorIssueReadModelsService
					const now = yield* Clock.currentTimeMillis
					const owner = asIssueId(randomUUID())
					const alert = asIssueId(randomUUID())
					yield* seedIssue(ORG, owner, now, { fingerprintHash: "5555555555555555555" })
					yield* seedIssue(ORG, alert, now, { fingerprintHash: "alert:rule:group", kind: "alert" })
					yield* database.execute((db) =>
						db.run(
							PG.insertInto(ErrorIssueFingerprints).values({
								orgId: ORG,
								fingerprintHash: "6666666666666666666",
								issueId: owner,
								source: "merge",
								createdAt: now,
							}),
						),
					)
					const window = { startTime: "2026-11-05 00:00:00", endTime: "2026-11-06 00:00:00" }

					const users = yield* readModels.listIssueAffectedUsers(ORG, owner, window)
					assert.isTrue(users.attributed)
					assert.deepStrictEqual(Arr.sort(contexts, Order.String), [
						"issueAffectedUserCount",
						"issueAffectedUsers",
					])
					for (const sql of sqls) {
						expect(sql).toContain("5555555555555555555")
						expect(sql).toContain("6666666666666666666")
					}

					const none = yield* readModels.listIssueAffectedUsers(ORG, alert, window)
					assert.isFalse(none.attributed)
					assert.lengthOf(contexts, 2)
				}).pipe(Effect.provide(makeLayer(contexts, sqls)))
			}
			{
				// reads no span for a latest occurrence recorded without a trace or span
				const contexts: Array<string> = []
				const requests: Array<SymbolicateRequest> = []
				const symbolicator = Layer.succeed(StackSymbolicator, {
					symbolicate: (request) =>
						Effect.sync(() => {
							requests.push(request)
							return { status: "missing_map" as const, frames: [], missing: [BUNDLE_URL] }
						}),
					symbolicateWithOutcome: () => Effect.die("symbolicateWithOutcome"),
					hasSourceMaps: () => Effect.succeed(true),
					sourceMapsKnown: () => Effect.succeedSome(true),
				})
				const rows = new Map([
					[
						"errorIssueLatestStacktrace",
						[
							{
								timestamp: "2026-11-05 10:01:02",
								stacktrace: `TypeError: boom\n    at a (${BUNDLE_URL}:1:1)`,
								serviceName: "checkout-web",
								serviceVersion: "2.4.0",
								traceId: "",
								spanId: "",
							},
						],
					],
				])
				yield* Effect.gen(function* () {
					const readModels = yield* ErrorIssueReadModelsService
					const now = yield* Clock.currentTimeMillis
					const issueId = asIssueId(randomUUID())
					yield* seedIssue(ORG, issueId, now, { fingerprintHash: "fp-checkout" })

					const detail = yield* readModels.getIssue(ORG, issueId, {})
					assert.strictEqual(detail.latestStack?.status, "missing_map")
					assert.notInclude(contexts, "errorIssueLatestStackSpan")
					assert.deepStrictEqual(Array.from(requests[0]?.debugIds ?? []), [])
				}).pipe(Effect.provide(makeLayer(contexts, [], { symbolicator, rows })))
			}
		}),
	)

	it.effect("skips the span read for an org with no source maps, still returning the stack", () => {
		const contexts: Array<string> = []
		const requests: Array<SymbolicateRequest> = []
		const symbolicator = Layer.succeed(StackSymbolicator, {
			symbolicate: (request) =>
				Effect.sync(() => {
					requests.push(request)
					return { status: "missing_map" as const, frames: [], missing: [BUNDLE_URL] }
				}),
			symbolicateWithOutcome: () => Effect.die("symbolicateWithOutcome"),
			hasSourceMaps: () => Effect.succeed(false),
			sourceMapsKnown: () => Effect.succeedSome(false),
		})
		return Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			const now = yield* Clock.currentTimeMillis
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(ORG, issueId, now, { fingerprintHash: "fp-checkout" })

			const detail = yield* readModels.getIssue(ORG, issueId, {})
			assert.strictEqual(detail.latestStack?.status, "missing_map")
			assert.notInclude(contexts, "errorIssueLatestStackSpan")
			assert.deepStrictEqual(Array.from(requests[0]?.debugIds ?? []), [])
		}).pipe(Effect.provide(makeLayer(contexts, [], { symbolicator })))
	})
})
