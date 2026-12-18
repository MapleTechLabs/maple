import { afterEach, assert, describe, it } from "@effect/vitest"
import { Clock, Effect, Layer, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations, SmartAlertsShadowDecisions } from "@maple/db/tables"
import { AlertDestinationId, OrgId, UserId } from "@maple/domain/http"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { queueOrgErasures } from "@maple/backend/services/org/org-erasure"
import {
	SMART_ALERTS_SHADOW_RETENTION_MS,
	SmartAlertsShadowService,
	type SmartAlertsShadowReport,
} from "./SmartAlertsShadowService"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const ORG = Schema.decodeSync(OrgId)("org_shadow")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_other")
const USER = Schema.decodeSync(UserId)("user_admin")
const asDestinationId = Schema.decodeSync(AlertDestinationId)
const PAGER = asDestinationId("00000000-0000-4000-8000-000000000001")
const CHANNEL = asDestinationId("00000000-0000-4000-8000-000000000002")
const THEIRS = asDestinationId("00000000-0000-4000-8000-000000000003")

const addDestination = (orgId: OrgId, id: AlertDestinationId) =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AlertDestinations).values({
					id,
					orgId,
					name: id,
					type: "webhook",
					enabled: true,
					configJson: { url: "https://example.test/hook" },
					secretCiphertext: "test",
					secretIv: "test",
					secretTag: "test",
					createdAt: now,
					updatedAt: now,
					createdBy: "user_test",
					updatedBy: "user_test",
				}),
			),
		)
	})

// 2026-12-17T00:00:00Z, on a minute boundary.
const NOW_MS = 1797465600000
const NOW = NOW_MS / 1000

const provide = <A, E>(effect: Effect.Effect<A, E, SmartAlertsShadowService | Database>) =>
	effect.pipe(
		Effect.provide(Layer.provideMerge(SmartAlertsShadowService.layer, createTestDb(trackedDbs).layer)),
	)

const report = (overrides: Partial<SmartAlertsShadowReport> = {}): SmartAlertsShadowReport => ({
	through: NOW - 120,
	warmupMinutes: 120,
	version: "25.0.0-shadow.1",
	events: [
		{ minute: NOW - 180, decision: "warn", service: "maple-api", reason: "database_latency" },
		{ minute: NOW - 240, decision: "held", service: "maple-api", reason: "low_traffic" },
		{ minute: NOW - 240, decision: "warn", service: "maple-ingest", reason: "error_rate" },
	],
	...overrides,
})

describe("SmartAlertsShadowService", () => {
	it.effect("has no state and no decisions for an org the worker never reported on", () =>
		provide(
			Effect.gen(function* () {
				const service = yield* SmartAlertsShadowService
				const status = yield* service.status(ORG)
				assert.strictEqual(status.state, null)
				assert.deepStrictEqual(status.counts, {
					page: 0,
					update: 0,
					warn: 0,
					held: 0,
					database_review: 0,
					recurrence_review: 0,
					diagnostic: 0,
				})
				assert.deepStrictEqual(yield* service.listDecisions(ORG, { limit: 10, offset: 0 }), [])
			}),
		),
	)

	it.effect("stores a report, counts it by kind and lists it newest minute first", () =>
		provide(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const service = yield* SmartAlertsShadowService
				assert.deepStrictEqual(yield* service.recordReport(ORG, report()), { stored: 3 })

				const status = yield* service.status(ORG)
				assert.deepStrictEqual(status.state, {
					processedThroughMs: (NOW - 120) * 1000,
					warmupMinutes: 120,
					version: "25.0.0-shadow.1",
					reportedAtMs: NOW_MS,
				})
				assert.strictEqual(status.counts.warn, 2)
				assert.strictEqual(status.counts.held, 1)
				assert.strictEqual(status.counts.page, 0)

				const all = yield* service.listDecisions(ORG, { limit: 10, offset: 0 })
				assert.deepStrictEqual(
					Arr.map(all, (row) => [row.minuteMs, row.decision, row.service, row.reason]),
					[
						[(NOW - 180) * 1000, "warn", "maple-api", "database_latency"],
						[(NOW - 240) * 1000, "held", "maple-api", "low_traffic"],
						[(NOW - 240) * 1000, "warn", "maple-ingest", "error_rate"],
					],
				)
				assert.strictEqual(all[0]?.recordedAtMs, NOW_MS)

				const warns = yield* service.listDecisions(ORG, { limit: 10, offset: 0, decision: "warn" })
				assert.deepStrictEqual(
					Arr.map(warns, (row) => row.service),
					["maple-api", "maple-ingest"],
				)
				const second = yield* service.listDecisions(ORG, { limit: 1, offset: 1 })
				assert.deepStrictEqual(
					Arr.map(second, (row) => row.decision),
					["held"],
				)
			}),
		),
	)

	it.effect("stores a report sent twice once, and moves the state to the later report", () =>
		provide(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const service = yield* SmartAlertsShadowService
				yield* service.recordReport(ORG, report({ warmupMinutes: 90 }))
				yield* TestClock.adjust("1 minute")
				const again = yield* service.recordReport(
					ORG,
					report({
						through: NOW - 60,
						events: [
							...report().events,
							{ minute: NOW - 120, decision: "page", service: "maple-api", reason: "outage" },
						],
					}),
				)
				assert.deepStrictEqual(again, { stored: 1 })

				const status = yield* service.status(ORG)
				assert.deepStrictEqual(status.state, {
					processedThroughMs: (NOW - 60) * 1000,
					warmupMinutes: 120,
					version: "25.0.0-shadow.1",
					reportedAtMs: NOW_MS + 60_000,
				})
				assert.strictEqual(status.counts.warn, 2)
				assert.strictEqual(status.counts.page, 1)
				assert.strictEqual((yield* service.listDecisions(ORG, { limit: 10, offset: 0 })).length, 4)
			}),
		),
	)

	it.effect("records the state of a tick that decided nothing", () =>
		provide(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const service = yield* SmartAlertsShadowService
				assert.deepStrictEqual(
					yield* service.recordReport(ORG, report({ warmupMinutes: 12, events: [] })),
					{ stored: 0 },
				)
				assert.strictEqual((yield* service.status(ORG)).state?.warmupMinutes, 12)
			}),
		),
	)

	it.effect("drops decisions past retention on the next report, for that org only", () =>
		provide(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const service = yield* SmartAlertsShadowService
				yield* service.recordReport(ORG, report())
				yield* service.recordReport(OTHER_ORG, report())

				// Past retention for all three decisions, then a tick that decides something new.
				yield* TestClock.adjust(SMART_ALERTS_SHADOW_RETENTION_MS)
				const later = NOW + SMART_ALERTS_SHADOW_RETENTION_MS / 1000
				yield* service.recordReport(
					ORG,
					report({
						through: later - 120,
						events: [
							{
								minute: later - 180,
								decision: "update",
								service: "maple-api",
								reason: "still_failing",
							},
						],
					}),
				)

				const kept = yield* service.listDecisions(ORG, { limit: 10, offset: 0 })
				assert.deepStrictEqual(
					Arr.map(kept, (row) => row.decision),
					["update"],
				)
				// The other org's rows are past retention too, so it no longer reads them, but only
				// its own report drops them.
				const database = yield* Database
				const stored = yield* database.execute((db) =>
					db.run(
						PG.from(SmartAlertsShadowDecisions)
							.select(($) => ({ minute: $.minute }))
							.where(($) => [$.orgId.eq(OTHER_ORG)]),
					),
				)
				assert.strictEqual(stored.length, 3)
				assert.deepStrictEqual(yield* service.listDecisions(OTHER_ORG, { limit: 10, offset: 0 }), [])
			}),
		),
	)

	it.effect("stops reading decisions past retention when no later report prunes them", () =>
		provide(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const service = yield* SmartAlertsShadowService
				yield* service.recordReport(ORG, report())

				// The newest decision is 180 seconds old; just short of retention it is still read.
				yield* TestClock.adjust(SMART_ALERTS_SHADOW_RETENTION_MS - 181_000)
				assert.strictEqual((yield* service.listDecisions(ORG, { limit: 10, offset: 0 })).length, 1)
				assert.strictEqual((yield* service.status(ORG)).counts.warn, 1)

				yield* TestClock.adjust(2000)
				assert.deepStrictEqual(yield* service.listDecisions(ORG, { limit: 10, offset: 0 }), [])
				const status = yield* service.status(ORG)
				assert.strictEqual(status.counts.warn, 0)
				assert.strictEqual(status.counts.held, 0)
				// The state is not a decision: it still says when the worker last reported.
				assert.strictEqual(status.state?.reportedAtMs, NOW_MS)
			}),
		),
	)

	it.effect("stores nothing for an org whose deletion has started, and clears what it had", () =>
		provide(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const service = yield* SmartAlertsShadowService
				const database = yield* Database
				yield* service.recordReport(ORG, report())
				yield* service.recordReport(OTHER_ORG, report())

				// A deletion queues its erasures before its purge; this report lands behind both.
				yield* database.execute((db) => queueOrgErasures(db, ORG, NOW_MS))
				assert.deepStrictEqual(
					yield* service.recordReport(
						ORG,
						report({
							events: [
								{
									minute: NOW - 300,
									decision: "page",
									service: "checkout",
									reason: "outage",
								},
							],
						}),
					),
					{ stored: 0 },
				)

				assert.strictEqual((yield* service.status(ORG)).state, null)
				assert.deepStrictEqual(yield* service.listDecisions(ORG, { limit: 10, offset: 0 }), [])
				assert.strictEqual(
					(yield* service.listDecisions(OTHER_ORG, { limit: 10, offset: 0 })).length,
					3,
				)
			}),
		),
	)

	it.effect("stores text that carries a NUL without it", () =>
		provide(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const service = yield* SmartAlertsShadowService
				const events: SmartAlertsShadowReport["events"] = [
					{ minute: NOW - 180, decision: "warn", service: "api\u0000", reason: "a\u0000b" },
				]
				assert.deepStrictEqual(yield* service.recordReport(ORG, report({ events })), { stored: 1 })
				const [stored] = yield* service.listDecisions(ORG, { limit: 10, offset: 0 })
				assert.strictEqual(stored?.service, "api")
				assert.strictEqual(stored?.reason, "ab")
				// The resend is still the same decision.
				assert.deepStrictEqual(yield* service.recordReport(ORG, report({ events })), { stored: 0 })
			}),
		),
	)

	it.effect("stores what the worker measured with its decision, its text without NUL", () =>
		provide(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const service = yield* SmartAlertsShadowService
				const events: SmartAlertsShadowReport["events"] = [
					{
						minute: NOW - 180,
						decision: "warn",
						service: "vcs",
						reason: "latency",
						evidence: {
							metric: "p95\u0000 latency",
							value: 1840,
							unit: "ms",
							target: "GET\u0000 /sync",
						},
					},
					{ minute: NOW - 180, decision: "held", service: "vcs", reason: "low_traffic" },
				]
				assert.deepStrictEqual(yield* service.recordReport(ORG, report({ events })), { stored: 2 })
				const database = yield* Database
				const stored = yield* database.execute((db) =>
					db.run(
						PG.from(SmartAlertsShadowDecisions)
							.select(($) => ({ decision: $.decision, evidence: $.evidenceJson }))
							.where(($) => [$.orgId.eq(ORG)])
							.orderBy(["decision", "asc"]),
					),
				)
				assert.deepStrictEqual(stored, [
					{ decision: "held", evidence: null },
					{
						decision: "warn",
						evidence: { metric: "p95 latency", value: 1840, unit: "ms", target: "GET /sync" },
					},
				])
			}),
		),
	)

	it.effect("keeps a decision whose evidence text is only NUL or a lone surrogate", () =>
		provide(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const service = yield* SmartAlertsShadowService
				const events: SmartAlertsShadowReport["events"] = [
					{
						minute: NOW - 180,
						decision: "warn",
						service: "a",
						reason: "latency",
						evidence: { metric: "p95", value: 1, unit: "ms", target: "\u0000" },
					},
					{
						minute: NOW - 180,
						decision: "warn",
						service: "b",
						reason: "latency",
						evidence: { metric: "\u0000", value: 1, unit: "ms" },
					},
					{
						minute: NOW - 180,
						decision: "warn",
						service: "c\uD800",
						reason: "latency",
						evidence: { metric: "p95\uD800", value: 1, unit: "ms", target: "\uDC00x" },
					},
				]
				assert.deepStrictEqual(yield* service.recordReport(ORG, report({ events })), { stored: 3 })
				const database = yield* Database
				const stored = yield* database.execute((db) =>
					db.run(
						PG.from(SmartAlertsShadowDecisions)
							.select(($) => ({ service: $.service, evidence: $.evidenceJson }))
							.where(($) => [$.orgId.eq(ORG)])
							.orderBy(["service", "asc"]),
					),
				)
				assert.deepStrictEqual(stored, [
					{ service: "a", evidence: { metric: "p95", value: 1, unit: "ms" } },
					{ service: "b", evidence: null },
					{
						service: "c\uFFFD",
						evidence: { metric: "p95\uFFFD", value: 1, unit: "ms", target: "\uFFFDx" },
					},
				])
			}),
		),
	)

	it.effect("keeps one org's state and decisions out of another's", () =>
		provide(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const service = yield* SmartAlertsShadowService
				yield* service.recordReport(ORG, report())
				yield* service.recordReport(
					OTHER_ORG,
					report({
						warmupMinutes: 5,
						version: "25.0.0-shadow.2",
						events: [
							{ minute: NOW - 180, decision: "page", service: "checkout", reason: "outage" },
						],
					}),
				)

				const own = yield* service.status(ORG)
				assert.strictEqual(own.state?.warmupMinutes, 120)
				assert.strictEqual(own.counts.page, 0)
				assert.strictEqual(own.counts.warn, 2)

				const other = yield* service.status(OTHER_ORG)
				assert.strictEqual(other.state?.version, "25.0.0-shadow.2")
				assert.deepStrictEqual(
					Arr.map(
						yield* service.listDecisions(OTHER_ORG, { limit: 10, offset: 0 }),
						(row) => row.service,
					),
					["checkout"],
				)
			}),
		),
	)

	it.effect("has no destinations until settings are saved, then reads back what was saved", () =>
		provide(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const service = yield* SmartAlertsShadowService
				assert.deepStrictEqual(yield* service.settings(ORG), {
					pageDestinationIds: [],
					warningDestinationIds: [],
					updatedAtMs: null,
				})
				yield* addDestination(ORG, PAGER)
				yield* addDestination(ORG, CHANNEL)
				const saved = yield* service.saveSettings(ORG, USER, {
					pageDestinationIds: [PAGER, CHANNEL, PAGER],
					warningDestinationIds: [CHANNEL],
				})
				assert.deepStrictEqual(saved, {
					pageDestinationIds: [PAGER, CHANNEL],
					warningDestinationIds: [CHANNEL],
					updatedAtMs: NOW_MS,
				})
				assert.deepStrictEqual(yield* service.settings(ORG), saved)
				// Another org reads its own, which is nothing.
				assert.deepStrictEqual((yield* service.settings(OTHER_ORG)).pageDestinationIds, [])
				// A second save replaces both lists.
				yield* service.saveSettings(ORG, USER, { pageDestinationIds: [], warningDestinationIds: [] })
				assert.deepStrictEqual((yield* service.settings(ORG)).pageDestinationIds, [])
			}),
		),
	)

	it.effect("refuses a destination the org does not have and keeps what was saved", () =>
		provide(
			Effect.gen(function* () {
				const service = yield* SmartAlertsShadowService
				yield* addDestination(ORG, PAGER)
				yield* addDestination(OTHER_ORG, THEIRS)
				yield* service.saveSettings(ORG, USER, {
					pageDestinationIds: [PAGER],
					warningDestinationIds: [],
				})
				const refused = yield* Effect.flip(
					service.saveSettings(ORG, USER, {
						pageDestinationIds: [PAGER],
						warningDestinationIds: [THEIRS, CHANNEL],
					}),
				)
				assert.strictEqual(
					refused._tag,
					"@maple/backend/services/alerts/SmartAlertsUnknownDestinationError",
				)
				if (refused._tag === "@maple/backend/services/alerts/SmartAlertsUnknownDestinationError")
					assert.deepStrictEqual(refused.destinationIds, [THEIRS, CHANNEL])
				assert.deepStrictEqual(yield* service.settings(ORG), {
					...(yield* service.settings(ORG)),
					pageDestinationIds: [PAGER],
					warningDestinationIds: [],
				})
			}),
		),
	)

	it.effect("leaves out a saved destination that was deleted since", () =>
		provide(
			Effect.gen(function* () {
				const service = yield* SmartAlertsShadowService
				yield* addDestination(ORG, PAGER)
				yield* addDestination(ORG, CHANNEL)
				yield* service.saveSettings(ORG, USER, {
					pageDestinationIds: [PAGER, CHANNEL],
					warningDestinationIds: [PAGER],
				})
				const database = yield* Database
				yield* database.execute((db) =>
					db.run(PG.deleteFrom(AlertDestinations).where(($) => [$.id.eq(PAGER)])),
				)
				const read = yield* service.settings(ORG)
				assert.deepStrictEqual(read.pageDestinationIds, [CHANNEL])
				assert.deepStrictEqual(read.warningDestinationIds, [])
			}),
		),
	)
})
