import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	AlertFlowGraph,
	AlertFlowRunId,
	AlertFlowUpsertRequest,
	AlertPersistenceError,
	AlertRuleUpsertRequest,
	AlertDestinationId,
	type AlertRuleId,
	type AlertFlowId,
} from "@maple/domain/http"
import { StatusPageComponentId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDestinations,
	AlertFlowDeferreds,
	AlertFlowRuns,
	AlertRuleStates,
	StatusPageComponents,
	StatusPageIncidents,
} from "@maple/db/tables"
import { ENABLED_ORGANIZATION_FEATURE_FLAGS } from "@maple/domain/organization-feature-flags"
import { Array as Arr, ConfigProvider, Effect, Layer, Schema, String as Str } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { TestClock } from "effect/testing"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { InvestigationStarter } from "@maple/backend-errors/InvestigationStarter"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { OrgProductService } from "@maple/backend-core/org/OrgProductService"
import {
	MobilePushService,
	type IncidentPushEvent,
} from "@maple/backend-notifications/push/MobilePushService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { newPageId, seedPage } from "@maple/backend-alerting/status-pages/status-page-test-support"

import { AlertFlowRunner } from "./AlertFlowRunner"
import { AlertFlowsService } from "./AlertFlowsService"
import { AlertIncidentLifecycle } from "./AlertIncidentLifecycle"
import { AlertIncidentResolver } from "./AlertIncidentResolver"
import { AlertReadModelsService } from "./AlertReadModelsService"
import { AlertRulesService } from "./AlertRulesService"
import { AlertRuntime } from "@maple/backend-notifications/AlertRuntime"

import { INTERRUPT_SIGNAL_NAME } from "./pg-workflow-engine"
import {
	adminGrants,
	asOrgId,
	asUserId,
	DEFAULT_CLOCK_EPOCH_MS,
	defaultTestRuntime,
	makeWarehouseStub,
} from "./alerts-service-test-support"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const orgId = asOrgId("org_lifecycle_narrow")
const userId = asUserId("user_lifecycle_narrow")
const decodeGraph = Schema.decodeUnknownSync(AlertFlowGraph)
const decodeRunId = Schema.decodeUnknownSync(AlertFlowRunId)

const decodeDestinationId = Schema.decodeUnknownSync(AlertDestinationId)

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
		readonly baseUrl?: string
		readonly pushes?: Array<IncidentPushEvent>
		readonly lifecycleOverride?: (
			real: (typeof AlertIncidentLifecycle)["Service"],
		) => (typeof AlertIncidentLifecycle)["Service"]
	} = {},
) => {
	const envLive = EnvTestLive.pipe(Layer.provide(makeNarrowConfig()))
	const databaseLive = testDb.layer
	const runtimeLive = Layer.succeed(AlertRuntime, defaultTestRuntime)
	const warehouseLive = Layer.succeed(WarehouseQueryService, makeWarehouseStub({ tracesAggregateRows: [] }))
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
		flags: () => Effect.succeed(ENABLED_ORGANIZATION_FEATURE_FLAGS),
		known: () => Effect.succeedSome(ENABLED_ORGANIZATION_FEATURE_FLAGS),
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
	return Layer.mergeAll(databaseLive, rulesLive, lifecycleLive, resolverLive, flowsLive, runnerLive)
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

const seedLiveRun = (ruleId: AlertRuleId, flowId: AlertFlowId, nodeId: string) =>
	Effect.gen(function* () {
		const database = yield* Database
		const runId = decodeRunId(SecureRandom.uuidV4Unsafe())
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AlertRuleStates).values({
					orgId,
					ruleId,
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
					flowId,
					version: 1,
					mode: "live",
					groupKey: "checkout",
					triggerRuleId: ruleId,
					triggerNodeId: "errors",
					status: "running",
					tokensJson: {
						tokens: [
							{
								nodeId,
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
		return runId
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
			const runId = yield* seedLiveRun(rule.id, flow.id, "sp")
			const runner = yield* AlertFlowRunner
			yield* runner.advanceById(orgId, runId)
			const [advanced] = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRuns)
						.select("acted")
						.where(($) => [$.id.eq(runId)]),
				),
			)
			assert.isTrue(advanced?.acted)
			return { runId, pageId }
		})

	it.effect("a recovered uptime flow says so on the page, and leaves a person's incident to them", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const { runId, pageId } = yield* createLiveRunWithStatusPageIncident(testDb)
			const lifecycle = yield* AlertIncidentLifecycle
			const run = (sql: string, params: ReadonlyArray<string>) =>
				Effect.promise(() => testDb.pglite.query<{ status: string; body: string }>(sql, [...params]))
			yield* run("UPDATE alert_rules SET signal_type = 'uptime' WHERE org_id = $1", [orgId])
			yield* run(
				`INSERT INTO status_page_incident_updates (id, org_id, incident_id, status, body, source, created_at)
				 SELECT gen_random_uuid()::text, org_id, id, 'identified', 'Rolling back.', 'dashboard', created_at
				 FROM status_page_incidents WHERE page_id = $1`,
				[pageId],
			)
			yield* lifecycle.flowResolveRun(orgId, runId, "Resolved: back within its threshold", true)
			const { rows } = yield* run(
				`SELECT i.status, u.body FROM status_page_incidents i
				 JOIN status_page_incident_updates u ON u.incident_id = i.id
				 WHERE i.page_id = $1 ORDER BY u.created_at DESC LIMIT 1`,
				[pageId],
			)
			assert.deepStrictEqual(rows, [
				{
					status: "monitoring",
					body: "Automated checks are passing again. We are monitoring the result.",
				},
			])
		}).pipe(Effect.provide(makeNarrowLayer(testDb)))
	})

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
							flowResolveRun: (o, r, note, recovered) =>
								failNextCleanup.value
									? Effect.fail(
											new AlertPersistenceError({
												message: "simulated cleanup outage",
											}),
										)
									: real.flowResolveRun(o, r, note, recovered),
						}),
					}),
				),
			)
		},
	)
})
