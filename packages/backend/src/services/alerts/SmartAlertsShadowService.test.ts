import { afterEach, assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { OrgId } from "@maple/domain/http"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import {
	SMART_ALERTS_SHADOW_RETENTION_MS,
	SmartAlertsShadowService,
	type SmartAlertsShadowReport,
} from "./SmartAlertsShadowService"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const ORG = Schema.decodeSync(OrgId)("org_shadow")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_other")

// 2026-12-17T00:00:00Z, on a minute boundary.
const NOW_MS = 1797465600000
const NOW = NOW_MS / 1000

const provide = <A, E>(effect: Effect.Effect<A, E, SmartAlertsShadowService>) =>
	effect.pipe(
		Effect.provide(SmartAlertsShadowService.layer.pipe(Layer.provide(createTestDb(trackedDbs).layer))),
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
				assert.strictEqual(
					(yield* service.listDecisions(OTHER_ORG, { limit: 10, offset: 0 })).length,
					3,
				)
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
})
