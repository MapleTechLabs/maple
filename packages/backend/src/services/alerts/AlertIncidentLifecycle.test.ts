import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	AlertFlowGraph,
	AlertFlowRunId,
	AlertFlowUpsertRequest,
	AlertIncidentId,
	AlertPersistenceError,
	AlertRuleUpsertRequest,
	type AlertDestinationId,
	type AlertRuleId,
} from "@maple/domain/http"
import { StatusPageComponentId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEvents,
	AlertDestinations,
	AlertFlowDeferreds,
	AlertFlowRuns,
	AlertIncidents,
	AlertRuleStates,
	StatusPageComponents,
	StatusPageIncidents,
} from "@maple/db/tables"
import { ENABLED_ORGANIZATION_FEATURE_FLAGS } from "@maple/domain/organization-feature-flags"
import { Array as Arr, ConfigProvider, DateTime, Effect, Layer, Option, Schema, String as Str } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { TestClock } from "effect/testing"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { EnvTestLive } from "@maple/backend/testing/env-test-support"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { OrgProductService } from "@maple/backend/services/org/OrgProductService"
import { MobilePushService, type IncidentPushEvent } from "@maple/backend/services/push/MobilePushService"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { newPageId, seedPage } from "@maple/backend/services/status-pages/status-page-test-support"
import { AlertFlowBacktestService } from "./AlertFlowBacktestService"
import { AlertFlowRunner } from "./AlertFlowRunner"
import { AlertFlowsService } from "./AlertFlowsService"
import { AlertIncidentLifecycle } from "./AlertIncidentLifecycle"
import { AlertIncidentResolver } from "./AlertIncidentResolver"
import { AlertReadModelsService } from "./AlertReadModelsService"
import { AlertRulesService } from "./AlertRulesService"
import { AlertRuntime } from "./AlertRuntime"
import { clearedAcknowledgement } from "./alert-service-shared"
import { INTERRUPT_SIGNAL_NAME } from "./pg-workflow-engine"
import {
	adminGrants,
	asOrgId,
	asUserId,
	DEFAULT_CLOCK_EPOCH_MS,
	defaultTestRuntime,
	makeWarehouseStub,
	makeWarehouseStubByContext,
} from "./alerts-service-test-support"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const orgId = asOrgId("org_lifecycle_narrow")
const userId = asUserId("user_lifecycle_narrow")
const decodeGraph = Schema.decodeUnknownSync(AlertFlowGraph)
const decodeRunId = Schema.decodeUnknownSync(AlertFlowRunId)
const decodeIncidentId = Schema.decodeUnknownSync(AlertIncidentId)
const decodeDestinationId = (id: string) => id as AlertDestinationId

const makeNarrowConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			TINYBIRD_HOST: "https://maple-managed.tinybird.co",
			TINYBIRD_TOKEN: "managed-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "lookup-key",
			MAPLE_INGEST_PUBLIC_URL: "http://127.0.0.1:3474",
			MAPLE_APP_BASE_URL: "http://127.0.0.1:3471",
		}),
	)

/**
 * Narrow base layer WITHOUT AlertsService, AlertEvaluation, AlertDelivery, AlertDestinationDelivery,
 * HttpClient, EmailService, ChatAlertPoster, LinearIssueTracker, AlertMemberNotifier, or QueryEngineService.
 */
const makeNarrowLayer = (
	testDb: TestDb,
	options: {
		readonly alertFlowsEnabled?: boolean
		readonly baseUrl?: string
		readonly pushes?: Array<IncidentPushEvent>
		readonly warehouseRowsByContext?: Readonly<Record<string, ReadonlyArray<Record<string, unknown>>>>
		readonly lifecycleOverride?: (
			real: (typeof AlertIncidentLifecycle)["Service"],
		) => (typeof AlertIncidentLifecycle)["Service"]
	} = {},
) => {
	const envLive = EnvTestLive.pipe(Layer.provide(makeNarrowConfig()))
	const databaseLive = testDb.layer
	const runtimeLive = Layer.succeed(AlertRuntime, defaultTestRuntime)
	const warehouseStub =
		options.warehouseRowsByContext === undefined
			? makeWarehouseStub({ tracesAggregateRows: [] })
			: makeWarehouseStubByContext(options.warehouseRowsByContext)
	const warehouseLive = Layer.succeed(WarehouseQueryService, warehouseStub)
	const readModelsLive = Layer.effect(AlertReadModelsService, AlertReadModelsService.make).pipe(
		Layer.provide(Layer.mergeAll(databaseLive, warehouseLive)),
	)
	const rulesLive = AlertRulesService.layer.pipe(Layer.provide(Layer.mergeAll(databaseLive, runtimeLive)))
	const noPushes = { sent: 0, failed: 0, unregistered: 0, skipped: 0 }
	const mobilePushLive = Layer.succeed(MobilePushService, {
		notifyIncident: (event) => Effect.sync(() => options.pushes?.push(event)).pipe(Effect.as(noPushes)),
		notifyIncidentDigest: () => Effect.succeed(noPushes),
		testPage: () => Effect.succeed({ ...noPushes, configured: true }),
		pageMember: () => Effect.succeed({ ...noPushes, configured: true }),
		refreshWidgets: () => Effect.succeed(noPushes),
	})
	const orgProductLive =
		options.baseUrl === undefined
			? OrgProductService.layer.pipe(Layer.provide(envLive))
			: OrgProductService.fixed({ baseUrl: options.baseUrl, name: "Acme Product" })
	const featureFlagsLive = Layer.succeed(OrganizationFeatureFlagsService, {
		flags: () =>
			Effect.succeed({
				...ENABLED_ORGANIZATION_FEATURE_FLAGS,
				alertFlows: options.alertFlowsEnabled ?? true,
			}),
		known: () =>
			Effect.succeedSome({
				...ENABLED_ORGANIZATION_FEATURE_FLAGS,
				alertFlows: options.alertFlowsEnabled ?? true,
			}),
	})
	const baseLifecycleLive = Layer.effect(AlertIncidentLifecycle, AlertIncidentLifecycle.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				databaseLive,
				envLive,
				runtimeLive,
				warehouseLive,
				readModelsLive,
				mobilePushLive,
				orgProductLive,
			),
		),
	)
	const lifecycleLive =
		options.lifecycleOverride === undefined
			? baseLifecycleLive
			: Layer.effect(
					AlertIncidentLifecycle,
					Effect.map(AlertIncidentLifecycle, options.lifecycleOverride),
				).pipe(Layer.provide(baseLifecycleLive))
	const resolverLive = Layer.effect(AlertIncidentResolver, AlertIncidentResolver.make).pipe(
		Layer.provide(lifecycleLive),
	)
	const flowsLive = Layer.effect(AlertFlowsService, AlertFlowsService.make).pipe(
		Layer.provide(Layer.mergeAll(databaseLive, runtimeLive, featureFlagsLive, lifecycleLive)),
	)
	const runnerLive = Layer.effect(AlertFlowRunner, AlertFlowRunner.make).pipe(
		Layer.provide(Layer.mergeAll(databaseLive, runtimeLive, warehouseLive, lifecycleLive)),
		Layer.provide(InvestigationStarter.layer),
		Layer.provide(databaseLive),
	)
	const backtestLive = Layer.effect(AlertFlowBacktestService, AlertFlowBacktestService.make).pipe(
		Layer.provide(Layer.mergeAll(databaseLive, runtimeLive, warehouseLive, featureFlagsLive)),
	)
	return Layer.mergeAll(
		databaseLive,
		rulesLive,
		lifecycleLive,
		resolverLive,
		flowsLive,
		runnerLive,
		backtestLive,
	)
}

const seedDestinationAndRule = Effect.gen(function* () {
	const database = yield* Database
	const rules = yield* AlertRulesService
	const destinationId = decodeDestinationId(SecureRandom.uuidV4Unsafe())
	yield* database.execute((db) =>
		db.run(
			PG.insertInto(AlertDestinations).values({
				id: destinationId,
				orgId,
				name: "Primary webhook",
				type: "webhook",
				enabled: true,
				configJson: { type: "webhook", url: "https://example.com/alerts" },
				secretCiphertext: "",
				secretIv: "",
				secretTag: "",
				lastTestedAt: null,
				lastTestError: null,
				lastFailureAt: null,
				disabledAt: null,
				disabledReason: null,
				createdAt: DEFAULT_CLOCK_EPOCH_MS,
				updatedAt: DEFAULT_CLOCK_EPOCH_MS,
				createdBy: userId,
				updatedBy: userId,
			}),
		),
	)
	const rule = yield* rules.createRule(
		orgId,
		userId,
		adminGrants,
		new AlertRuleUpsertRequest({
			name: "Checkout error rate",
			severity: "critical",
			enabled: true,
			serviceNames: ["checkout"],
			signalType: "error_rate",
			comparator: "gt",
			threshold: 5,
			windowMinutes: 5,
			minimumSampleCount: 10,
			consecutiveBreachesRequired: 1,
			consecutiveHealthyRequired: 1,
			renotifyIntervalMinutes: 30,
			destinationIds: [destinationId],
		}),
	)
	return { destinationId, rule }
})

const insertOpenIncident = (ruleId: AlertRuleId, ruleName: string, nowMs: number) =>
	Effect.gen(function* () {
		const database = yield* Database
		const incidentId = decodeIncidentId(SecureRandom.uuidV4Unsafe())
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AlertIncidents).values({
					id: incidentId,
					orgId,
					ruleId,
					incidentKey: incidentId,
					ruleName,
					groupKey: "checkout",
					signalType: "error_rate",
					severity: "critical",
					peakSeverity: "critical",
					status: "open",
					comparator: "gt",
					threshold: 5,
					thresholdUpper: null,
					firstTriggeredAt: nowMs - 60_000,
					lastTriggeredAt: nowMs - 60_000,
					resolvedAt: null,
					lastObservedValue: 12,
					lastSampleCount: 100,
					lastEvaluatedAt: nowMs - 60_000,
					dedupeKey: `${orgId}:${ruleId}:checkout`,
					lastDeliveredEventType: "trigger",
					lastNotifiedAt: nowMs - 60_000,
					holdReason: null,
					heldSince: null,
					...clearedAcknowledgement,
					firstAcknowledgedAt: null,
					quietSince: null,
					errorIssueId: null,
					anomalyIncidentId: null,
					groupLabel: null,
					labelsJson: null,
					silenceId: null,
					silencedAt: null,
					flowId: null,
					flowRunId: null,
					createdAt: nowMs - 60_000,
					updatedAt: nowMs - 60_000,
				}),
			),
		)
		return incidentId
	})

describe("AlertIncidentLifecycle narrow assembly", () => {
	it.effect(
		"AlertIncidentResolver resolves an incident and queues a branded all-clear without AlertsService or delivery transports",
		() => {
			const testDb = createTestDb(trackedDbs)
			const pushes: Array<IncidentPushEvent> = []
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const { rule } = yield* seedDestinationAndRule
				const incidentId = yield* insertOpenIncident(rule.id, rule.name, DEFAULT_CLOCK_EPOCH_MS)
				const resolver = yield* AlertIncidentResolver
				const resolved = yield* resolver.resolve(orgId, incidentId, {
					userId,
					name: "Dana",
					source: "web",
				})
				assert.strictEqual(resolved.status, "resolved")
				assert.strictEqual(pushes.length, 1)
				assert.strictEqual(pushes[0]?.eventType, "resolve")

				const database = yield* Database
				const deliveries = yield* database.execute((db) =>
					db.run(
						PG.from(AlertDeliveryEvents)
							.select("eventType", "status", "payloadJson")
							.where(($) => [$.orgId.eq(orgId), $.incidentId.eq(incidentId)]),
					),
				)
				assert.strictEqual(deliveries.length, 1)
				assert.strictEqual(deliveries[0]?.eventType, "resolve")
				assert.strictEqual(deliveries[0]?.status, "queued")
				const payload = deliveries[0]?.payloadJson as { readonly linkUrl?: string }
				assert.isTrue(
					Str.startsWith("https://status.acme.test/alerts/incidents/")(payload.linkUrl ?? ""),
				)
			}).pipe(Effect.provide(makeNarrowLayer(testDb, { baseUrl: "https://status.acme.test", pushes })))
		},
	)

	it.effect(
		"AlertFlowRunner advances a live flow run, opens an incident and queues deliveries without AlertsService",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
				const { destinationId, rule } = yield* seedDestinationAndRule
				const flows = yield* AlertFlowsService
				const flow = yield* flows.create(
					orgId,
					userId,
					adminGrants,
					new AlertFlowUpsertRequest({
						name: "Immediate notify",
						mode: "live",
						graph: decodeGraph({
							nodes: [
								{ id: "errors", kind: "signal", rule_id: rule.id },
								{
									id: "tell",
									kind: "notify",
									destination_ids: [destinationId],
									severity: "critical",
								},
							],
							edges: [{ from: "errors", to: "tell" }],
						}),
					}),
				)
				const runId = decodeRunId(SecureRandom.uuidV4Unsafe())
				const database = yield* Database
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(AlertRuleStates).values({
							orgId,
							ruleId: rule.id,
							groupKey: "checkout",
							consecutiveBreaches: 2,
							consecutiveHealthy: 0,
							historyJson: [],
							lastStatus: "breached",
							lastValue: 15,
							lastSampleCount: 100,
							lastEvaluatedAt: DEFAULT_CLOCK_EPOCH_MS,
							lastError: null,
							lastErrorKind: null,
							signalSince: DEFAULT_CLOCK_EPOCH_MS,
							signalSeverity: "critical",
							updatedAt: DEFAULT_CLOCK_EPOCH_MS,
						}),
					),
				)
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(AlertFlowRuns).values({
							id: runId,
							orgId,
							flowId: flow.id,
							version: 1,
							mode: "live",
							groupKey: "checkout",
							triggerRuleId: rule.id,
							triggerNodeId: "errors",
							status: "running",
							tokensJson: {
								tokens: [
									{
										nodeId: "tell",
										enteredAtMs: DEFAULT_CLOCK_EPOCH_MS,
										wakeAtMs: DEFAULT_CLOCK_EPOCH_MS,
									},
								],
								visited: ["errors"],
							},
							contextJson: {
								trigger: {
									signalNodeId: "errors",
									value: 15,
									severity: "critical",
									groupKey: "checkout",
									labels: {},
								},
								signals: { errors: { value: 15 } },
								gather: {},
								diagnosis: null,
							},
							incidentId: null,
							investigationId: null,
							nextWakeAt: DEFAULT_CLOCK_EPOCH_MS,
							claimedAt: null,
							attempt: 0,
							acted: false,
							startedAt: DEFAULT_CLOCK_EPOCH_MS,
							endedAt: null,
							updatedAt: DEFAULT_CLOCK_EPOCH_MS,
						}),
					),
				)

				const runner = yield* AlertFlowRunner
				const tick = yield* runner.runTick
				assert.strictEqual(tick.claimed, 1)
				assert.strictEqual(tick.acted, 1)

				const incidents = yield* database.execute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select("id", "status")
							.where(($) => [$.orgId.eq(orgId), $.flowRunId.eq(runId)]),
					),
				)
				assert.strictEqual(incidents.length, 1)
				assert.strictEqual(incidents[0]?.status, "open")
			}).pipe(Effect.provide(makeNarrowLayer(testDb)))
		},
	)

	it.effect(
		"AlertFlowBacktestService validates and replays without AlertFlowsService or AlertIncidentLifecycle",
		() => {
			const testDb = createTestDb(trackedDbs)
			const now = DEFAULT_CLOCK_EPOCH_MS + 10 * 86_400_000
			const t0 = now - 86_400_000
			const warehouseTime = (ms: number) =>
				Str.replace("Z", "")(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))
			interface RowsHolder {
				rows: ReadonlyArray<Record<string, unknown>>
			}
			const holder: RowsHolder = { rows: [] }

			const envLive = EnvTestLive.pipe(Layer.provide(makeNarrowConfig()))
			const databaseLive = testDb.layer
			const runtimeLive = Layer.succeed(AlertRuntime, defaultTestRuntime)
			const warehouseLive = Layer.succeed(
				WarehouseQueryService,
				makeWarehouseStubByContext({
					get alertFlowBacktestChecks() {
						return holder.rows
					},
					alertFlowBacktestDeploys: [],
				}),
			)
			const flagEnabled = { value: true }
			const featureFlagsLive = Layer.succeed(OrganizationFeatureFlagsService, {
				flags: () =>
					Effect.sync(() => ({
						...ENABLED_ORGANIZATION_FEATURE_FLAGS,
						alertFlows: flagEnabled.value,
					})),
				known: () =>
					Effect.sync(() =>
						Option.some({ ...ENABLED_ORGANIZATION_FEATURE_FLAGS, alertFlows: flagEnabled.value }),
					),
			})
			const rulesLive = AlertRulesService.layer.pipe(
				Layer.provide(Layer.mergeAll(databaseLive, runtimeLive)),
			)
			const backtestOnlyLayer = Layer.mergeAll(
				databaseLive,
				rulesLive,
				Layer.effect(AlertFlowBacktestService, AlertFlowBacktestService.make).pipe(
					Layer.provide(Layer.mergeAll(databaseLive, runtimeLive, warehouseLive, featureFlagsLive)),
				),
			).pipe(Layer.provideMerge(envLive))

			return Effect.gen(function* () {
				yield* TestClock.setTime(now)
				const { destinationId, rule } = yield* seedDestinationAndRule
				holder.rows = [
					{
						ruleId: rule.id,
						groupKey: "checkout",
						timestamp: warehouseTime(t0),
						status: "breached",
						level: "critical",
						observedValue: 12,
					},
					{
						ruleId: rule.id,
						groupKey: "checkout",
						timestamp: warehouseTime(t0 + 60_000),
						status: "healthy",
						level: "",
						observedValue: 1,
					},
				]
				const graph = decodeGraph({
					nodes: [
						{ id: "errors", kind: "signal", rule_id: rule.id },
						{
							id: "tell",
							kind: "notify",
							destination_ids: [destinationId],
							severity: "critical",
						},
					],
					edges: [{ from: "errors", to: "tell" }],
				})
				const backtest = yield* AlertFlowBacktestService
				const result = yield* backtest.backtest(orgId, graph, 3)
				assert.strictEqual(result.runs, 1)
				assert.strictEqual(result.incidentsOpened, 1)

				flagEnabled.value = false
				const disabled = yield* Effect.flip(backtest.backtest(orgId, graph, 3))
				assert.strictEqual(disabled._tag, "@maple/http/errors/AlertFlowsDisabledError")
			}).pipe(Effect.provide(backtestOnlyLayer))
		},
	)
})

describe("AlertFlowsService.cancelRun lifecycle integration", () => {
	const createLiveRunWithStatusPageIncident = (testDb: TestDb) =>
		Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const { rule } = yield* seedDestinationAndRule
			const pageId = newPageId()
			const componentId = StatusPageComponentId.make(SecureRandom.uuidV4Unsafe())
			yield* seedPage(testDb, {
				id: pageId,
				orgId,
				slug: `flow-cancel-${Str.slice(0, 8)(pageId)}`,
				autoIncidents: "publish",
			})
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(StatusPageComponents).values({
						id: componentId,
						orgId,
						pageId,
						name: "API",
						position: 0,
						monitorId: null,
						manualStatus: null,
						showUptime: true,
						createdAt: DEFAULT_CLOCK_EPOCH_MS,
						updatedAt: DEFAULT_CLOCK_EPOCH_MS,
					}),
				),
			)

			const flows = yield* AlertFlowsService
			const flow = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({
					name: "Status page flow",
					mode: "live",
					graph: decodeGraph({
						nodes: [
							{ id: "errors", kind: "signal", rule_id: rule.id },
							{
								id: "sp",
								kind: "status_page",
								status_page_id: pageId,
								component_id: componentId,
								status: "down",
							},
						],
						edges: [{ from: "errors", to: "sp" }],
					}),
				}),
			)
			const runId = decodeRunId(SecureRandom.uuidV4Unsafe())
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(AlertRuleStates).values({
						orgId,
						ruleId: rule.id,
						groupKey: "checkout",
						consecutiveBreaches: 2,
						consecutiveHealthy: 0,
						historyJson: [],
						lastStatus: "breached",
						lastValue: 15,
						lastSampleCount: 100,
						lastEvaluatedAt: DEFAULT_CLOCK_EPOCH_MS,
						lastError: null,
						lastErrorKind: null,
						signalSince: DEFAULT_CLOCK_EPOCH_MS,
						signalSeverity: "critical",
						updatedAt: DEFAULT_CLOCK_EPOCH_MS,
					}),
				),
			)
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(AlertFlowRuns).values({
						id: runId,
						orgId,
						flowId: flow.id,
						version: 1,
						mode: "live",
						groupKey: "checkout",
						triggerRuleId: rule.id,
						triggerNodeId: "errors",
						status: "running",
						tokensJson: {
							tokens: [
								{
									nodeId: "sp",
									enteredAtMs: DEFAULT_CLOCK_EPOCH_MS,
									wakeAtMs: DEFAULT_CLOCK_EPOCH_MS,
								},
							],
							visited: ["errors"],
						},
						contextJson: {
							trigger: {
								signalNodeId: "errors",
								value: 15,
								severity: "critical",
								groupKey: "checkout",
								labels: {},
							},
							signals: { errors: { value: 15 } },
							gather: {},
							diagnosis: null,
						},
						incidentId: null,
						investigationId: null,
						nextWakeAt: DEFAULT_CLOCK_EPOCH_MS,
						claimedAt: null,
						attempt: 0,
						acted: false,
						startedAt: DEFAULT_CLOCK_EPOCH_MS,
						endedAt: null,
						updatedAt: DEFAULT_CLOCK_EPOCH_MS,
					}),
				),
			)
			const runner = yield* AlertFlowRunner
			const tick = yield* runner.runTick
			assert.strictEqual(tick.acted, 1)
			return { runId, pageId }
		})

	it.effect(
		"cancelRun fences attempt, resolves alert incident and linked status page incident, and marks run cancelled",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const { runId, pageId } = yield* createLiveRunWithStatusPageIncident(testDb)
				const flows = yield* AlertFlowsService
				const cancelled = yield* flows.cancelRun(orgId, adminGrants, runId)
				assert.strictEqual(cancelled.status, "cancelled")

				const database = yield* Database
				const [run] = yield* database.execute((db) =>
					db.run(
						PG.from(AlertFlowRuns)
							.select("status", "attempt", "nextWakeAt")
							.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)]),
					),
				)
				assert.deepStrictEqual(run, { status: "cancelled", attempt: 2, nextWakeAt: null })

				const incidents = yield* database.execute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select("status")
							.where(($) => [$.orgId.eq(orgId), $.flowRunId.eq(runId)]),
					),
				)
				assert.deepStrictEqual(
					Arr.map(incidents, (i) => i.status),
					["resolved"],
				)

				const pageIncidents = yield* database.execute((db) =>
					db.run(
						PG.from(StatusPageIncidents)
							.select("status", "resolvedAt")
							.where(($) => [$.pageId.eq(pageId)]),
					),
				)
				assert.strictEqual(pageIncidents.length, 1)
				assert.strictEqual(pageIncidents[0]?.status, "resolved")
				assert.isNotNull(pageIncidents[0]?.resolvedAt)
			}).pipe(Effect.provide(makeNarrowLayer(testDb)))
		},
	)

	it.effect(
		"cancelRun keeps the run active and interrupted for crash recovery if cleanup fails, then completes on retry",
		() => {
			const testDb = createTestDb(trackedDbs)
			const failNextCleanup = { value: true }
			return Effect.gen(function* () {
				const { runId, pageId } = yield* createLiveRunWithStatusPageIncident(testDb)
				const flows = yield* AlertFlowsService
				const failed = yield* Effect.flip(flows.cancelRun(orgId, adminGrants, runId))
				assert.strictEqual(failed._tag, "@maple/http/errors/AlertPersistenceError")

				// Step 1 fenced the attempt and persisted the durable interrupt while leaving the run
				// selectable for crash recovery.
				const database = yield* Database
				const [duringRecovery] = yield* database.execute((db) =>
					db.run(
						PG.from(AlertFlowRuns)
							.select("status", "attempt", "nextWakeAt")
							.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)]),
					),
				)
				assert.strictEqual(duringRecovery?.status, "incident_open")
				assert.strictEqual(duringRecovery?.attempt, 2)
				assert.strictEqual(duringRecovery?.nextWakeAt, DEFAULT_CLOCK_EPOCH_MS)

				const interrupts = yield* database.execute((db) =>
					db.run(
						PG.from(AlertFlowDeferreds)
							.select("completedAt")
							.where(($) => [
								$.orgId.eq(orgId),
								$.runId.eq(runId),
								$.name.eq(INTERRUPT_SIGNAL_NAME),
							]),
					),
				)
				assert.strictEqual(interrupts.length, 1)
				assert.isNotNull(interrupts[0]?.completedAt)

				// Retry finishes both incident + status page cleanup and marks the run cancelled.
				failNextCleanup.value = false
				const retried = yield* flows.cancelRun(orgId, adminGrants, runId)
				assert.strictEqual(retried.status, "cancelled")

				const pageIncidents = yield* database.execute((db) =>
					db.run(
						PG.from(StatusPageIncidents)
							.select("status")
							.where(($) => [$.pageId.eq(pageId)]),
					),
				)
				assert.deepStrictEqual(
					Arr.map(pageIncidents, (i) => i.status),
					["resolved"],
				)
			}).pipe(
				Effect.provide(
					makeNarrowLayer(testDb, {
						lifecycleOverride: (real) => ({
							...real,
							flowResolveRun: (o, r, note) =>
								failNextCleanup.value
									? Effect.fail(
											new AlertPersistenceError({
												message: "simulated cleanup outage",
											}),
										)
									: real.flowResolveRun(o, r, note),
						}),
					}),
				),
			)
		},
	)

	it.effect(
		"cancelRun on an already-cancelled run still invokes flowResolveRun to finish status-page cleanup, and bumps attempt if claimed mid-cancel",
		() => {
			const testDb = createTestDb(trackedDbs)
			const simulateClaimDuringStep2 = { value: true }
			return Effect.gen(function* () {
				const { runId, pageId } = yield* createLiveRunWithStatusPageIncident(testDb)
				const database = yield* Database
				const flows = yield* AlertFlowsService

				// First cancel: simulate a tick claiming the run during step 2, verifying step 3 bumps attempt.
				const cancelled = yield* flows.cancelRun(orgId, adminGrants, runId)
				assert.strictEqual(cancelled.status, "cancelled")
				const [afterFirst] = yield* database.execute((db) =>
					db.run(
						PG.from(AlertFlowRuns)
							.select("attempt", "status")
							.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)]),
					),
				)
				// Attempt 1 from runner tick, +1 in step 1, +1 in step 3 because claimedAt was non-null.
				assert.deepStrictEqual(afterFirst, { attempt: 3, status: "cancelled" })

				// Re-open only the status page incident while the run is already terminally cancelled;
				// retrying cancelRun must still resolve the linked status page incident.
				yield* database.execute((db) =>
					db.run(
						PG.update(StatusPageIncidents)
							.set({ status: "investigating", resolvedAt: null })
							.where(($) => [$.pageId.eq(pageId)]),
					),
				)
				const retried = yield* flows.cancelRun(orgId, adminGrants, runId)
				assert.strictEqual(retried.status, "cancelled")

				const [pageIncident] = yield* database.execute((db) =>
					db.run(
						PG.from(StatusPageIncidents)
							.select("status")
							.where(($) => [$.pageId.eq(pageId)]),
					),
				)
				assert.strictEqual(pageIncident?.status, "resolved")
			}).pipe(
				Effect.provide(
					makeNarrowLayer(testDb, {
						lifecycleOverride: (real) => ({
							...real,
							flowResolveRun: (o, r, note) =>
								Effect.gen(function* () {
									if (simulateClaimDuringStep2.value) {
										simulateClaimDuringStep2.value = false
										yield* Effect.promise(() =>
											testDb.pglite.query(
												`UPDATE alert_flow_runs SET claimed_at = NOW() WHERE id = $1`,
												[r],
											),
										)
									}
									return yield* real.flowResolveRun(o, r, note)
								}),
						}),
					}),
				),
			)
		},
	)
})
