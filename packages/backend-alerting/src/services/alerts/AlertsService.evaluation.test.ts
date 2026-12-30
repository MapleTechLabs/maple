// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
// BOUNDARY: Test doubles preserve opaque values so the consuming boundary can be exercised.
import {
	AlertForbiddenError,
	WarehouseQuotaExceededError,
	WebhookAlertDestinationConfig,
} from "@maple/domain/http"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Duration, Effect, Layer, Logger, Number as Num, Schema, String as Str } from "effect"
import { TestClock } from "effect/testing"
import {
	AlertRulePreviewRequest,
	AlertRuleUpsertRequest,
	WarehouseQueryError,
	WarehouseUpstreamError,
} from "@maple/domain/http"
import { MAX_RAW_SQL_RESULT_ROWS } from "@maple/domain/raw-sql"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"

import {
	tracesRow,
	makeWarehouseStub,
	DEFAULT_CLOCK_EPOCH_MS,
	makeLayer,
	asOrgId,
	asUserId,
	adminGrants,
	createWebhookDestination,
	createErrorRateRule,
	okFetch,
	alertServices,
} from "./alerts-service-test-support"
import { aroundWarehouseQueries, decodeIngestedRow, stubWarehouseRows } from "./alerts-warehouse-test-support"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"

const freshDb = useFreshTestDb()

describe("AlertsService evaluation error persistence", () => {
	const failingWarehouseStub = (state: {
		failing: boolean
		rows: ReadonlyArray<Record<string, unknown>>
		ingested: Array<Record<string, unknown>>
		failure?: WarehouseQueryError | WarehouseUpstreamError
	}): WarehouseQueryServiceApi => {
		const sqlQueryStub = () =>
			state.failing
				? Effect.fail(
						state.failure ??
							new WarehouseQueryError({
								message: "Unknown column FooBar in traces",
								pipeName: "tracesAlertEval",
							}),
					)
				: Effect.succeed(state.rows)
		return makeWarehouseServiceStub({
			rawSqlQuery: sqlQueryStub,
			...stubWarehouseRows(sqlQueryStub),
			ingest: (_tenant, _datasource, rows) =>
				Effect.sync(() => {
					state.ingested.push(...Arr.map(rows, (row) => decodeIngestedRow(row)))
				}),
		})
	}

	it.effect("shows the author why their raw SQL rule cannot evaluate", () => {
		const testDb = freshDb()
		const state = { rawQueryRows: [{ count: 3 }] }

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_alert_raw_invalid")
			const userId = asUserId("user_alert_raw_invalid")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				new AlertRuleUpsertRequest({
					name: "Raw rule without value",
					severity: "warning",
					enabled: true,
					signalType: "raw_query",
					rawQuerySql:
						"SELECT count() AS count FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
					comparator: "gt",
					threshold: 1,
					windowMinutes: 5,
					destinationIds: [destination.id],
				}),
			)

			yield* alerts.runSchedulerTick()

			const rules = yield* alerts.listRules(orgId)
			assert.strictEqual(
				rules.rules[0]?.lastEvaluationError,
				"Invalid raw SQL alert query: Raw SQL alert queries must return a column named value.",
			)
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	it.effect("skips rules on a warehouse outage without counting failures, warning once per org", () => {
		const testDb = freshDb()
		const state = {
			failing: true,
			rows: [],
			ingested: [] as Array<Record<string, unknown>>,
			failure: new WarehouseUpstreamError({
				message: "HTTP 503",
				pipeName: "tracesAlertEval",
				upstreamStatus: 503,
			}),
		}
		const logs: Array<{ readonly message: string; readonly level: string }> = []
		const captureLogs = Logger.layer([
			Logger.make(({ message, logLevel }) => {
				logs.push({ message: String(message), level: logLevel })
			}),
		])

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_alert_outage")
			const userId = asUserId("user_alert_outage")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			yield* createErrorRateRule(alerts, orgId, userId, destination.id, "Outage rule A")
			yield* createErrorRateRule(alerts, orgId, userId, destination.id, "Outage rule B")

			const tick = yield* alerts.runSchedulerTick()

			assert.strictEqual(tick.evaluationFailureCount, 0)
			assert.strictEqual(tick.warehouseUnavailableSkipCount, 2)
			assert.lengthOf(
				Arr.filter(logs, (log) => Str.includes("Alert rule evaluation failed")(log.message)),
				0,
			)
			const outageWarnings = Arr.filter(logs, (log) =>
				Str.includes("Alert rule evaluations skipped: warehouse unavailable")(log.message),
			)
			assert.lengthOf(outageWarnings, 1)
			assert.strictEqual(outageWarnings[0]?.level, "Warn")
			// The check history still shows the gap, labelled as an outage.
			const checks = Arr.filter(state.ingested, (row) => row.Status === "error")
			assert.lengthOf(checks, 2)
			assert.isTrue(Arr.every(checks, (row) => row.ErrorCategory === "warehouse_unavailable"))
			const rules = yield* alerts.listRules(orgId)
			// Not the rule's fault, so the rule is not flagged as failing.
			assert.isTrue(Arr.every(rules.rules, (rule) => rule.lastEvaluationError === null))
		}).pipe(
			Effect.provide(
				Layer.merge(makeLayer(testDb, failingWarehouseStub(state), { fetch: okFetch }), captureLogs),
			),
		)
	})

	it.effect("skips the rest of an org's rules once its warehouse is down this tick", () => {
		const testDb = freshDb()
		const state = {
			failing: true,
			rows: [],
			ingested: [] as Array<Record<string, unknown>>,
			failure: new WarehouseUpstreamError({
				message: "HTTP 503",
				pipeName: "tracesAlertEval",
				upstreamStatus: 503,
			}),
		}
		const base = failingWarehouseStub(state)
		let warehouseQueries = 0
		const counted = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
			Effect.suspend(() => {
				warehouseQueries += 1
				return effect
			})
		const stub = aroundWarehouseQueries(base, (_call, effect) => counted(effect))
		const ruleCount = 8

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_alert_outage_breaker")
			const userId = asUserId("user_alert_outage_breaker")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			for (const n of Array.from({ length: ruleCount }, (_, i) => i)) {
				yield* createErrorRateRule(alerts, orgId, userId, destination.id, `Outage rule ${n}`)
			}

			const tick = yield* alerts.runSchedulerTick()

			// Every rule is accounted for as an outage skip, none as the rule's fault.
			assert.strictEqual(tick.warehouseUnavailableSkipCount, ruleCount)
			assert.strictEqual(tick.evaluationFailureCount, 0)
			// Only the rules already in flight when the first failure landed queried
			// the warehouse; the rest were skipped without waiting on it.
			assert.isBelow(warehouseQueries, ruleCount)
		}).pipe(Effect.provide(makeLayer(testDb, stub, { fetch: okFetch })))
	})
})

describe("AlertsService.previewRule", () => {
	const decodePreviewRequest = Schema.decodeUnknownSync(AlertRulePreviewRequest)

	const bucketRow = (bucket: string, errorRate: number) =>
		tracesRow({
			bucket,
			count: 200,
			avgDuration: 40,
			p50Duration: 20,
			p95Duration: 120,
			p99Duration: 240,
			errorRate,
			satisfiedCount: 180,
			toleratingCount: 10,
			apdexScore: 0.925,
		})

	it.effect("refuses a caller who cannot read telemetry, whatever else they may do with alerts", () => {
		const testDb = freshDb()
		const state = { tracesAggregateRows: [bucketRow("2026-01-01 00:00:00", 10)] }

		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const request = decodePreviewRequest({
				rule: {
					name: "Preview rule",
					severity: "critical",
					enabled: true,
					serviceNames: ["checkout"],
					signalType: "error_rate",
					comparator: "gt",
					threshold: 5,
					windowMinutes: 5,
					minimumSampleCount: 10,
					consecutiveBreachesRequired: 2,
					consecutiveHealthyRequired: 2,
					renotifyIntervalMinutes: 30,
					destinationIds: [],
				},
				startTime: "2026-01-01T00:00:00.000Z",
				endTime: "2026-01-01T00:30:00.000Z",
			})

			const error = yield* Effect.flip(
				alerts.previewRule(asOrgId("org_preview_no_read"), ["uptime_monitors:manage"], request),
			)
			assert.instanceOf(error, AlertForbiddenError)
			assert.include(error.message, "Read telemetry")
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
	})

	describe("query timing", () => {
		const rawPreview = (windowMinutes: number) =>
			decodePreviewRequest({
				rule: {
					name: "Raw timing",
					severity: "warning",
					signalType: "raw_query",
					rawQuerySql:
						"SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
					comparator: "gt",
					threshold: 10,
					windowMinutes,
					destinationIds: [],
				},
				startTime: "2026-01-01T00:00:00.000Z",
				endTime: "2026-01-01T00:30:00.000Z",
			})

		// The timing probe reads the latest window (TestClock starts at the epoch), the chart the
		// requested 2026 range; `chart` answers the chart's query, `probe` runs before the probe's.
		const probeWarehouse = (
			probe: Effect.Effect<void, WarehouseQuotaExceededError>,
			chart: Effect.Effect<void, WarehouseQuotaExceededError> = Effect.void,
		) => {
			const stub = makeWarehouseStub({ rawQueryRows: [{ value: 1, samples: 1 }] })
			return {
				...stub,
				rawSqlQuery: (...args: Parameters<WarehouseQueryServiceApi["rawSqlQuery"]>) =>
					Effect.andThen(
						Str.includes("1970-01-01")(args[1]) ? probe : chart,
						stub.rawSqlQuery(...args),
					),
			} satisfies WarehouseQueryServiceApi
		}

		it.effect("reports a query that ran past every limit as too slow for all of them", () => {
			const testDb = freshDb()
			return Effect.gen(function* () {
				const alerts = yield* alertServices
				const preview = yield* alerts.previewRule(
					asOrgId("org_timing_slow"),
					adminGrants,
					rawPreview(5),
				)
				assert.strictEqual(preview.queryTiming?.elapsedMs, null)
				assert.strictEqual(preview.queryTiming?.failure, "query_too_slow")
				assert.deepStrictEqual(preview.queryTiming?.fitsIntervalMinutes, [])
			}).pipe(
				Effect.provide(
					makeLayer(
						testDb,
						probeWarehouse(
							Effect.fail(
								new WarehouseQuotaExceededError({
									message: "Timeout exceeded",
									pipeName: "rawSqlQuery",
									setting: "max_execution_time",
								}),
							),
						),
						{ fetch: okFetch },
					),
				),
			)
		})
	})

	it.effect("charts a dense raw-SQL rule over a range longer than its rows allow", () => {
		const stub = makeWarehouseStub({})
		// A row for each minute the statement asks for, as an ungrouped query over a busy table answers.
		const dense = {
			...stub,
			rawSqlQuery: (...args: Parameters<WarehouseQueryServiceApi["rawSqlQuery"]>) => {
				const [start = 0, end = 0] = Arr.map(
					[...Str.matchAll(/'(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)'/g)(args[1])],
					([, time = ""]) => parseWarehouseDateTime(time),
				)
				const minutes = Num.increment(Math.floor(Num.divideUnsafe(Num.subtract(end, start), 60_000)))
				return Effect.succeed(
					Arr.makeBy(
						Num.ReducerMin.combine(minutes, Num.increment(MAX_RAW_SQL_RESULT_ROWS)),
						(minute) => ({
							bucket: formatWarehouseDateTime(Num.sum(start, Num.multiply(minute, 60_000))),
							value: 1,
							samples: 1,
						}),
					),
				)
			},
		} satisfies WarehouseQueryServiceApi
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const preview = yield* alerts.previewRule(
				asOrgId("org_preview_raw_dense"),
				adminGrants,
				decodePreviewRequest({
					rule: {
						name: "Raw every minute",
						severity: "warning",
						signalType: "raw_query",
						rawQuerySql:
							"SELECT $__timeGroup(Timestamp) AS bucket, count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) GROUP BY bucket",
						comparator: "gt",
						threshold: 10,
						windowMinutes: 1,
						destinationIds: [],
					},
					startTime: "2026-01-01T00:00:00.000Z",
					endTime: "2026-01-08T00:00:00.000Z",
				}),
			)
			assert.strictEqual(preview.truncatedToStart, "2026-01-07T07:21:00.000Z")
			assert.isTrue(Arr.every(preview.series[0]?.points ?? [], (point) => point.status === "healthy"))
		}).pipe(Effect.provide(makeLayer(freshDb(), dense, { fetch: okFetch })))
	})

	it.effect("previews a grouped raw-SQL rule that alerts on no data the way the scheduler fires", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const state = {
					rawQueryRows: [
						{ bucket: "2026-01-01 00:00:00", group: "a", value: 1, samples: 5 },
						{ bucket: "2026-01-01 00:05:00", group: "a", value: 1, samples: 5 },
					],
				}

				yield* Effect.gen(function* () {
					const alerts = yield* alertServices
					const request = decodePreviewRequest({
						rule: {
							name: "Raw grouped no data",
							severity: "warning",
							signalType: "raw_query",
							rawQuerySql:
								"SELECT $__timeGroup(Timestamp) AS bucket, ServiceName AS group, count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) GROUP BY bucket, group",
							comparator: "gt",
							threshold: 10,
							windowMinutes: 5,
							consecutiveBreachesRequired: 1,
							alertOnNoData: true,
							destinationIds: [],
						},
						startTime: "2026-01-01T00:00:00.000Z",
						endTime: "2026-01-01T00:30:00.000Z",
					})

					const preview = yield* alerts.previewRule(
						asOrgId("org_preview_raw_grouped"),
						adminGrants,
						request,
					)
					const byGroup = new Map(
						Arr.map(preview.series, (series) => [series.groupKey, series.points]),
					)
					// A group missing from a tick is not evaluated by the scheduler, so it never breaches.
					const a = byGroup.get("a") ?? []
					assert.isTrue(
						Arr.every(a.slice(2), (p) => p.status === "skipped" && p.skipReason === "no_data"),
					)
					// Ticks where nothing reported at all breach under the empty-result key.
					const empty = byGroup.get("all") ?? []
					assert.deepStrictEqual(
						Arr.map(empty, (p) => p.status),
						["healthy", "healthy", "breached", "breached", "breached", "breached"],
					)
					assert.isTrue(Arr.every(preview.wouldFire, (span) => span.groupKey === "all"))
				}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
			}
			{
				// previews the end of a silent group's incident after 24 hours without data
				const testDb = freshDb()
				const at = (day: string, hour: string, groupName: string) =>
					tracesRow({
						bucket: `2026-01-${day} ${hour}:00:00`,
						groupName,
						count: 200,
						errorRate: 0.5,
						estimatedSpanCount: 200,
					})
				const hours = Arr.map(Arr.range(0, 23), (hour) => Str.padStart(2, "0")(String(hour)))
				// Checkout reports every hour of both days. Payments reports once, at midnight, and
				// again in the last hour of the second day.
				const state = {
					tracesAggregateRows: [
						...Arr.flatMap(["01", "02"], (day) =>
							Arr.map(hours, (hour) => at(day, hour, "checkout")),
						),
						at("01", "00", "payments"),
						at("02", "23", "payments"),
					],
				}

				yield* Effect.gen(function* () {
					const alerts = yield* alertServices
					const request = decodePreviewRequest({
						rule: {
							name: "Grouped absent preview, two days",
							severity: "warning",
							signalType: "error_rate",
							groupBy: ["service.name"],
							comparator: "gt",
							threshold: 5,
							windowMinutes: 60,
							consecutiveBreachesRequired: 2,
							alertOnNoData: true,
							destinationIds: [],
						},
						startTime: "2026-01-01T00:00:00.000Z",
						endTime: "2026-01-03T00:00:00.000Z",
					})

					const preview = yield* alerts.previewRule(
						asOrgId("org_preview_grouped_expired"),
						adminGrants,
						request,
					)
					const ofPayments = Arr.filter(preview.series, (series) => series.groupKey === "payments")
					const points = Arr.flatMap(ofPayments, (series) => series.points)
					const payments = Arr.map(points, (point) => point.status)
					// Seen at 00:00, then 24 hours of windows without it are breaches. From 01:00 the next
					// day the rule no longer expects it, until it reports again in the last window.
					assert.deepStrictEqual(payments, [
						"healthy",
						...Arr.replicate("breached" as const, 24),
						...Arr.replicate("skipped" as const, 22),
						"healthy",
					])
					assert.deepStrictEqual(
						Arr.map(preview.wouldFire, (span) => [span.groupKey, span.start, span.end]),
						[["payments", "2026-01-01T01:00:00.000Z", "2026-01-02T01:00:00.000Z"]],
					)
				}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(state), { fetch: okFetch })))
			}
		}),
	)

	it.effect("dedupes rule destinations and environments, preserving order", () => {
		const testDb = freshDb()
		// Guards the `Arr.dedupe` calls in normalizeRule. A destination listed twice
		// still notifies once, and the surviving order is first-occurrence — the
		// same contract `[...new Set()]` gave before.
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const orgId = asOrgId("org_dedupe")
			const userId = asUserId("user_dedupe")
			const first = yield* createWebhookDestination(alerts, orgId, userId)
			const second = yield* alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				new WebhookAlertDestinationConfig({
					type: "webhook",
					name: "Secondary webhook",
					enabled: true,
					url: "https://example.com/maple-alerts-2",
					signingSecret: "webhook-secret-2",
				}),
			)

			const rule = yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				new AlertRuleUpsertRequest({
					name: "Deduped rule",
					severity: "warning",
					enabled: true,
					serviceNames: ["checkout"],
					environments: ["  prod  ", "staging", "prod", "   ", "staging"],
					signalType: "error_rate",
					comparator: "gt",
					threshold: 5,
					windowMinutes: 5,
					destinationIds: [second.id, first.id, second.id],
				}),
			)

			assert.deepStrictEqual(rule.destinationIds, [second.id, first.id])
			// Trimmed, blank-dropped, deduped, first-occurrence order.
			assert.deepStrictEqual(rule.environments, ["prod", "staging"])
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub({}), { fetch: okFetch })))
	})

	it.effect("does not auto-resolve an incident whose group is still evaluating", () => {
		const testDb = freshDb()
		// A grouped rule where both groups stay breached across two ticks. The tick
		// reads open incidents from a tick-head prefetch now, so this is the
		// regression guard for that snapshot going stale: neither group is orphaned,
		// so `resolveOrphanedGroupIncidents` must leave both incidents open rather
		// than firing an all-clear for the one it saw before this tick's writes.
		// Rows in the shape the `error_rate` timeseries actually returns. They used
		// to be `{ groupKey, value, sampleCount }` — a shape from an older
		// evaluation path that nothing decoded, so nothing noticed.
		const breachedGroups = {
			tracesAggregateRows: [
				tracesRow({ groupName: "checkout", count: 500, errorRate: 42 }),
				tracesRow({ groupName: "payments", count: 500, errorRate: 37 }),
			],
		}

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_orphan_guard")
			const userId = asUserId("user_orphan_guard")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)

			yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				new AlertRuleUpsertRequest({
					name: "Grouped error rate",
					severity: "critical",
					enabled: true,
					serviceNames: ["checkout", "payments"],
					signalType: "error_rate",
					comparator: "gt",
					threshold: 5,
					windowMinutes: 5,
					minimumSampleCount: 10,
					consecutiveBreachesRequired: 1,
					consecutiveHealthyRequired: 2,
					renotifyIntervalMinutes: 30,
					destinationIds: [destination.id],
				}),
			)

			yield* alerts.runSchedulerTick()
			const afterFirst = yield* alerts.listIncidents(orgId)
			const openAfterFirst = Arr.filter(afterFirst.incidents, (i) => i.status === "open")

			yield* TestClock.adjust(Duration.minutes(1))
			yield* alerts.runSchedulerTick()
			const afterSecond = yield* alerts.listIncidents(orgId)
			const openAfterSecond = Arr.filter(afterSecond.incidents, (i) => i.status === "open")
			const resolvedAfterSecond = Arr.filter(afterSecond.incidents, (i) => i.status === "resolved")

			// Still breaching on the second tick, so nothing may have been resolved.
			assert.strictEqual(
				openAfterSecond.length,
				openAfterFirst.length,
				"a still-breaching group lost its open incident",
			)
			assert.lengthOf(resolvedAfterSecond, 0)
		}).pipe(Effect.provide(makeLayer(testDb, makeWarehouseStub(breachedGroups), { fetch: okFetch })))
	})
})
