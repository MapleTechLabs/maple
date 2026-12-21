import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "@effect/vitest"
import { AfterResponse } from "@maple/backend-platform/after-response"
import { AuditEventsQueueProducer, QueueSendError } from "@maple/backend-platform/bindings"
import { CurrentTenant } from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import { ApiKeyId, OrgId, UserId } from "@maple/primitives"
import type { AuditLogRow } from "@maple/domain/tinybird"
import { Effect, Fiber, Layer, Logger, Metric, Schema, Array as Arr, Option } from "effect"
import type { CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import { TestClock } from "effect/testing"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import { type AuditActorInfo, CurrentAuditActor } from "@maple/backend-core/auth/audit-actor"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { AuditTrailService } from "@maple/backend-core/audit-trail/AuditTrailService"
import {
	AUDIT_ACCESS_ACTION_SUFFIXES,
	AUDIT_LOG_DATASOURCE,
	AuditLogService,
	auditDroppedTotal,
	recordHttpAudit,
} from "./AuditLogService"
import { at } from "@maple/backend-testing/indexed"

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)

const ORG = asOrgId("org_audit_log_test")
const USER = asUserId("user_audit_log_test")
const DASHBOARD_ID = "3f1b7c02-9a44-4d1e-8b2f-0c5d6e7a8b91"
const API_KEY = Schema.decodeSync(ApiKeyId)("7b2e4c10-55aa-4d3e-9f21-1a2b3c4d5e6f")

/**
 * A warehouse that records what `ingest` receives and answers `compiledQuery`
 * with canned rows, exposing the SQL it was handed so a test can assert which
 * filters the listing bound.
 */
const recordingWarehouse = (rows: ReadonlyArray<Record<string, unknown>> = []) => {
	const ingested: Array<{
		datasource: string
		rows: ReadonlyArray<AuditLogRow>
		bestEffort: boolean
		retryTransient: boolean
	}> = []
	/** Rows written to the unified audit trail, the only other table the service writes. */
	const trail: Array<unknown> = []
	const sql: Array<string> = []
	const stub = Layer.succeed(
		WarehouseQueryService,
		makeWarehouseServiceStub({
			ingest: (_tenant, datasource, batch, options) =>
				Effect.sync(() => {
					if (datasource !== AUDIT_LOG_DATASOURCE) {
						trail.push(...batch)
						return
					}
					ingested.push({
						datasource,
						// SAFETY: only `audit_log` writes reach this branch.
						rows: batch as ReadonlyArray<AuditLogRow>,
						bestEffort: options?.bestEffort === true,
						retryTransient: options?.retryTransient === true,
					})
				}),
			compiledQuery: ((_tenant: unknown, compiled: unknown) =>
				Effect.gen(function* () {
					const query = Effect.isEffect(compiled) ? yield* compiled : compiled
					// SAFETY: the audit listing hands the stub a compiled query.
					const compiledQuery = query as CompiledQuery<unknown>
					sql.push(compiledQuery.sql)
					// Decode as the real executor does, so timestamps arrive as `DateTime.Utc`.
					return yield* compiledQuery.decodeRows(rows)
				})) as never,
		}),
	)
	// The audit log writes its copy through the real trail service, over the same stub.
	const layer = Layer.effect(AuditTrailService, AuditTrailService.make).pipe(Layer.provideMerge(stub))
	return { ingested, trail, sql, layer }
}

const storedRow = (overrides: Partial<Record<string, unknown>> = {}) => ({
	id: "9d2c1e3a-6a1b-4f0e-9c1d-2b3a4c5d6e7f",
	occurredAt: "2026-08-29 09:12:00.412",
	recordedAt: "2026-08-29 09:12:00.900",
	actorType: "user",
	userId: USER,
	apiKeyId: "",
	actorId: "",
	actorLabel: "David",
	affectedUserId: "",
	source: "dashboard",
	action: "dashboard.updated",
	outcome: "allowed",
	denialReason: "",
	resourceType: "dashboard",
	resourceId: "dash_1",
	changedFields: ["name"],
	changes: JSON.stringify({ fields: ["name"], before: { name: "a" }, after: { name: "b" } }),
	metadata: JSON.stringify({ reason: "rename" }),
	requestId: "ray",
	originIp: "203.0.113.7",
	originCountry: "DE",
	...overrides,
})

describe("AuditLogService (warehouse-backed)", () => {
	it.effect("writes one audit_log row through ingest, with '' for absent values", () =>
		Effect.gen(function* () {
			const warehouse = recordingWarehouse()
			yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				yield* audit.record({
					orgId: ORG,
					actor: { type: "user", userId: USER },
					source: "dashboard",
					action: "dashboard.created",
					// Internal ID in, public `dash_…` ID out — the service owns the encoding.
					resourceId: DASHBOARD_ID,
					metadata: { name: "First" },
				})
			}).pipe(
				Effect.provide(
					Layer.effect(AuditLogService, AuditLogService.make).pipe(Layer.provide(warehouse.layer)),
				),
			)

			expect(warehouse.ingested).toHaveLength(1)
			expect(at(warehouse.ingested, 0).datasource).toBe(AUDIT_LOG_DATASOURCE)
			// A lost audit row is a Warn, never an Error span that opens an issue.
			expect(at(warehouse.ingested, 0).bestEffort).toBe(true)
			expect(at(warehouse.ingested, 0).retryTransient).toBe(true)
			const row = at(at(warehouse.ingested, 0).rows, 0)
			expect(row.OrgId).toBe(ORG)
			expect(row.ActorType).toBe("user")
			expect(row.UserId).toBe(USER)
			expect(row.ApiKeyId).toBe("")
			expect(row.ResourceType).toBe("dashboard")
			expect(row.ResourceId).toBe(encodePublicId(PublicIdPrefixes.dashboard, DASHBOARD_ID))
			expect(row.ChangedFields).toEqual([])
			expect(row.Changes).toBe("")
			expect(JSON.parse(row.Metadata)).toEqual({ name: "First" })
			expect(row.OccurredAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/)
		}),
	)

	it.effect("copies a change to the audit trail under the same time, and keeps reads out of it", () =>
		Effect.gen(function* () {
			const warehouse = recordingWarehouse()
			yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				yield* audit.record({
					orgId: ORG,
					actor: { type: "user", userId: USER },
					source: "dashboard",
					action: "dashboard.created",
					resourceId: DASHBOARD_ID,
				})
				yield* audit.record({
					orgId: ORG,
					actor: { type: "user", userId: USER },
					source: "dashboard",
					action: "telemetry.read",
				})
			}).pipe(
				Effect.provide(
					Layer.effect(AuditLogService, AuditLogService.make).pipe(Layer.provide(warehouse.layer)),
				),
			)

			expect(warehouse.ingested).toHaveLength(2)
			expect(warehouse.trail).toEqual([
				expect.objectContaining({
					OrgId: ORG,
					Provider: "maple",
					Action: "dashboard.created",
					Category: "resource",
					Outcome: "success",
					ActorType: "user",
					ActorId: USER,
					TargetType: "dashboard",
					TargetId: encodePublicId(PublicIdPrefixes.dashboard, DASHBOARD_ID),
					OccurredAt: at(at(warehouse.ingested, 0).rows, 0).OccurredAt,
				}),
			])
		}),
	)

	it.effect("publishes to the audit queue instead of writing when the binding is present", () =>
		Effect.gen(function* () {
			const warehouse = recordingWarehouse()
			const sent: unknown[] = []
			yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				yield* audit.record({
					orgId: ORG,
					actor: { type: "user", userId: USER },
					source: "dashboard",
					action: "dashboard.created",
				})
			}).pipe(
				Effect.provide(
					Layer.effect(AuditLogService, AuditLogService.make).pipe(
						Layer.provide(warehouse.layer),
						Layer.provide(
							Layer.succeed(AuditEventsQueueProducer, {
								sendBatch: (messages) =>
									Effect.sync(() => {
										for (const message of messages) sent.push(message.body)
									}),
							}),
						),
					),
				),
			)
			expect(sent).toHaveLength(1)
			expect(sent[0]).toMatchObject({ orgId: ORG, action: "dashboard.created" })
			// The consumer performs the write; nothing reaches the warehouse directly.
			expect(warehouse.ingested).toEqual([])
		}),
	)

	it.effect("records through the queue with no warehouse in the queue-only layer", () =>
		Effect.gen(function* () {
			const sent: unknown[] = []
			const listed = yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				yield* audit.record({
					orgId: ORG,
					actor: { type: "user", userId: USER },
					source: "dashboard",
					action: "dashboard.created",
				})
				return yield* Effect.flip(audit.list(ORG, { limit: 10, offset: 0 }))
			}).pipe(
				Effect.provide(
					AuditLogService.layerQueueOnly.pipe(
						Layer.provide(
							Layer.succeed(AuditEventsQueueProducer, {
								sendBatch: (messages) =>
									Effect.sync(() => Arr.forEach(messages, (m) => sent.push(m.body))),
							}),
						),
					),
				),
			)
			expect(sent).toHaveLength(1)
			expect(sent[0]).toMatchObject({ orgId: ORG, action: "dashboard.created" })
			// Reading fails loudly instead of answering with an empty log.
			expect(listed._tag).toBe("@maple/http/errors/AuditLogPersistenceError")
		}),
	)

	it.effect("sends the entry after the response when the request can defer it", () =>
		Effect.gen(function* () {
			const warehouse = recordingWarehouse()
			const sent: unknown[] = []
			const deferred: Array<Effect.Effect<void>> = []
			yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				yield* audit.record({
					orgId: ORG,
					actor: { type: "user", userId: USER },
					source: "dashboard",
					action: "dashboard.created",
				})
			}).pipe(
				Effect.provideService(AfterResponse, (work) => Effect.sync(() => deferred.push(work))),
				Effect.provide(
					Layer.effect(AuditLogService, AuditLogService.make).pipe(
						Layer.provide(warehouse.layer),
						Layer.provide(
							Layer.succeed(AuditEventsQueueProducer, {
								sendBatch: (messages) =>
									Effect.sync(() => Arr.forEach(messages, (m) => sent.push(m.body))),
							}),
						),
					),
				),
			)
			// The response is not held for the send.
			expect(sent).toEqual([])
			yield* Effect.forEach(deferred, (work) => work, { discard: true })
			expect(sent).toHaveLength(1)
			expect(sent[0]).toMatchObject({ orgId: ORG, action: "dashboard.created" })
		}),
	)

	it.effect("writes directly before returning when there is no queue, even if the request can defer", () =>
		Effect.gen(function* () {
			const warehouse = recordingWarehouse()
			const deferred: Array<Effect.Effect<void>> = []
			yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				yield* audit.record({
					orgId: ORG,
					actor: { type: "user", userId: USER },
					source: "mcp",
					action: "dashboard.created",
				})
			}).pipe(
				Effect.provideService(AfterResponse, (work) => Effect.sync(() => deferred.push(work))),
				Effect.provide(
					Layer.effect(AuditLogService, AuditLogService.make).pipe(Layer.provide(warehouse.layer)),
				),
			)
			// A retried warehouse insert can outlive `waitUntil`, so it is never deferred.
			expect({ deferred: deferred.length, ingested: warehouse.ingested.length }).toEqual({
				deferred: 0,
				ingested: 1,
			})
		}),
	)

	it.effect("retries a failed send once and only then drops the entry, loudly", () =>
		Effect.gen(function* () {
			const warehouse = recordingWarehouse()
			const logs: Array<{ readonly message: string; readonly level: string }> = []
			let attempts = 0
			const before = (yield* Metric.value(auditDroppedTotal)).count
			yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				yield* audit.record({
					orgId: ORG,
					actor: { type: "api_key" },
					source: "api",
					action: "alert_rule.updated",
				})
			}).pipe(
				Effect.provide([
					Layer.effect(AuditLogService, AuditLogService.make).pipe(
						Layer.provide(warehouse.layer),
						Layer.provide(
							Layer.succeed(AuditEventsQueueProducer, {
								sendBatch: () =>
									Effect.suspend(() => {
										attempts += 1
										return Effect.fail(
											new QueueSendError({
												message: "broker down",
												cause: undefined,
											}),
										)
									}),
							}),
						),
					),
					Logger.layer([
						Logger.make(({ message, logLevel }) => {
							logs.push({ message: String(message), level: logLevel })
						}),
					]),
				]),
			)
			// The caller still succeeds and no direct warehouse write is attempted.
			expect({
				attempts,
				ingested: warehouse.ingested.length,
				dropped: (yield* Metric.value(auditDroppedTotal)).count - before,
				errors: Arr.map(
					Arr.filter(logs, (log) => log.level === "Error"),
					(log) => log.message,
				),
			}).toEqual({
				attempts: 2,
				ingested: 0,
				dropped: 1,
				errors: ["Audit entry dropped: queue send failed twice"],
			})
		}),
	)

	it.effect("a send that stalls past the timeout is retried, and the retry delivers it", () =>
		Effect.gen(function* () {
			const warehouse = recordingWarehouse()
			const sent: unknown[] = []
			let attempts = 0
			const before = (yield* Metric.value(auditDroppedTotal)).count
			const fiber = yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				yield* audit.record({
					orgId: ORG,
					actor: { type: "user", userId: USER },
					source: "dashboard",
					action: "dashboard.created",
				})
			}).pipe(
				Effect.provide(
					Layer.effect(AuditLogService, AuditLogService.make).pipe(
						Layer.provide(warehouse.layer),
						Layer.provide(
							Layer.succeed(AuditEventsQueueProducer, {
								sendBatch: (messages) =>
									Effect.suspend(() => {
										attempts += 1
										return attempts === 1
											? Effect.never
											: Effect.sync(() =>
													Arr.forEach(messages, (m) => sent.push(m.body)),
												)
									}),
							}),
						),
					),
				),
				Effect.forkChild,
			)
			yield* TestClock.adjust("2 seconds")
			yield* Fiber.join(fiber)
			expect({
				attempts,
				sent: sent.length,
				dropped: (yield* Metric.value(auditDroppedTotal)).count - before,
			}).toEqual({ attempts: 2, sent: 1, dropped: 0 })
		}),
	)

	it.effect("decodes stored rows: '' becomes null, documents parse, timestamps are UTC", () =>
		Effect.gen(function* () {
			const warehouse = recordingWarehouse([storedRow()])
			const rows = yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				return yield* audit.list(ORG, { limit: 10, offset: 0 })
			}).pipe(
				Effect.provide(
					Layer.effect(AuditLogService, AuditLogService.make).pipe(Layer.provide(warehouse.layer)),
				),
			)

			expect(rows).toHaveLength(1)
			const entry = at(rows, 0)
			expect(entry.orgId).toBe(ORG)
			expect(entry.userId).toBe(USER)
			expect(entry.apiKeyId).toBeNull()
			expect(entry.affectedUserId).toBeNull()
			expect(entry.denialReason).toBeNull()
			expect(entry.changedFields).toEqual(["name"])
			expect(entry.changes).toEqual({ fields: ["name"], before: { name: "a" }, after: { name: "b" } })
			expect(entry.metadata).toEqual({ reason: "rename" })
			expect(entry.occurredAt.toISOString()).toBe("2026-08-29T09:12:00.412Z")
			expect(entry.recordedAt.toISOString()).toBe("2026-08-29T09:12:00.900Z")
		}),
	)

	it.effect("an entry without a diff lists with null changed fields", () =>
		Effect.gen(function* () {
			const warehouse = recordingWarehouse([
				storedRow({ changes: "", changedFields: [], metadata: "" }),
			])
			const rows = yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				return yield* audit.list(ORG, { limit: 10, offset: 0 })
			}).pipe(
				Effect.provide(
					Layer.effect(AuditLogService, AuditLogService.make).pipe(Layer.provide(warehouse.layer)),
				),
			)
			expect(at(rows, 0).changes).toBeNull()
			expect(at(rows, 0).changedFields).toBeNull()
			expect(at(rows, 0).metadata).toBeNull()
		}),
	)

	it.effect("binds only the filters the caller set", () =>
		Effect.gen(function* () {
			const warehouse = recordingWarehouse()
			yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				yield* audit.list(ORG, { limit: 10, offset: 0 })
				yield* audit.list(ORG, {
					actorType: "api_key",
					excludeActionSuffixes: [".called"],
					changedField: "scopes",
					sinceMs: Date.UTC(2026, 7, 29, 9, 12, 0, 412),
					limit: 5,
					offset: 5,
				})
			}).pipe(
				Effect.provide(
					Layer.effect(AuditLogService, AuditLogService.make).pipe(Layer.provide(warehouse.layer)),
				),
			)

			const [plain, filtered] = warehouse.sql
			expect(plain).toContain(`OrgId = '${ORG}'`)
			expect(plain).not.toContain("ActorType =")
			expect(plain).not.toContain("has(ChangedFields")
			expect(plain).not.toContain("endsWith(")
			expect(plain).not.toContain("GROUP BY")
			expect(plain).not.toContain("argMax(")
			expect(plain).toContain("SELECT DISTINCT ON (occurredAt, id)")
			expect(plain).toContain(
				"(audit_log.OccurredAt, audit_log.Id) IN (SELECT DISTINCT ON (occurredAt, id)",
			)
			expect(plain).toContain("ORDER BY occurredAt DESC, id DESC, recordedAt DESC")
			expect(filtered).toContain("ActorType = 'api_key'")
			expect(filtered).toContain("has(ChangedFields, 'scopes')")
			expect(filtered).toContain("NOT (endsWith(audit_log.Action, '.called'))")
			expect(filtered).toContain("OccurredAt >= '2026-08-29 09:12:00.412'")
			expect(filtered).toMatch(/LIMIT 5\s+OFFSET 5/)
			// Never routed to an org's BYO warehouse.
			expect(plain).toContain("audit_log")
		}),
	)
})

/** Three entries with distinct timestamps: user, then api_key, then agent. */
const seedThree = Effect.gen(function* () {
	const audit = yield* AuditLogService
	yield* audit.record({
		orgId: ORG,
		actor: { type: "user", userId: USER },
		source: "dashboard",
		action: "dashboard.created",
		resourceId: DASHBOARD_ID,
		metadata: { name: "First" },
	})
	yield* TestClock.adjust("1 second")
	yield* audit.record({
		orgId: ORG,
		actor: { type: "api_key" },
		source: "api",
		action: "alert_rule.updated",
	})
	yield* TestClock.adjust("1 second")
	yield* audit.record({
		orgId: ORG,
		actor: { type: "agent", label: "triage-bot" },
		source: "mcp",
		action: "error_issue.state_change",
	})
})

// The in-memory layer backs every route and workflow test, so its filter and
// ordering semantics must match the warehouse query's.
describe("AuditLogService.layerMemory", () => {
	it.effect("round-trips a recorded entry and lists newest first", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				yield* seedThree

				const rows = yield* audit.list(ORG, { limit: 10, offset: 0 })
				expect(Arr.map(rows, (row) => row.action)).toEqual([
					"error_issue.state_change",
					"alert_rule.updated",
					"dashboard.created",
				])

				const oldest = at(rows, 2)
				expect(oldest.actorType).toBe("user")
				expect(oldest.userId).toBe(USER)
				expect(oldest.source).toBe("dashboard")
				expect(oldest.resourceType).toBe("dashboard")
				expect(oldest.resourceId).toBe(encodePublicId(PublicIdPrefixes.dashboard, DASHBOARD_ID))
				expect(oldest.metadata).toEqual({ name: "First" })

				const newest = at(rows, 0)
				expect(newest.actorType).toBe("agent")
				expect(newest.actorLabel).toBe("triage-bot")
			}).pipe(Effect.provide(AuditLogService.layerMemory))

			// filters by actor type and outcome, and pages newest-first
			yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				yield* seedThree
				yield* audit.record({
					orgId: ORG,
					actor: { type: "user", userId: USER },
					source: "dashboard",
					action: "alert_rule.deleted",
					outcome: "denied",
					denialReason: "missing role: admin",
				})

				const apiKeyRows = yield* audit.list(ORG, { actorType: "api_key", limit: 10, offset: 0 })
				expect(Arr.map(apiKeyRows, (row) => row.action)).toEqual(["alert_rule.updated"])
				expect(yield* audit.list(ORG, { actorType: "system", limit: 10, offset: 0 })).toEqual([])

				const denied = yield* audit.list(ORG, { outcome: "denied", limit: 10, offset: 0 })
				expect(Arr.map(denied, (row) => row.action)).toEqual(["alert_rule.deleted"])
				expect(at(denied, 0).denialReason).toBe("missing role: admin")

				const secondPage = yield* audit.list(ORG, { limit: 2, offset: 2 })
				expect(Arr.map(secondPage, (row) => row.action)).toEqual([
					"alert_rule.updated",
					"dashboard.created",
				])

				const firstTwo = yield* audit.list(ORG, { limit: 2, offset: 0 })
				const boundary = at(firstTwo, 1)
				const keysetPage = yield* audit.list(ORG, {
					limit: 2,
					offset: 0,
					before: { occurredAtMs: boundary.occurredAt.getTime(), id: boundary.id },
				})
				expect(Arr.map(keysetPage, (row) => row.action)).toEqual([
					"alert_rule.updated",
					"dashboard.created",
				])
			}).pipe(Effect.provide(AuditLogService.layerMemory))

			// stores update diffs and filters by changed field
			yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				yield* seedThree
				yield* audit.record({
					orgId: ORG,
					actor: { type: "user", userId: USER },
					source: "dashboard",
					action: "dashboard.updated",
					changes: { fields: ["name"], before: { name: "a" }, after: { name: "b" } },
				})

				const rows = yield* audit.list(ORG, { changedField: "name", limit: 10, offset: 0 })
				expect(Arr.map(rows, (row) => row.action)).toEqual(["dashboard.updated"])
				expect(at(rows, 0).changedFields).toEqual(["name"])
				expect(at(rows, 0).changes).toEqual({
					fields: ["name"],
					before: { name: "a" },
					after: { name: "b" },
				})
				expect(yield* audit.list(ORG, { changedField: "description", limit: 10, offset: 0 })).toEqual(
					[],
				)
			}).pipe(Effect.provide(AuditLogService.layerMemory))
		}),
	)

	it.effect("leaves out access entries before the limit, so changes behind many reads still list", () =>
		Effect.gen(function* () {
			const audit = yield* AuditLogService
			yield* seedThree
			for (const action of [
				"mcp_tool.called",
				"telemetry.read",
				"telemetry.sql_executed",
				"api.request",
			] as const) {
				yield* TestClock.adjust("1 second")
				yield* audit.record({ orgId: ORG, actor: { type: "agent" }, source: "mcp", action })
			}

			const changes = yield* audit.list(ORG, {
				excludeActionSuffixes: AUDIT_ACCESS_ACTION_SUFFIXES,
				limit: 2,
				offset: 0,
			})
			expect(Arr.map(changes, (row) => row.action)).toEqual([
				"error_issue.state_change",
				"alert_rule.updated",
			])
		}).pipe(Effect.provide(AuditLogService.layerMemory)),
	)

	it.effect("the changes kind keeps denied access; the access kind lists only access", () =>
		Effect.gen(function* () {
			const audit = yield* AuditLogService
			yield* audit.record({
				orgId: ORG,
				actor: { type: "user", userId: USER },
				source: "dashboard",
				action: "dashboard.created",
				resourceId: DASHBOARD_ID,
			})
			yield* TestClock.adjust("1 second")
			yield* audit.record({
				orgId: ORG,
				actor: { type: "agent" },
				source: "mcp",
				action: "telemetry.read",
			})
			yield* TestClock.adjust("1 second")
			yield* audit.record({
				orgId: ORG,
				actor: { type: "agent" },
				source: "mcp",
				action: "telemetry.sql_executed",
				outcome: "denied",
				denialReason: "write statement",
			})
			const actions = (rows: ReadonlyArray<{ readonly action: string }>) =>
				Arr.map(rows, (row) => row.action)
			expect(actions(yield* audit.list(ORG, { actionKind: "changes", limit: 10, offset: 0 }))).toEqual([
				"telemetry.sql_executed",
				"dashboard.created",
			])
			expect(actions(yield* audit.list(ORG, { actionKind: "access", limit: 10, offset: 0 }))).toEqual([
				"telemetry.sql_executed",
				"telemetry.read",
			])
		}).pipe(Effect.provide(AuditLogService.layerMemory)),
	)

	it.effect("compiles the changes kind to an exclusion that keeps denied entries", () =>
		Effect.gen(function* () {
			const warehouse = recordingWarehouse()
			yield* Effect.gen(function* () {
				const audit = yield* AuditLogService
				yield* audit.list(ORG, { actionKind: "changes", limit: 5, offset: 0 })
				yield* audit.list(ORG, { actionKind: "access", limit: 5, offset: 0 })
			}).pipe(
				Effect.provide(
					Layer.effect(AuditLogService, AuditLogService.make).pipe(Layer.provide(warehouse.layer)),
				),
			)
			const [changes, access] = warehouse.sql
			expect(changes).toContain("NOT ((endsWith(audit_log.Action, '.read')")
			expect(changes).toContain("OR audit_log.Outcome = 'denied')")
			expect(access).toContain("endsWith(audit_log.Action, '.sql_executed')")
			expect(access).not.toContain("NOT (endsWith(")
		}),
	)

	// The credential and the surface are the two facts a mutation handler cannot
	// re-derive, and getting them wrong is what made API-key and MCP actions read
	// back as dashboard sessions.
	describe("recordHttpAudit attribution", () => {
		const tenant = new CurrentTenant.TenantSchema({
			orgId: ORG,
			userId: USER,
			roles: [],
			permissions: Policy.grantsOf([]),
			authMode: "self_hosted",
		})

		const recordAs = (
			info: AuditActorInfo | undefined,
			options?: {
				readonly tenant?: CurrentTenant.TenantSchema
				readonly metadata?: Record<string, unknown>
			},
		) =>
			Effect.gen(function* () {
				const audit = yield* AuditLogService
				yield* recordHttpAudit("dashboard.created", {
					resourceId: DASHBOARD_ID,
					...Option.match(Option.fromUndefinedOr(options?.metadata), {
						onNone: () => undefined,
						onSome: (metadata) => ({ metadata }),
					}),
				})
				const rows = yield* audit.list(ORG, { limit: 1, offset: 0 })
				return at(rows, 0)
			}).pipe(
				Effect.provideService(CurrentTenant.Context, options?.tenant ?? tenant),
				Effect.provideService(CurrentAuditActor, info),
				Effect.provide(AuditLogService.layerMemory),
			)

		it.effect("attributes an API-key request to the key and preserves its frozen label", () =>
			Effect.gen(function* () {
				{
					const row = yield* recordAs({
						type: "api_key",
						apiKeyId: API_KEY,
						label: "Deploy bot",
						source: "api",
					})
					expect(row.actorType).toBe("api_key")
					expect(row.source).toBe("api")
					expect(row.apiKeyId).toBe(API_KEY)
					expect(row.actorLabel).toBe("Deploy bot")
				}
				{
					// preserves a device credential's label on mutations
					const row = yield* recordAs({
						type: "user",
						label: "Device credential",
						source: "api",
						client: "mobile",
					})
					expect(row.actorType).toBe("user")
					expect(row.source).toBe("api")
					expect(row.actorLabel).toBe("Device credential")
				}
				{
					// stamps impersonation metadata onto mutations
					const impersonatedTenant = new CurrentTenant.TenantSchema({
						orgId: ORG,
						userId: USER,
						roles: [],
						permissions: Policy.grantsOf([]),
						authMode: "clerk",
						impersonation: { actorId: "user_support", sessionId: "sess_imp_1" },
					})
					const withoutCallerMeta = yield* recordAs(
						{ type: "user", source: "dashboard" },
						{ tenant: impersonatedTenant },
					)
					expect(withoutCallerMeta.metadata).toEqual({
						impersonator_id: "user_support",
						impersonation_session_id: "sess_imp_1",
					})

					const withCallerMeta = yield* recordAs(
						{ type: "user", source: "dashboard" },
						{ tenant: impersonatedTenant, metadata: { name: "First" } },
					)
					expect(withCallerMeta.metadata).toEqual({
						name: "First",
						impersonator_id: "user_support",
						impersonation_session_id: "sess_imp_1",
					})
				}
				{
					// records the MCP surface rather than assuming a dashboard session
					const row = yield* recordAs({ type: "api_key", source: "mcp" })
					expect(row.source).toBe("mcp")
					expect(row.actorType).toBe("api_key")
				}
				{
					// records Maple's own internal-token actions as system
					const row = yield* recordAs({ type: "system", source: "system" })
					expect(row.actorType).toBe("system")
					expect(row.source).toBe("system")
					expect(row.userId).toBeNull()
				}
				{
					// falls back to the tenant user when no middleware set the reference
					const row = yield* recordAs(undefined)
					expect(row.actorType).toBe("user")
					expect(row.source).toBe("dashboard")
					expect(row.userId).toBe(USER)
					expect(row.apiKeyId).toBeNull()
					expect(row.actorId).toBeNull()
				}
			}),
		)
	})
})
