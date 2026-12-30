import { assert, describe, it } from "@effect/vitest"
import { Clock, Effect, Layer, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDestinations,
	AlertIncidentEvents,
	AlertIncidents,
	AlertRules,
	OrgErasures,
	SmartAlertsShadowDecisions,
} from "@maple/db/tables"
import { AlertDestinationId, OrgId, UserId } from "@maple/domain/http"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { Database } from "@maple/backend-platform/DatabaseLive"
import {
	SMART_ALERTS_SHADOW_RETENTION_MS,
	SMART_ALERTS_UNSCORED_AFTER_MS,
	SmartAlertsShadowService,
	type SmartAlertsShadowReport,
} from "./SmartAlertsShadowService"
import { SMART_ALERT_AUTO_RESOLVE_QUIET_MS, UNSCORED_RESOLVE_DETAIL } from "./smart-alerts-incidents"

const freshDb = useFreshTestDb()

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
	effect.pipe(Effect.provide(Layer.provideMerge(SmartAlertsShadowService.layer, freshDb().layer)))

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

	it.effect("stores nothing for an org whose deletion has started, and clears what it had", () =>
		provide(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const service = yield* SmartAlertsShadowService
				const database = yield* Database
				yield* service.recordReport(ORG, report())
				yield* service.recordReport(OTHER_ORG, report())

				// A deletion queues its erasures before its purge; this report lands behind both.
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(OrgErasures).values({
							id: "0190f2b3-0000-7000-8000-0000000000e1",
							orgId: ORG,
							kind: "replay_blobs",
							target: `v1/${ORG}/`,
							attempts: 0,
							lastError: null,
							nextAttemptAt: NOW_MS,
							createdAt: NOW_MS,
						}),
					),
				)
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

	it.effect("names an org as notified only while a saved destination is switched on", () =>
		provide(
			Effect.gen(function* () {
				const service = yield* SmartAlertsShadowService
				const database = yield* Database
				yield* addDestination(ORG, PAGER)
				yield* addDestination(OTHER_ORG, THEIRS)
				assert.deepStrictEqual(yield* service.notifiedOrgs([ORG, OTHER_ORG]), [])
				yield* service.saveSettings(ORG, USER, {
					pageDestinationIds: [],
					warningDestinationIds: [PAGER],
				})
				assert.deepStrictEqual(yield* service.notifiedOrgs([ORG, OTHER_ORG]), [ORG])
				assert.deepStrictEqual(yield* service.notifiedOrgs([OTHER_ORG]), [])
				assert.deepStrictEqual(yield* service.notifiedOrgs([]), [])
				yield* database.execute((db) =>
					db.run(
						PG.update(AlertDestinations)
							.set({ enabled: false })
							.where(($) => [$.id.eq(PAGER)]),
					),
				)
				assert.deepStrictEqual(yield* service.notifiedOrgs([ORG, OTHER_ORG]), [])
			}),
		),
	)

	it.effect("opens, escalates, and auto-resolves real alert incidents and syncs rule destinations", () =>
		provide(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const service = yield* SmartAlertsShadowService
				const database = yield* Database
				yield* addDestination(ORG, PAGER)
				yield* addDestination(ORG, CHANNEL)
				yield* service.saveSettings(ORG, USER, {
					pageDestinationIds: [PAGER],
					warningDestinationIds: [CHANNEL],
				})

				// Backing smart_alert rule is created with synced tier destinations.
				const rules = yield* database.execute((db) =>
					db.run(
						PG.from(AlertRules)
							.select()
							.where(($) => [$.orgId.eq(ORG), $.signalType.eq("smart_alert")]),
					),
				)
				assert.strictEqual(rules.length, 1)
				assert.strictEqual(rules[0]?.name, "Maple AI Alerts")
				assert.deepStrictEqual(rules[0]?.destinationIdsJson, [CHANNEL, PAGER])
				assert.deepStrictEqual(rules[0]?.thresholdsJson, [
					{
						severity: "warning",
						value: 1,
						upper: null,
						recoveryValue: null,
						destinationIds: [CHANNEL],
					},
					{
						severity: "critical",
						value: 2,
						upper: null,
						recoveryValue: null,
						destinationIds: [PAGER],
					},
				])

				// A warn decision opens a warning incident; a later page escalates it to critical.
				yield* service.recordReport(
					ORG,
					report({
						through: NOW - 120,
						events: [
							{
								minute: NOW - 180,
								decision: "warn",
								service: "checkout-api",
								reason: "latency_spike",
							},
						],
					}),
				)
				const afterWarn = yield* database.execute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select()
							.where(($) => [$.orgId.eq(ORG), $.signalType.eq("smart_alert")]),
					),
				)
				assert.strictEqual(afterWarn.length, 1)
				assert.strictEqual(afterWarn[0]?.severity, "warning")
				assert.strictEqual(afterWarn[0]?.status, "open")
				assert.strictEqual(afterWarn[0]?.groupKey, "checkout-api")

				// Acknowledge the warning incident; escalating to critical must clear acknowledgement.
				yield* database.execute((db) =>
					db.run(
						PG.update(AlertIncidents)
							.set({
								acknowledgedAt: NOW_MS,
								acknowledgedByUserId: USER,
								acknowledgedByName: "Admin",
								acknowledgedVia: "web",
							})
							.where(($) => [$.orgId.eq(ORG), $.id.eq(afterWarn[0]!.id)]),
					),
				)

				yield* service.recordReport(
					ORG,
					report({
						through: NOW - 60,
						events: [
							{
								minute: NOW - 120,
								decision: "page",
								service: "checkout-api",
								reason: "severe_errors",
							},
						],
					}),
				)
				const afterPage = yield* database.execute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select()
							.where(($) => [$.orgId.eq(ORG), $.signalType.eq("smart_alert")]),
					),
				)
				assert.strictEqual(afterPage.length, 1)
				assert.strictEqual(afterPage[0]?.severity, "critical")
				assert.strictEqual(afterPage[0]?.peakSeverity, "critical")
				assert.isNull(afterPage[0]?.acknowledgedAt)

				// Service and time-window filters work on listDecisions.
				const filtered = yield* service.listDecisions(ORG, {
					limit: 10,
					offset: 0,
					service: "checkout-api",
					sinceMs: (NOW - 120) * 1000,
					untilMs: (NOW - 120) * 1000,
				})
				assert.deepStrictEqual(
					Arr.map(filtered, (d) => d.decision),
					["page"],
				)

				// Quiet scoring past SMART_ALERT_AUTO_RESOLVE_QUIET_MS auto-resolves the open incident.
				const quietLater = NOW + SMART_ALERT_AUTO_RESOLVE_QUIET_MS / 1000
				yield* TestClock.setTime(quietLater * 1000)
				yield* service.recordReport(
					ORG,
					report({
						through: quietLater,
						events: [],
					}),
				)
				const afterQuiet = yield* database.execute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select()
							.where(($) => [$.orgId.eq(ORG), $.signalType.eq("smart_alert")]),
					),
				)
				assert.strictEqual(afterQuiet[0]?.status, "resolved")
			}),
		),
	)

	it.effect("closes incidents and drops old decisions of an org no longer scored", () =>
		provide(
			Effect.gen(function* () {
				yield* TestClock.setTime(NOW_MS)
				const service = yield* SmartAlertsShadowService
				const database = yield* Database
				yield* service.recordReport(ORG, report())
				yield* service.recordReport(OTHER_ORG, report())
				const openIncidents = (orgId: OrgId) =>
					Effect.map(
						database.execute((db) =>
							db.run(
								PG.from(AlertIncidents)
									.select("id")
									.where(($) => [$.orgId.eq(orgId), $.status.eq("open")]),
							),
						),
						(rows) => rows.length,
					)
				const decisions = (orgId: OrgId) =>
					Effect.map(
						database.execute((db) =>
							db.run(
								PG.from(SmartAlertsShadowDecisions)
									.select("minute")
									.where(($) => [$.orgId.eq(orgId)]),
							),
						),
						(rows) => rows.length,
					)

				// A day without a report could still be the worker restarting.
				yield* TestClock.adjust(SMART_ALERTS_UNSCORED_AFTER_MS)
				assert.deepStrictEqual(yield* service.settleUnscored, { orgs: 0, closedFor: 0 })
				assert.strictEqual(yield* openIncidents(ORG), 2)

				yield* TestClock.adjust(1)
				const minute = NOW + SMART_ALERTS_UNSCORED_AFTER_MS / 1000 - 60
				yield* service.recordReport(
					OTHER_ORG,
					report({
						through: minute + 60,
						events: [{ minute, decision: "warn", service: "maple-api", reason: "error_rate" }],
					}),
				)
				const scoredOpen = yield* openIncidents(OTHER_ORG)
				assert.isAbove(scoredOpen, 0)
				assert.deepStrictEqual(yield* service.settleUnscored, { orgs: 1, closedFor: 1 })
				assert.strictEqual(yield* openIncidents(ORG), 0)
				assert.strictEqual(yield* openIncidents(OTHER_ORG), scoredOpen)
				assert.strictEqual(yield* decisions(ORG), 3)

				const [event] = yield* database.execute((db) =>
					db.run(
						PG.from(AlertIncidentEvents)
							.select("type", "detail")
							.where(($) => [$.orgId.eq(ORG)])
							.limit(1),
					),
				)
				assert.deepStrictEqual(event, { type: "resolved", detail: UNSCORED_RESOLVE_DETAIL })

				yield* TestClock.adjust(SMART_ALERTS_SHADOW_RETENTION_MS)
				yield* service.settleUnscored
				assert.strictEqual(yield* decisions(ORG), 0)
			}),
		),
	)
})
