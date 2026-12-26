import { assert, describe, it } from "@effect/vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDestinations,
	AlertIncidents,
	AlertRules,
	AnomalyIncidents,
	SmartAlertsSettings,
	SmartAlertsShadowState,
} from "@maple/db/tables"
import {
	AlertDestinationId,
	AlertIncidentId,
	AlertRuleId,
	AnomalyIncidentId,
	OrgId,
	UserId,
	type AlertThresholds,
	type AnomalyIncidentSeverity,
	type AnomalySignalType,
} from "@maple/domain/http"
import { Array as Arr, Clock, Effect, Layer, Order, Schema } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { useFreshTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { AnomalyAlertSource } from "./AnomalyAlertSource"
import {
	DEFAULT_ANOMALY_RULE_FALLBACK_NAME,
	DEFAULT_ANOMALY_RULE_NAME,
	defaultAnomalyRuleFields,
} from "./anomaly-rule"

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asRuleId = Schema.decodeUnknownSync(AlertRuleId)
const asAnomalyId = Schema.decodeUnknownSync(AnomalyIncidentId)
const asAlertIncidentId = Schema.decodeUnknownSync(AlertIncidentId)
const asUserId = Schema.decodeUnknownSync(UserId)

const ORG = asOrgId("org_anomaly_source")
const QUIET_ORG = asOrgId("org_anomaly_source_quiet")
const USER = asUserId("user_anomaly_source")
const DEFAULT_RULE = asRuleId("00000000-0000-4000-8000-000000000301")
const CHECKOUT_RULE = asRuleId("00000000-0000-4000-8000-000000000302")
const NOW = Date.parse("2026-11-06T12:00:00.000Z")

const freshDb = useFreshTestDb()

const makeLayer = (testDb: TestDb) => AnomalyAlertSource.layer.pipe(Layer.provide(testDb.layer))

const insertRule = (
	orgId: OrgId,
	id: AlertRuleId,
	name: string,
	scope: { readonly serviceNames?: ReadonlyArray<string>; readonly thresholds?: AlertThresholds } = {},
) =>
	Effect.gen(function* () {
		const database = yield* Database
		const fields = defaultAnomalyRuleFields(orgId, name)
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AlertRules).values({
					...fields,
					id,
					serviceNamesJson: scope.serviceNames === undefined ? null : [...scope.serviceNames],
					thresholdsJson: scope.thresholds ?? fields.thresholdsJson,
					lastScheduledAt: null,
					createdAt: NOW,
					updatedAt: NOW,
					createdBy: USER,
					updatedBy: USER,
				}),
			),
		)
	})

const insertAnomaly = (fields: {
	readonly id: string
	readonly orgId?: OrgId
	readonly signalType: AnomalySignalType
	readonly serviceName: string
	readonly severity: AnomalyIncidentSeverity
	readonly status?: "open" | "resolved"
	readonly lastObservedValue: number
	readonly baselineMedian: number
}) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AnomalyIncidents).values({
					id: asAnomalyId(fields.id),
					orgId: fields.orgId ?? ORG,
					detectorKey: `${fields.signalType}:production:${fields.serviceName}`,
					signalType: fields.signalType,
					serviceName: fields.serviceName,
					deploymentEnv: "production",
					fingerprintHash: null,
					errorIssueId: null,
					status: fields.status ?? "open",
					severity: fields.severity,
					openedValue: fields.lastObservedValue,
					baselineMedian: fields.baselineMedian,
					baselineSigma: 0.001,
					thresholdValue: fields.baselineMedian * 2,
					lastObservedValue: fields.lastObservedValue,
					firstTriggeredAt: NOW,
					lastTriggeredAt: NOW,
					resolvedAt: null,
					resolveReason: null,
					dedupeKey: `dedupe-${fields.id}`,
					createdAt: NOW,
					updatedAt: NOW,
				}),
			),
		)
	})

const insertOpenAlertIncident = (ruleId: AlertRuleId, groupKey: string) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AlertIncidents).values({
					id: asAlertIncidentId("00000000-0000-4000-8000-000000000399"),
					orgId: ORG,
					ruleId,
					incidentKey: `incident-${groupKey}`,
					ruleName: "Anomaly detection",
					groupKey,
					signalType: "anomaly",
					severity: "warning",
					status: "open",
					comparator: "gte",
					threshold: 1,
					firstTriggeredAt: NOW,
					lastTriggeredAt: NOW,
					dedupeKey: `dedupe-${groupKey}`,
					createdAt: NOW,
					updatedAt: NOW,
				}),
			),
		)
	})

describe("AnomalyAlertSource.observe", () => {
	it.effect(
		"reports 0, with the anomaly's own scope, for an open alert incident whose anomaly ended",
		() => {
			const testDb = freshDb()
			return Effect.gen(function* () {
				yield* insertRule(ORG, DEFAULT_RULE, DEFAULT_ANOMALY_RULE_NAME)
				yield* insertAnomaly({
					id: "00000000-0000-4000-8000-000000000313",
					signalType: "throughput",
					serviceName: "cart",
					severity: "warning",
					status: "resolved",
					lastObservedValue: 3,
					baselineMedian: 1200,
				})
				yield* insertOpenAlertIncident(DEFAULT_RULE, "00000000-0000-4000-8000-000000000313")
				const source = yield* AnomalyAlertSource

				assert.deepStrictEqual(yield* source.observe(ORG, DEFAULT_RULE), [
					{
						groupKey: "00000000-0000-4000-8000-000000000313",
						value: 0,
						detail: "The anomaly ended",
						anomalyIncidentId: asAnomalyId("00000000-0000-4000-8000-000000000313"),
						errorIssueId: null,
						serviceName: "cart",
						deploymentEnv: "production",
						signalType: "throughput",
						groupLabel: "cart (production)",
					},
				])
			}).pipe(Effect.provide(Layer.merge(makeLayer(testDb), testDb.layer)))
		},
	)
})

const goLiveWithSmartAlerts = Effect.gen(function* () {
	const database = yield* Database
	const now = yield* Clock.currentTimeMillis
	const destinationId = AlertDestinationId.make("00000000-0000-4000-8000-000000000321")
	yield* database.execute((db) =>
		Effect.gen(function* () {
			yield* db.run(
				PG.insertInto(SmartAlertsShadowState).values({
					orgId: ORG,
					processedThrough: now,
					warmupMinutes: 120,
					version: "v1",
					reportedAt: now,
				}),
			)
			yield* db.run(
				PG.insertInto(AlertDestinations).values({
					id: destinationId,
					orgId: ORG,
					name: "Pager",
					type: "webhook",
					enabled: true,
					configJson: { summary: "Webhook", channelLabel: null },
					secretCiphertext: "",
					secretIv: "",
					secretTag: "",
					createdAt: now,
					updatedAt: now,
					createdBy: USER,
					updatedBy: USER,
				}),
			)
			yield* db.run(
				PG.insertInto(SmartAlertsSettings).values({
					orgId: ORG,
					pageDestinationIdsJson: [destinationId],
					warningDestinationIdsJson: [],
					updatedAt: now,
					updatedBy: USER,
				}),
			)
		}),
	)
})

describe("AnomalyAlertSource.observe with Maple AI Alerts live", () => {
	it.effect("custom rules keep paging; the default rule only keeps what it already pages", () => {
		const testDb = freshDb()
		const PAGED = "00000000-0000-4000-8000-000000000331"
		const UNPAGED = "00000000-0000-4000-8000-000000000332"
		const CHECKOUT = "00000000-0000-4000-8000-000000000333"
		return Effect.gen(function* () {
			yield* insertRule(ORG, DEFAULT_RULE, DEFAULT_ANOMALY_RULE_NAME)
			yield* insertRule(ORG, CHECKOUT_RULE, "Checkout anomalies", { serviceNames: ["checkout"] })
			yield* Effect.forEach(
				[
					{ id: PAGED, serviceName: "cart" },
					{ id: UNPAGED, serviceName: "search" },
					{ id: CHECKOUT, serviceName: "checkout" },
				],
				(anomaly) =>
					insertAnomaly({
						...anomaly,
						signalType: "error_rate",
						severity: "warning",
						lastObservedValue: 0.2,
						baselineMedian: 0.01,
					}),
			)
			yield* insertOpenAlertIncident(DEFAULT_RULE, PAGED)
			const source = yield* AnomalyAlertSource
			const firing = (ruleId: AlertRuleId) =>
				Effect.map(source.observe(ORG, ruleId), (observations) =>
					Arr.sort(
						Arr.map(
							Arr.filter(observations, (observation) => observation.value > 0),
							(observation) => observation.groupKey,
						),
						Order.String,
					),
				)

			assert.deepStrictEqual(yield* firing(DEFAULT_RULE), [PAGED, UNPAGED])
			yield* goLiveWithSmartAlerts
			assert.deepStrictEqual(yield* firing(DEFAULT_RULE), [PAGED])
			assert.deepStrictEqual(yield* firing(CHECKOUT_RULE), [CHECKOUT])
		}).pipe(Effect.provide(Layer.merge(makeLayer(testDb), testDb.layer)))
	})
})

describe("AnomalyAlertSource.backfillDefaultRules", () => {
	const anomalyRuleNames = (orgId: OrgId) =>
		Effect.gen(function* () {
			const database = yield* Database
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(AlertRules)
						.select("name", "signalType", "enabled")
						.where(($) => [$.orgId.eq(orgId), $.signalType.eq("anomaly")]),
				),
			)
			return Arr.map(rows, (row) => row.name)
		})

	it.effect("gives orgs with an open anomaly one default rule, once", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					yield* insertAnomaly({
						id: "00000000-0000-4000-8000-000000000312",
						signalType: "latency_p95",
						serviceName: "api",
						severity: "warning",
						lastObservedValue: 840,
						baselineMedian: 210,
					})
					// Only resolved anomalies: nothing to page on, so no rule yet.
					yield* insertAnomaly({
						id: "00000000-0000-4000-8000-000000000314",
						orgId: QUIET_ORG,
						signalType: "throughput",
						serviceName: "api",
						severity: "warning",
						status: "resolved",
						lastObservedValue: 3,
						baselineMedian: 1200,
					})
					const source = yield* AnomalyAlertSource

					assert.strictEqual(yield* source.backfillDefaultRules, 1)
					assert.strictEqual(yield* source.backfillDefaultRules, 0)
					assert.deepStrictEqual(yield* anomalyRuleNames(ORG), [DEFAULT_ANOMALY_RULE_NAME])
					assert.deepStrictEqual(yield* anomalyRuleNames(QUIET_ORG), [])

					// The new rule owns the open anomaly.
					const [ruleRow] = yield* (yield* Database).execute((db) =>
						db.run(
							PG.from(AlertRules)
								.select("id")
								.where(($) => [$.orgId.eq(ORG)]),
						),
					)
					assert.isDefined(ruleRow)
					const observations = yield* source.observe(ORG, ruleRow?.id ?? DEFAULT_RULE)
					assert.deepStrictEqual(
						Arr.map(observations, (observation) => observation.groupKey),
						["00000000-0000-4000-8000-000000000312"],
					)
				}).pipe(Effect.provide(Layer.merge(makeLayer(testDb), testDb.layer)))
			}
			{
				// skips orgs that have a default rule and works around a taken name
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					yield* insertAnomaly({
						id: "00000000-0000-4000-8000-000000000312",
						signalType: "latency_p95",
						serviceName: "api",
						severity: "warning",
						lastObservedValue: 840,
						baselineMedian: 210,
					})
					// A scoped anomaly rule holds the default name but is not the default.
					yield* insertRule(ORG, CHECKOUT_RULE, DEFAULT_ANOMALY_RULE_NAME, {
						serviceNames: ["checkout"],
					})
					yield* insertAnomaly({
						id: "00000000-0000-4000-8000-000000000314",
						orgId: QUIET_ORG,
						signalType: "throughput",
						serviceName: "api",
						severity: "warning",
						lastObservedValue: 3,
						baselineMedian: 1200,
					})
					yield* insertRule(QUIET_ORG, DEFAULT_RULE, "Already here")
					const source = yield* AnomalyAlertSource

					assert.strictEqual(yield* source.backfillDefaultRules, 1)
					assert.deepStrictEqual(Arr.sort(yield* anomalyRuleNames(ORG), Order.String), [
						DEFAULT_ANOMALY_RULE_NAME,
						DEFAULT_ANOMALY_RULE_FALLBACK_NAME,
					])
					assert.deepStrictEqual(yield* anomalyRuleNames(QUIET_ORG), ["Already here"])
					assert.strictEqual(yield* source.backfillDefaultRules, 0)
				}).pipe(Effect.provide(Layer.merge(makeLayer(testDb), testDb.layer)))
			}
		}),
	)
})
