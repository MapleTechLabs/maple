import {
	AlertFlowGraph,
	AlertFlowPatchRequest,
	AlertFlowUpsertRequest,
	AlertRuleUpsertRequest,
	AlertSilenceCreateRequest,
	AiTriageResult,
	AlertFlowRunId,
	EscalationChainId,
	IsoDateTimeString,
	type AlertDestinationId,
	type AlertRuleId,
	WarehouseQueryError,
} from "@maple/domain/http"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { DateTime, Array as Arr, Cause, Clock, Duration, Effect, Exit, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEvents,
	AlertDestinations,
	AlertEscalationRuns,
	AlertFlowDeferreds,
	AlertFlowRuns,
	AlertFlowRunSteps,
	AlertIncidentEvents,
	AlertIncidents,
	AlertRules,
	AlertRuleStates,
	EscalationChains,
	Investigations,
} from "@maple/db/tables"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { AlertingClusterWake } from "@maple/backend-platform/cluster-wake"
import type { ChatSessionsApi } from "@maple/backend-platform/bindings"
import { fakeChatSessions } from "@maple/backend-testing/chat-sessions-fake"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend-testing/test-pglite"

import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { AlertFlowRunner } from "./AlertFlowRunner"
import { AlertFlowsService } from "./AlertFlowsService"
import { EscalationChainsService } from "./EscalationChainsService"
import { interruptFlowRun } from "./pg-workflow-engine"
import { AlertSilencesService } from "./AlertSilencesService"
import {
	adminGrants,
	advanceDueFlowRuns,
	alertServices,
	asOrgId,
	asUserId,
	createErrorRateRule,
	createWebhookDestination,
	makeLayer,
	makeWarehouseStub,
	stubOrgMembersService,
	tracesRow,
} from "./alerts-service-test-support"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const orgId = asOrgId("org_flow_routing")
const userId = asUserId("user_flow_routing")
const decodeGraph = Schema.decodeUnknownSync(AlertFlowGraph)
const decodeIso = Schema.decodeUnknownSync(IsoDateTimeString)

const errorRateRows = (errorRate: number): ReadonlyArray<Record<string, unknown>> => [
	tracesRow({
		count: 200,
		avgDuration: 40,
		p50Duration: 20,
		p95Duration: 120,
		p99Duration: 240,
		errorRate,
		satisfiedCount: 180,
		toleratingCount: 10,
		apdexScore: 0.925,
	}),
]

const graphFor = (ruleId: AlertRuleId, destinationId: AlertDestinationId) =>
	decodeGraph({
		nodes: [
			{ id: "errors", kind: "signal", rule_id: ruleId },
			{ id: "tell", kind: "notify", destination_ids: [destinationId], severity: "critical" },
		],
		edges: [{ from: "errors", to: "tell" }],
	})

/** The org's alertFlows rollout the engine reads; null: the provider cannot answer. */
interface AlertFlowsFlag {
	value: boolean | null
}

const stubChatSessions = (): ChatSessionsApi =>
	fakeChatSessions(() => ({
		beginTurn: async (input: { sessionId: string; messageId: string }) => ({
			cursor: 0,
			messageId: input.messageId,
			turnMessageId: input.messageId,
		}),
	}))

const setup = (
	state: { tracesAggregateRows: ReadonlyArray<Record<string, unknown>> },
	alertFlowsFlag?: AlertFlowsFlag,
	chatSessions?: ChatSessionsApi,
) => {
	const testDb = createTestDb(trackedDbs)
	const overrides =
		alertFlowsFlag !== undefined && chatSessions !== undefined
			? { alertFlowsFlag, chatSessions }
			: alertFlowsFlag !== undefined
				? { alertFlowsFlag }
				: chatSessions !== undefined
					? { chatSessions }
					: {}
	return Layer.merge(makeLayer(testDb, makeWarehouseStub(state), overrides), testDb.layer)
}

const snapshot = Effect.gen(function* () {
	const database = yield* Database
	return yield* database.execute((db) =>
		Effect.all({
			incidents: db.run(
				PG.from(AlertIncidents)
					.select("id", "flowId")
					.where(($) => [$.orgId.eq(orgId)]),
			),
			runs: db.run(
				PG.from(AlertFlowRuns)
					.select("status", "groupKey", "triggerNodeId", "nextWakeAt")
					.where(($) => [$.orgId.eq(orgId)]),
			),
			states: db.run(
				PG.from(AlertRuleStates)
					.select("signalSince")
					.where(($) => [$.orgId.eq(orgId)]),
			),
		}),
	)
})

const confirmGraph = (ruleId: AlertRuleId, destinationId: AlertDestinationId) =>
	decodeGraph({
		nodes: [
			{ id: "errors", kind: "signal", rule_id: ruleId },
			{ id: "confirm", kind: "wait", minutes: 3, recheck: true },
			{ id: "tell", kind: "notify", destination_ids: [destinationId], severity: "critical" },
		],
		edges: [
			{ from: "errors", to: "confirm" },
			{ from: "confirm.holds", to: "tell" },
		],
	})

/** One minute: the rule tick, then the flow runner, as the alerting worker runs them. */
const minute = Effect.gen(function* () {
	const alerts = yield* alertServices
	yield* TestClock.adjust(Duration.minutes(1))
	yield* alerts.runSchedulerTick()
	yield* advanceDueFlowRuns
})
const minutes = (count: number) => Effect.forEach(Arr.range(1, count), () => minute, { discard: true })

const runSteps = Effect.gen(function* () {
	const database = yield* Database
	return yield* database.execute((db) =>
		db.run(
			PG.from(AlertFlowRunSteps)
				.select("nodeId", "port", "outcome", "startedAt")
				.where(($) => [$.orgId.eq(orgId)])
				.orderBy(["startedAt", "asc"]),
		),
	)
})

const createFlow = (mode: "live" | "shadow") =>
	Effect.gen(function* () {
		const alerts = yield* alertServices
		const flows = yield* AlertFlowsService
		const destination = yield* createWebhookDestination(alerts, orgId, userId)
		const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
		return yield* flows.create(
			orgId,
			userId,
			adminGrants,
			new AlertFlowUpsertRequest({
				name: "Checkout, confirmed",
				mode,
				graph: confirmGraph(rule.id, destination.id),
			}),
		)
	})

describe("saving a rule a flow routes", () => {
	it.effect("a rule a live flow reads still needs someone to notify, for when the flow is off", () => {
		const state = { tracesAggregateRows: errorRateRows(0) }
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({
					mode: "live",
					name: "Checkout",
					graph: graphFor(rule.id, destination.id),
				}),
			)
			const unrouted = new AlertRuleUpsertRequest({
				name: "Checkout error rate",
				enabled: true,
				serviceNames: ["checkout"],
				signalType: "error_rate",
				comparator: "gt",
				windowMinutes: 5,
				minimumSampleCount: 10,
				consecutiveBreachesRequired: 2,
				consecutiveHealthyRequired: 2,
				renotifyIntervalMinutes: 30,
				thresholds: [
					{ severity: "critical", value: 5, upper: null, recoveryValue: null, destinationIds: [] },
				],
			})
			const refused = yield* Effect.flip(
				alerts.updateRule(orgId, userId, adminGrants, rule.id, unrouted),
			)
			assert.strictEqual(refused._tag, "@maple/http/errors/AlertValidationError")
		}).pipe(Effect.provide(setup(state)))
	})
})

describe("alert flow runs", () => {
	it.effect("counts a window once when a skipped retry falls between two breached ones", () => {
		const testDb = createTestDb(trackedDbs)
		const failing = { second: true }
		const queries = { count: 0 }
		const rows = [tracesRow({ count: 500, errorRate: 42 })]
		const warehouse = makeWarehouseStub({
			tracesAggregateRows: rows,
			beforeQuery: () =>
				Effect.suspend(() => {
					queries.count += 1
					return failing.second && queries.count === 2
						? Effect.fail(new WarehouseQueryError({ message: "transient", pipeName: "trace" }))
						: Effect.void
				}),
		})
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				new AlertRuleUpsertRequest({
					name: "two services",
					severity: "critical",
					enabled: true,
					serviceNames: ["checkout", "payments"],
					signalType: "error_rate",
					comparator: "gt",
					threshold: 5,
					windowMinutes: 5,
					minimumSampleCount: 10,
					consecutiveBreachesRequired: 2,
					consecutiveHealthyRequired: 2,
					renotifyIntervalMinutes: 30,
					destinationIds: [destination.id],
				}),
			)
			yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({
					name: "Two services",
					mode: "shadow",
					graph: graphFor(rule.id, destination.id),
				}),
			)
			const check = Effect.fnUntraced(function* (samples: number) {
				queries.count = 0
				rows[0] = tracesRow({ count: samples, errorRate: 42 })
				yield* TestClock.adjust("5 seconds")
				yield* alerts.runSchedulerTick()
			})
			yield* TestClock.adjust("1 minute")
			yield* check(500)
			yield* check(3)
			failing.second = false
			yield* check(500)
			const database = yield* Database
			const states = yield* database.execute((db) =>
				db.run(
					PG.from(AlertRuleStates)
						.select("groupKey", "consecutiveBreaches", "lastStatus")
						.where(($) => [$.orgId.eq(orgId), $.groupKey.in_("checkout", "payments")])
						.orderBy(["groupKey", "asc"]),
				),
			)
			assert.deepStrictEqual(states, [
				{ groupKey: "checkout", consecutiveBreaches: 1, lastStatus: "breached" },
				{ groupKey: "payments", consecutiveBreaches: 1, lastStatus: "breached" },
			])
			assert.lengthOf((yield* alerts.listIncidents(orgId)).incidents, 0)
		}).pipe(Effect.provide(Layer.merge(makeLayer(testDb, warehouse), testDb.layer)))
	})

	for (const [failure, table, condition] of [
		["the all-clear", "alert_delivery_events", "event_type <> 'resolve'"],
		["the episode end", "alert_flow_deferreds", "name <> 'trigger:ended'"],
	] as const) {
		it.effect(`keeps the incident and shadow episode open when writing ${failure} fails`, () => {
			const testDb = createTestDb(trackedDbs)
			const state = { tracesAggregateRows: errorRateRows(10) }
			const wakeups: AlertFlowRunId[] = []
			const layer = Layer.merge(
				makeLayer(testDb, makeWarehouseStub(state), { fetch: async () => new Response("ok") }),
				testDb.layer,
			)
			return Effect.gen(function* () {
				const alerts = yield* alertServices
				const database = yield* Database
				const ends = database.execute((db) =>
					db.run(
						PG.from(AlertFlowDeferreds)
							.select("runId")
							.where(($) => [
								$.orgId.eq(orgId),
								$.name.eq("trigger:ended"),
								$.completedAt.isNotNull(),
							]),
					),
				)
				yield* createFlow("shadow")
				yield* minutes(2)
				state.tracesAggregateRows = errorRateRows(0)
				yield* minute
				const before = yield* snapshot
				assert.isNumber(before.states[0]?.signalSince)
				assert.lengthOf(before.runs, 1)
				// Leave the runner asleep while the scheduler retries the failed resolution.
				const tick = TestClock.adjust(Duration.minutes(1)).pipe(
					Effect.andThen(alerts.runSchedulerTick()),
					Effect.provideService(AlertingClusterWake, {
						trigger: (event) =>
							Effect.sync(() => {
								if (event._tag === "AlertFlowRun") wakeups.push(event.runId)
								return true
							}),
					}),
				)
				yield* Effect.promise(() =>
					executeSql(testDb, `ALTER TABLE ${table} ADD CONSTRAINT refuse_end CHECK (${condition})`),
				)
				yield* tick
				const failed = yield* snapshot
				assert.strictEqual((yield* alerts.listIncidents(orgId)).incidents[0]?.status, "open")
				assert.deepStrictEqual(failed.runs, before.runs)
				assert.deepStrictEqual(failed.states, before.states)
				assert.lengthOf(yield* ends, 0)
				assert.lengthOf(wakeups, 0)

				yield* Effect.promise(() =>
					executeSql(testDb, `ALTER TABLE ${table} DROP CONSTRAINT refuse_end`),
				)
				yield* tick
				assert.strictEqual((yield* alerts.listIncidents(orgId)).incidents[0]?.status, "resolved")
				assert.isTrue(Arr.every((yield* snapshot).states, (row) => row.signalSince === null))
				const completed = yield* ends
				assert.lengthOf(completed, 1)
				assert.deepStrictEqual(wakeups, [completed[0]?.runId])
				assert.lengthOf(
					Arr.filter(
						(yield* alerts.listDeliveryEvents(orgId)).events,
						(event) => event.eventType === "resolve",
					),
					1,
				)
			}).pipe(Effect.provide(layer))
		})
	}

	it.effect("a live flow keeps the quiet a resolve by hand left until the group has been well", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			yield* minutes(4)
			const opened = (yield* snapshot).incidents[0]
			if (opened === undefined) return assert.fail("the rule opened no incident")
			yield* alerts.resolveIncident(orgId, opened.id, {
				userId: asUserId("user_dana"),
				name: "Dana Kim",
				source: "web",
			})
			yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({
					mode: "live",
					name: "Checkout",
					graph: graphFor(rule.id, destination.id),
				}),
			)
			// Still breaching: the flow starts nothing while the resolve stands.
			yield* minutes(4)
			assert.deepStrictEqual((yield* snapshot).runs, [])
			// Well once, then breaching again: that is a new episode, and the flow takes it.
			state.tracesAggregateRows = errorRateRows(0)
			yield* minutes(2)
			state.tracesAggregateRows = errorRateRows(10)
			yield* minutes(3)
			assert.strictEqual((yield* snapshot).runs.length, 1)
		}).pipe(Effect.provide(setup(state)))
	})

	it.effect(
		"turning the alertFlows rollout off blocks creating new flows while keeping existing enabled flows running",
		() => {
			const state = { tracesAggregateRows: errorRateRows(10) }
			const flag = { value: true }
			return Effect.gen(function* () {
				const flows = yield* AlertFlowsService
				const flow = yield* createFlow("live")
				yield* minutes(7)
				flag.value = false
				yield* minutes(4)
				const database = yield* Database
				const incidents = yield* database.execute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select("flowId", "status")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				// Existing enabled flows keep owning their rule and open incident.
				assert.sameDeepMembers(
					Arr.map(incidents, ({ flowId, status }) => ({ flowId, status })),
					[{ flowId: flow.id, status: "open" }],
				)
				assert.deepStrictEqual(
					Arr.map((yield* snapshot).runs, (run) => run.status),
					["incident_open"],
				)
				// Creating a new flow is gated by the flag.
				const createExit = yield* Effect.exit(
					flows.create(
						orgId,
						userId,
						adminGrants,
						new AlertFlowUpsertRequest({
							name: "Blocked new flow",
							mode: "shadow",
							graph: flow.graph,
						}),
					),
				)
				assert.isTrue(Exit.isFailure(createExit))
			}).pipe(Effect.provide(setup(state, flag)))
		},
	)

	it.effect("a correlation across groups records the value of the group whose breach met it", () => {
		const state = { tracesAggregateRows: errorRateRows(0) }
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const errors = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			const latency = yield* createErrorRateRule(alerts, orgId, userId, destination.id, "Latency")
			const flow = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({
					mode: "live",
					name: "Correlated",
					graph: decodeGraph({
						nodes: [
							{ id: "errors", kind: "signal", rule_id: errors.id },
							{ id: "latency", kind: "signal", rule_id: latency.id },
							{
								id: "both",
								kind: "correlate",
								mode: "all",
								within_minutes: 10,
								match_groups_on: [],
							},
							{
								id: "route",
								kind: "branch",
								paths: [
									{
										id: "slow",
										when: [{ field: "signal.latency.value", op: "gt", value: 5 }],
									},
								],
							},
							{ id: "stop", kind: "end", outcome: "suppressed" },
							{
								id: "tell",
								kind: "notify",
								destination_ids: [destination.id],
								severity: "critical",
							},
						],
						edges: [
							{ from: "errors", to: "both" },
							{ from: "latency", to: "both" },
							{ from: "both.met", to: "route" },
							{ from: "route.slow", to: "stop" },
							{ from: "route.otherwise", to: "tell" },
						],
					}),
				}),
			)
			const nowMs = yield* Clock.currentTimeMillis
			const breach = (ruleId: AlertRuleId, groupKey: string, lastValue: number) =>
				PG.insertInto(AlertRuleStates).values({
					orgId,
					ruleId,
					groupKey,
					consecutiveBreaches: 2,
					consecutiveHealthy: 0,
					historyJson: [],
					lastStatus: "breached",
					lastValue,
					lastSampleCount: 200,
					lastEvaluatedAt: nowMs,
					lastError: null,
					lastErrorKind: null,
					signalSince: nowMs,
					signalSeverity: "critical",
					updatedAt: nowMs,
				})
			// The run's group is the total; the latency rule breaches only for payments.
			const database = yield* Database
			yield* database.execute((db) =>
				Effect.all([
					db.run(breach(errors.id, "__total__", 10)),
					db.run(breach(latency.id, "payments", 7)),
					db.run(
						PG.insertInto(AlertFlowRuns).values({
							id: Schema.decodeSync(AlertFlowRunId)("0199b000-0000-7000-8000-000000000071"),
							orgId,
							flowId: flow.id,
							version: 1,
							mode: "live",
							groupKey: "__total__",
							triggerRuleId: errors.id,
							triggerNodeId: "errors",
							status: "running",
							tokensJson: {
								tokens: [{ nodeId: "both", enteredAtMs: nowMs, wakeAtMs: nowMs }],
								visited: ["errors"],
							},
							contextJson: {},
							incidentId: null,
							investigationId: null,
							nextWakeAt: nowMs,
							claimedAt: null,
							attempt: 0,
							acted: false,
							startedAt: nowMs,
							endedAt: null,
							updatedAt: nowMs,
						}),
					),
				]),
			)
			yield* advanceDueFlowRuns
			const steps = yield* runSteps
			assert.deepStrictEqual(
				Arr.flatMap(steps, (step) => (step.nodeId === "route" ? [step.port] : [])),
				["slow"],
			)
		}).pipe(Effect.provide(setup(state)))
	})

	it.effect("a given-up run whose incident cannot close fails alone; the other runs still stop", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const flowFor = (name: string) =>
				Effect.flatMap(createErrorRateRule(alerts, orgId, userId, destination.id, name), (rule) =>
					flows.create(
						orgId,
						userId,
						adminGrants,
						new AlertFlowUpsertRequest({
							name,
							mode: "live",
							graph: confirmGraph(rule.id, destination.id),
						}),
					),
				)
			const stuck = yield* flowFor("Stuck")
			const other = yield* flowFor("Other")
			yield* minutes(7)
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.update(AlertFlowRuns)
						.set({ failures: 10, nextWakeAt: 0 })
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			const incidentsNow = database.execute((db) =>
				db.run(
					PG.from(AlertIncidents)
						.select("id", "flowId", "status")
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			const stuckIncident = Arr.findFirst(
				yield* incidentsNow,
				(incident) => incident.flowId === stuck.id,
			)
			if (stuckIncident._tag === "None") return yield* Effect.die("expected the stuck flow's incident")
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`CREATE FUNCTION refuse_close() RETURNS trigger AS $$
					 BEGIN RAISE EXCEPTION 'incident close refused'; END $$ LANGUAGE plpgsql`,
				),
			)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`CREATE TRIGGER refuse_close BEFORE UPDATE ON alert_incidents
					 FOR EACH ROW WHEN (OLD.id = '${stuckIncident.value.id}') EXECUTE FUNCTION refuse_close()`,
				),
			)
			yield* TestClock.adjust(Duration.minutes(1))
			const exits = yield* advanceDueFlowRuns
			assert.sameMembers(Arr.map(exits, Exit.isSuccess), [true, false])
			assert.sameDeepMembers(
				Arr.map(yield* incidentsNow, ({ flowId, status }) => ({ flowId, status })),
				[
					{ flowId: stuck.id, status: "open" },
					{ flowId: other.id, status: "resolved" },
				],
			)
			// The stuck run is counted and released for the next tick.
			const runs = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRuns)
						.select("flowId", "status", "failures", "claimedAt")
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			assert.sameDeepMembers(
				Arr.map(runs, ({ flowId, status, failures, claimedAt }) => ({
					flowId,
					status,
					failures,
					claimedAt,
				})),
				[
					{ flowId: stuck.id, status: "incident_open", failures: 11, claimedAt: null },
					{ flowId: other.id, status: "failed", failures: 0, claimedAt: null },
				],
			)
		}).pipe(Effect.provide(Layer.merge(makeLayer(testDb, makeWarehouseStub(state)), testDb.layer)))
	})

	it.effect("switching a shadow flow to live mid-breach hands the rule's incident to the flow", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const flows = yield* AlertFlowsService
			const flow = yield* createFlow("shadow")
			yield* minutes(7)
			yield* flows.update(
				orgId,
				userId,
				adminGrants,
				flow.id,
				new AlertFlowPatchRequest({ mode: "live" }),
			)
			yield* minutes(5)
			const database = yield* Database
			const incidents = yield* database.execute((db) =>
				db.run(
					PG.from(AlertIncidents)
						.select("flowId", "status", "firstTriggeredAt")
						.where(($) => [$.orgId.eq(orgId)])
						.orderBy(["firstTriggeredAt", "asc"]),
				),
			)
			// The handover is on the rule incident's timeline, with no person behind it.
			const events = yield* database.execute((db) =>
				db.run(
					PG.from(AlertIncidentEvents)
						.select("type", "actorUserId", "detail")
						.where(($) => [$.orgId.eq(orgId), $.type.eq("resolved")]),
				),
			)
			assert.deepStrictEqual(events, [
				{ type: "resolved", actorUserId: null, detail: "Handed to alert flow Checkout, confirmed" },
			])
			// The rule's own incident resolved at the handover; the flow's live run opened its own.
			assert.deepStrictEqual(
				Arr.map(incidents, ({ flowId, status }) => ({ flowId, status })),
				[
					{ flowId: null, status: "resolved" },
					{ flowId: flow.id, status: "open" },
				],
			)
		}).pipe(Effect.provide(setup(state)))
	})
})

const CHAIN_ID = "0199c000-0000-7000-8000-000000000001"

const createLongConfirmFlow = Effect.gen(function* () {
	const alerts = yield* alertServices
	const flows = yield* AlertFlowsService
	const destination = yield* createWebhookDestination(alerts, orgId, userId)
	const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
	return yield* flows.create(
		orgId,
		userId,
		adminGrants,
		new AlertFlowUpsertRequest({
			mode: "live",
			name: "Long confirm",
			graph: decodeGraph({
				nodes: [
					{ id: "errors", kind: "signal", rule_id: rule.id },
					{ id: "confirm", kind: "wait", minutes: 15, recheck: true },
					{ id: "tell", kind: "notify", destination_ids: [destination.id], severity: "critical" },
				],
				edges: [
					{ from: "errors", to: "confirm" },
					{ from: "confirm.holds", to: "tell" },
				],
			}),
		}),
	)
})

const insertChain = (destinationId: AlertDestinationId) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(EscalationChains).values({
					id: Schema.decodeSync(EscalationChainId)(CHAIN_ID),
					orgId,
					name: "Checkout primary",
					description: null,
					stepsJson: [{ targets: [{ type: "destination", destinationId }], waitMinutes: 10 }],
					repeatCount: 0,
					createdAt: 0,
					updatedAt: 0,
					createdBy: userId,
					updatedBy: userId,
				}),
			),
		)
	})

describe("alert flow investigate, branch and lifecycle", () => {
	it.effect(
		"routes on the diagnosis's classification, pages the chain, and pages again when nobody acknowledges",
		() => {
			const state = { tracesAggregateRows: errorRateRows(10) }
			return Effect.gen(function* () {
				const alerts = yield* alertServices
				const flows = yield* AlertFlowsService
				const destination = yield* createWebhookDestination(alerts, orgId, userId)
				const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
				yield* insertChain(destination.id)
				yield* flows.create(
					orgId,
					userId,
					adminGrants,
					new AlertFlowUpsertRequest({
						mode: "live",
						name: "Investigate, then route",
						graph: decodeGraph({
							nodes: [
								{ id: "errors", kind: "signal", rule_id: rule.id },
								{
									id: "inv",
									kind: "investigate",
									timeout_minutes: 10,
									classify: {
										question: "Where is the fault?",
										choices: ["upstream_provider", "our_code"],
									},
								},
								{
									id: "route",
									kind: "branch",
									paths: [
										{
											id: "upstream",
											when: [
												{
													field: "diagnosis.classification",
													op: "eq",
													value: "upstream_provider",
												},
											],
										},
									],
								},
								{
									id: "tell",
									kind: "notify",
									destination_ids: [destination.id],
									severity: "warning",
								},
								{
									id: "page",
									kind: "page",
									escalation_chain_id: CHAIN_ID,
									severity: "critical",
								},
								{
									id: "unacked",
									kind: "incident_event",
									event: { type: "unacknowledged", after_minutes: 15 },
								},
								{
									id: "page_again",
									kind: "notify",
									destination_ids: [destination.id],
									severity: "critical",
								},
							],
							edges: [
								{ from: "errors", to: "inv" },
								{ from: "inv.diagnosis", to: "route" },
								{ from: "inv.timeout", to: "page" },
								{ from: "route.upstream", to: "tell" },
								{ from: "route.otherwise", to: "page" },
								{ from: "unacked", to: "page_again" },
							],
						}),
					}),
				)
				yield* minutes(4)
				const database = yield* Database
				const investigations = yield* database.execute((db) =>
					db.run(
						PG.from(Investigations)
							.select("id", "status")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				assert.strictEqual(investigations.length, 1)
				const investigationId = investigations[0]?.id
				if (investigationId === undefined) return
				yield* database.execute((db) =>
					db.run(
						PG.update(Investigations)
							.set({
								status: "diagnosed",
								confidence: "high",
								reportJson: new AiTriageResult({
									headline: "Our code: the checkout pool is exhausted",
									summary: "Connection pool saturated after the traffic step.",
									suspectedCause: "Pool size 50 with retries holding connections.",
									affectedScope: "checkout",
									evidence: [],
									suggestedActions: [],
									confidence: "high",
								}),
							})
							.where(($) => [$.id.eq(investigationId)]),
					),
				)
				yield* minutes(2)
				const escalations = yield* database.execute((db) =>
					db.run(
						PG.from(AlertEscalationRuns)
							.select("chainId")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				assert.deepStrictEqual(
					Arr.map(escalations, (run) => run.chainId),
					[CHAIN_ID],
				)
				const routed = Arr.map(yield* runSteps, (step) => [step.nodeId, step.port, step.outcome])
				assert.deepInclude(routed, ["route", "otherwise", "passed"])
				assert.deepInclude(routed, ["page", "out", "sent"])
				assert.notDeepInclude(routed, ["tell", "out", "sent"])

				// Fifteen minutes on with nobody acknowledging, the lifecycle path pages again.
				yield* minutes(16)
				const later = Arr.map(yield* runSteps, (step) => [step.nodeId, step.outcome])
				assert.deepInclude(later, ["unacked", "passed"])
				assert.deepInclude(later, ["page_again", "sent"])
			}).pipe(Effect.provide(setup(state, undefined, stubChatSessions())))
		},
	)
})

describe("alert flow investigation retries", () => {
	it.effect("durable runs take the timeout path as soon as the investigation fails", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const database = yield* Database
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			const flow = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({
					mode: "live",
					name: "Investigation failure",
					graph: decodeGraph({
						nodes: [
							{ id: "errors", kind: "signal", rule_id: rule.id },
							{ id: "inv", kind: "investigate", timeout_minutes: 10 },
							{
								id: "tell",
								kind: "notify",
								destination_ids: [destination.id],
								severity: "critical",
							},
						],
						edges: [
							{ from: "errors", to: "inv" },
							{ from: "inv.timeout", to: "tell" },
						],
					}),
				}),
			)
			yield* Effect.forEach(
				Arr.range(1, 2),
				() => Effect.andThen(TestClock.adjust(Duration.minutes(1)), alerts.runSchedulerTick()),
				{ discard: true },
			)
			const runs = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRuns)
						.select("engineVersion")
						.where(($) => [$.orgId.eq(orgId), $.flowId.eq(flow.id)]),
				),
			)
			assert.deepStrictEqual(runs, [{ engineVersion: 2 }])
			yield* advanceDueFlowRuns
			const failed = yield* database.execute((db) =>
				db.run(
					PG.update(Investigations)
						.set({ status: "failed" })
						.where(($) => [$.orgId.eq(orgId)])
						.returning("id"),
				),
			)
			assert.lengthOf(failed, 1)
			yield* minute
			const sent = Effect.map(runSteps, (steps) =>
				Arr.some(steps, (step) => step.nodeId === "tell" && step.outcome === "sent"),
			)
			assert.isTrue(yield* sent)
		}).pipe(Effect.provide(setup(state, undefined, stubChatSessions())))
	})
})

describe("what an alert flow sends to", () => {
	const pagingGraph = (ruleId: AlertRuleId, destinationId: AlertDestinationId) =>
		decodeGraph({
			nodes: [
				{ id: "errors", kind: "signal", rule_id: ruleId },
				{ id: "confirm", kind: "wait", minutes: 15, recheck: true },
				{ id: "tell", kind: "notify", destination_ids: [destinationId], severity: "critical" },
				{ id: "page", kind: "page", escalation_chain_id: CHAIN_ID, severity: "critical" },
			],
			edges: [
				{ from: "errors", to: "confirm" },
				{ from: "confirm.holds", to: "tell" },
				{ from: "confirm.holds", to: "page" },
			],
		})
	const chainId = Schema.decodeSync(EscalationChainId)(CHAIN_ID)

	it.effect("cannot be deleted while the flow is on or a run still on an older version needs it", () => {
		const testDb = createTestDb(trackedDbs)
		const layer = Layer.mergeAll(
			makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: errorRateRows(10) })),
			Layer.effect(EscalationChainsService, EscalationChainsService.make).pipe(
				Layer.provide(testDb.layer),
				Layer.provide(Layer.succeed(OrgMembersService, stubOrgMembersService())),
			),
			testDb.layer,
		)
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const chains = yield* EscalationChainsService
			const fallback = yield* createWebhookDestination(alerts, orgId, userId)
			yield* Effect.promise(() =>
				executeSql(testDb, "update alert_destinations set name = 'Fallback' where id = $1", [
					fallback.id,
				]),
			)
			const used = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, fallback.id)
			yield* insertChain(fallback.id)
			const flow = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({
					mode: "live",
					name: "Checkout paging",
					graph: pagingGraph(rule.id, used.id),
				}),
			)
			const refused = Effect.gen(function* () {
				const chain = yield* Effect.flip(chains.delete(orgId, adminGrants, chainId))
				const destination = yield* Effect.flip(alerts.deleteDestination(orgId, adminGrants, used.id))
				assert.strictEqual(chain._tag, "@maple/http/errors/EscalationChainInUseError")
				assert.strictEqual(destination._tag, "@maple/http/errors/AlertDestinationInUseError")
				assert.include(chain.message, "alert flows: Checkout paging")
				assert.include(destination.message, "alert flows: Checkout paging")
			})
			yield* refused
			// The saved graph lets go of both, but the run that started on version 1 still sends to them.
			yield* minutes(3)
			yield* flows.update(
				orgId,
				userId,
				adminGrants,
				flow.id,
				new AlertFlowPatchRequest({ graph: graphFor(rule.id, fallback.id) }),
			)
			yield* refused
			yield* flows.update(
				orgId,
				userId,
				adminGrants,
				flow.id,
				new AlertFlowPatchRequest({ enabled: false }),
			)
			yield* chains.delete(orgId, adminGrants, chainId)
			yield* alerts.deleteDestination(orgId, adminGrants, used.id)
		}).pipe(Effect.provide(layer))
	})

	it.effect("a page whose chain is gone fails its step instead of reading as sent", () =>
		Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const database = yield* Database
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			yield* insertChain(destination.id)
			yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({
					mode: "live",
					name: "Checkout paging",
					graph: decodeGraph({
						nodes: [
							{ id: "errors", kind: "signal", rule_id: rule.id },
							{ id: "page", kind: "page", escalation_chain_id: CHAIN_ID, severity: "critical" },
						],
						edges: [{ from: "errors", to: "page" }],
					}),
				}),
			)
			yield* database.execute((db) =>
				db.run(PG.deleteFrom(EscalationChains).where(($) => [$.orgId.eq(orgId)])),
			)
			yield* minutes(3)
			const steps = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRunSteps)
						.select("outcome", "detail")
						.where(($) => [$.orgId.eq(orgId), $.nodeId.eq("page")]),
				),
			)
			assert.deepStrictEqual(
				Arr.map(steps, ({ outcome, detail }) => ({ outcome, detail })),
				[{ outcome: "failed", detail: "page: the escalation chain no longer exists" }],
			)
			assert.lengthOf((yield* snapshot).incidents, 1)
		}).pipe(Effect.provide(setup({ tracesAggregateRows: errorRateRows(10) }))),
	)
})

describe("alert flow act retries", () => {
	it.effect("a retried notify whose destinations are all off still reports it reached nobody", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flow = yield* createFlow("live")
			yield* Effect.forEach(
				Arr.range(1, 3),
				() => Effect.andThen(TestClock.adjust(Duration.minutes(1)), alerts.runSchedulerTick()),
				{ discard: true },
			)
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.update(AlertDestinations)
						.set({ enabled: false })
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			const runs = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRuns)
						.select("id", "attempt", "triggerRuleId")
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			const run = runs[0]
			if (run === undefined) return assert.fail("no run started")
			const act = alerts.flowAct(
				{
					orgId,
					flowId: flow.id,
					flowName: flow.name,
					runId: run.id,
					nodeId: "tell",
					attempt: run.attempt,
					triggerRuleId: run.triggerRuleId,
					groupKey: "__total__",
					severity: "critical",
					value: 10,
					detail: null,
					nowMs: 0,
				},
				{
					kind: "notify",
					destinationIds: Arr.flatMap(flow.graph.nodes, (n) =>
						n.kind === "notify" ? n.destination_ids : [],
					),
				},
			)
			// The first attempt queues nothing; its run write is lost, so the tick acts again.
			assert.strictEqual((yield* act).queued, 0)
			assert.strictEqual((yield* act).queued, 0)
		}).pipe(Effect.provide(setup(state)))
	})
})

describe("second review (Devin on the engine PR)", () => {
	const fanOut = (
		ruleId: AlertRuleId,
		destinationId: AlertDestinationId,
		chainIds: ReadonlyArray<string>,
	) =>
		decodeGraph({
			nodes: [
				{ id: "errors", kind: "signal", rule_id: ruleId },
				{ id: "warn", kind: "notify", destination_ids: [destinationId], severity: "warning" },
				{ id: "crit", kind: "notify", destination_ids: [destinationId], severity: "critical" },
				...Arr.map(chainIds, (chain, index) => ({
					id: `page_${index}`,
					kind: "page",
					escalation_chain_id: chain,
					severity: "critical",
				})),
			],
			edges: [
				{ from: "errors", to: "warn" },
				{ from: "errors", to: "crit" },
				...Arr.map(chainIds, (_, index) => ({ from: "errors", to: `page_${index}` })),
			],
		})

	it.effect("two notifies to one destination in the same tick both queue, and two pages both run", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			yield* insertChain(destination.id)
			const second = "0199c000-0000-7000-8000-000000000002"
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(EscalationChains).values({
						id: Schema.decodeSync(EscalationChainId)(second),
						orgId,
						name: "Platform",
						description: null,
						stepsJson: [
							{
								targets: [{ type: "destination", destinationId: destination.id }],
								waitMinutes: 10,
							},
						],
						repeatCount: 0,
						createdAt: 0,
						updatedAt: 0,
						createdBy: userId,
						updatedBy: userId,
					}),
				),
			)
			yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({
					mode: "live",
					name: "Fan out",
					graph: fanOut(rule.id, destination.id, [CHAIN_ID, second]),
				}),
			)
			yield* minutes(3)
			const deliveries = yield* database.execute((db) =>
				db.run(
					PG.from(AlertDeliveryEvents)
						.select("deliveryKey")
						.where(($) => [$.orgId.eq(orgId), $.eventType.eq("trigger")]),
				),
			)
			assert.isAtLeast(deliveries.length, 2)
			const chains = yield* database.execute((db) =>
				db.run(
					PG.from(AlertEscalationRuns)
						.select("chainId", "status")
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			assert.deepStrictEqual(Arr.map(chains, (run) => run.chainId).sort(), [CHAIN_ID, second].sort())
		}).pipe(Effect.provide(setup(state)))
	})

	it.effect("a breach that recovers and returns during a wait gets its own run and its own wait", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({
					mode: "live",
					name: "Long confirm",
					graph: decodeGraph({
						nodes: [
							{ id: "errors", kind: "signal", rule_id: rule.id },
							{ id: "confirm", kind: "wait", minutes: 15, recheck: true },
							{
								id: "tell",
								kind: "notify",
								destination_ids: [destination.id],
								severity: "critical",
							},
						],
						edges: [
							{ from: "errors", to: "confirm" },
							{ from: "confirm.holds", to: "tell" },
						],
					}),
				}),
			)
			// Breach, recover, breach again, all inside the first run's 15 minute wait.
			yield* minutes(3)
			state.tracesAggregateRows = errorRateRows(0)
			yield* minutes(3)
			state.tracesAggregateRows = errorRateRows(10)
			yield* minutes(12)
			// The first run's wait ended on a newer episode: it recovered, telling nobody yet.
			assert.deepStrictEqual((yield* snapshot).incidents, [])
			yield* minutes(16)
			const after = yield* snapshot
			assert.strictEqual(after.incidents.length, 1)
			assert.deepStrictEqual(Arr.map(after.runs, (run) => run.status).sort(), [
				"incident_open",
				"suppressed",
			])
		}).pipe(Effect.provide(setup(state)))
	})

	it.effect.each(["cancelled by hand", "stopped by the runner", "given up"] as const)(
		"a breach that returned during a run %s gets its own run",
		(ending) => {
			const state = { tracesAggregateRows: errorRateRows(10) }
			return Effect.gen(function* () {
				const flows = yield* AlertFlowsService
				const database = yield* Database
				yield* createLongConfirmFlow
				// Breach, recover, breach again, all inside the first run's 15 minute wait.
				yield* minutes(3)
				state.tracesAggregateRows = errorRateRows(0)
				yield* minutes(3)
				state.tracesAggregateRows = errorRateRows(10)
				yield* minutes(4)
				const runsNow = database.execute((db) =>
					db.run(
						PG.from(AlertFlowRuns)
							.select("id", "status", "startedAt")
							.where(($) => [$.orgId.eq(orgId)])
							.orderBy(["startedAt", "asc"]),
					),
				)
				const [first] = yield* runsNow
				if (first === undefined) return assert.fail("no run started")
				assert.lengthOf(yield* runsNow, 1)
				if (ending === "cancelled by hand") yield* flows.cancelRun(orgId, adminGrants, first.id)
				else {
					const nowMs = yield* Clock.currentTimeMillis
					yield* database.execute((db) =>
						ending === "given up"
							? Effect.asVoid(
									db.run(
										PG.update(AlertFlowRuns)
											.set({ failures: 10, nextWakeAt: 0 })
											.where(($) => [$.id.eq(first.id)]),
									),
								)
							: interruptFlowRun(db, {
									orgId,
									runId: first.id,
									reason: "test",
									resolveIncident: true,
									nowMs,
								}),
					)
					yield* advanceDueFlowRuns
				}
				const runs = yield* runsNow
				assert.deepStrictEqual(
					Arr.map(runs, (run) => run.status),
					[ending === "given up" ? "failed" : "cancelled", "running"],
				)
				assert.deepStrictEqual(
					Arr.map((yield* snapshot).states, (row) => row.signalSince),
					[runs[1]?.startedAt ?? null],
				)
			}).pipe(Effect.provide(setup(state)))
		},
	)

	it.effect("cancelling a run mid-breach starts no second run for the same breach", () =>
		Effect.gen(function* () {
			const flows = yield* AlertFlowsService
			const database = yield* Database
			yield* createLongConfirmFlow
			yield* minutes(4)
			const [run] = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRuns)
						.select("id")
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			if (run === undefined) return assert.fail("no run started")
			yield* flows.cancelRun(orgId, adminGrants, run.id)
			yield* minutes(2)
			assert.deepStrictEqual(
				Arr.map((yield* snapshot).runs, (row) => row.status),
				["cancelled"],
			)
		}).pipe(Effect.provide(setup({ tracesAggregateRows: errorRateRows(10) }))),
	)

	it.effect("a rule left over from anomaly detection ends a run that has not opened an incident", () => {
		// Every liveness probe fails, so only the retired rule itself can end the episode.
		const testDb = createTestDb(trackedDbs)
		const warehouse: WarehouseQueryServiceApi = {
			...makeWarehouseStub({ tracesAggregateRows: errorRateRows(10) }),
			compiledQueryFirst: () =>
				Effect.fail(new WarehouseQueryError({ message: "probe failed", pipeName: "liveness" })),
		}
		return Effect.gen(function* () {
			yield* createFlow("live")
			yield* minutes(2)
			assert.strictEqual((yield* snapshot).runs.length, 1)

			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.update(AlertRules)
						.set({
							signalType: "anomaly",
							minimumSampleCount: 0,
							consecutiveHealthyRequired: 1,
						})
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			yield* minutes(6)
			assert.deepStrictEqual((yield* snapshot).incidents, [])
			// The run hears that its trigger ended, rather than finding its state gone.
			const ended = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowDeferreds)
						.select("name")
						.where(($) => [$.orgId.eq(orgId), $.name.eq("trigger:ended")]),
				),
			)
			assert.strictEqual(ended.length, 1)
		}).pipe(Effect.provide(Layer.merge(makeLayer(testDb, warehouse), testDb.layer)))
	})

	it.effect("propagates fiber interruption and releases claimedAt without incrementing failures", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		let interruptAfterClaim = false
		let callsAfterArm = 0
		const testDb = createTestDb(trackedDbs)
		const realDbLayer = testDb.layer
		const wrappedDbLayer = Layer.effect(
			Database,
			Effect.map(Database, (real) => ({
				...real,
				execute: <A, E, R>(
					fn: (
						db: Parameters<Parameters<typeof real.execute<A, E, R>>[0]>[0],
					) => Effect.Effect<A, E, R>,
				) =>
					Effect.suspend(() => {
						if (interruptAfterClaim) {
							callsAfterArm += 1
							// Call 1 reads the run; call 2 claims the run; call 3 loads facts inside `step`.
							// Interrupt only call 3 so the `onInterrupt` claim release (call 4) can run.
							if (callsAfterArm === 3) return Effect.interrupt
						}
						return real.execute(fn)
					}),
			})),
		).pipe(Layer.provide(realDbLayer))
		const layer = Layer.merge(
			makeLayer({ ...testDb, layer: wrappedDbLayer }, makeWarehouseStub(state)),
			realDbLayer,
		)
		return Effect.gen(function* () {
			const runner = yield* AlertFlowRunner
			const database = yield* Database
			yield* createFlow("live")
			yield* minutes(3)
			// Flow run is waiting; now arm the interrupt inside `advance` on the next tick.
			yield* TestClock.adjust(Duration.minutes(4))
			const [run] = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRuns)
						.select("id")
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			if (run === undefined) return yield* Effect.die("expected a waiting flow run")
			interruptAfterClaim = true
			const exit = yield* Effect.exit(runner.advanceById(orgId, run.id))
			assert.isTrue(Exit.isFailure(exit))
			if (Exit.isFailure(exit)) {
				assert.isTrue(Cause.hasInterruptsOnly(exit.cause))
			}
			const runs = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRuns)
						.select("claimedAt", "failures", "status")
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			assert.lengthOf(runs, 1)
			assert.strictEqual(runs[0]?.claimedAt, null)
			assert.strictEqual(runs[0]?.failures, 0)
			assert.strictEqual(runs[0]?.status, "running")
		}).pipe(Effect.provide(layer))
	})
})

describe("workflow engine v2 durability and consistency invariants", () => {
	it.effect(
		"memoizes gate and notify_1 across a transient notify_2 failure even when a silence lands before retry, and preserves outputJson",
		() => {
			const state = { tracesAggregateRows: errorRateRows(10) }
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const alerts = yield* alertServices
				const flows = yield* AlertFlowsService
				const silences = yield* AlertSilencesService
				const database = yield* Database
				const destination = yield* createWebhookDestination(alerts, orgId, userId)
				const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
				yield* flows.create(
					orgId,
					userId,
					adminGrants,
					new AlertFlowUpsertRequest({
						mode: "live",
						name: "Memoized gate and two notifies",
						graph: decodeGraph({
							nodes: [
								{ id: "errors", kind: "signal", rule_id: rule.id },
								{ id: "check_silence", kind: "gate", conditions: [{ type: "silence" }] },
								{
									id: "notify_1",
									kind: "notify",
									destination_ids: [destination.id],
									severity: "critical",
								},
								{
									id: "notify_2",
									kind: "notify",
									destination_ids: [destination.id],
									severity: "critical",
								},
							],
							edges: [
								{ from: "errors", to: "check_silence" },
								{ from: "check_silence.pass", to: "notify_1" },
								{ from: "notify_1", to: "notify_2" },
							],
						}),
					}),
				)
				// Refuse notify_2's step write once so tick 1 commits check_silence + notify_1 and fails on notify_2.
				yield* Effect.promise(() => executeSql(testDb, "CREATE SEQUENCE notify2_refusals"))
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`CREATE FUNCTION refuse_notify2_once() RETURNS trigger AS $$
						 BEGIN
						   IF NEW.node_id = 'notify_2' AND nextval('notify2_refusals') = 1 THEN
						     RAISE EXCEPTION 'transient notify_2 failure';
						   END IF;
						   RETURN NEW;
						 END $$ LANGUAGE plpgsql`,
					),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`CREATE TRIGGER refuse_notify2_once BEFORE INSERT ON alert_flow_run_steps
						 FOR EACH ROW EXECUTE FUNCTION refuse_notify2_once()`,
					),
				)
				// Tick 1 (at min 2): rule breaches -> check_silence passes -> notify_1 sends -> notify_2 fails transiently.
				yield* minutes(2)
				const afterFirstAttempt = yield* database.execute((db) =>
					db.run(
						PG.from(AlertDeliveryEvents)
							.select("id")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				assert.strictEqual(afterFirstAttempt.length, 1)

				// Now flip world state: create an active silence covering the rule BEFORE the retry tick!
				const nowMs = yield* Clock.currentTimeMillis
				yield* silences.create(
					orgId,
					userId,
					adminGrants,
					new AlertSilenceCreateRequest({
						reason: "Maintenance started mid-retry",
						matchers: { ruleIds: [rule.id] },
						startsAt: decodeIso(DateTime.formatIso(DateTime.makeUnsafe(nowMs - 60_000))),
						endsAt: decodeIso(DateTime.formatIso(DateTime.makeUnsafe(nowMs + 60 * 60_000))),
					}),
				)

				// Tick 2: gate replays "pass" (never flips to suppressed), notify_1 does NOT double-send,
				// and notify_2 is recorded (still honoring the active silence rather than bypassing it).
				yield* minutes(1)
				const deliveries = yield* database.execute((db) =>
					db.run(
						PG.from(AlertDeliveryEvents)
							.select("id", "status", "createdAt")
							.where(($) => [$.orgId.eq(orgId)])
							.orderBy(["createdAt", "asc"], ["id", "asc"]),
					),
				)
				assert.strictEqual(deliveries.length, 2)
				assert.notStrictEqual(deliveries[0]?.status, "silenced")
				assert.strictEqual(deliveries[1]?.status, "silenced")
				const steps = yield* database.execute((db) =>
					db.run(
						PG.from(AlertFlowRunSteps)
							.select("nodeId", "port", "outcome", "outputJson")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				const byNode = new Map(Arr.map(steps, (s) => [s.nodeId, s] as const))
				assert.strictEqual(byNode.get("check_silence")?.port, "pass")
				assert.strictEqual(byNode.get("check_silence")?.outcome, "passed")
				assert.strictEqual(byNode.get("notify_1")?.outcome, "sent")
				assert.deepStrictEqual(byNode.get("notify_1")?.outputJson, { queued: 1 })
				assert.strictEqual(byNode.get("notify_2")?.outcome, "sent")
				assert.deepStrictEqual(byNode.get("notify_2")?.outputJson, { queued: 1 })
			}).pipe(Effect.provide(Layer.merge(makeLayer(testDb, makeWarehouseStub(state)), testDb.layer)))
		},
	)

	it.effect("investigate exits via timeout immediately when the agent binding is unavailable", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({
					mode: "live",
					name: "Unavailable agent fallback",
					graph: decodeGraph({
						nodes: [
							{ id: "errors", kind: "signal", rule_id: rule.id },
							{ id: "inv", kind: "investigate", timeout_minutes: 30 },
							{
								id: "fallback",
								kind: "notify",
								destination_ids: [destination.id],
								severity: "critical",
							},
						],
						edges: [
							{ from: "errors", to: "inv" },
							{ from: "inv.timeout", to: "fallback" },
						],
					}),
				}),
			)
			// Only 3 minutes (nowhere near the 30-minute timeout): unavailable kickoff routes to timeout immediately.
			yield* minutes(3)
			const steps = yield* runSteps
			assert.deepInclude(
				Arr.map(steps, (s) => [s.nodeId, s.port, s.outcome]),
				["inv", "timeout", "passed"],
			)
			assert.deepInclude(
				Arr.map(steps, (s) => [s.nodeId, s.port, s.outcome]),
				["fallback", "out", "sent"],
			)
		}).pipe(Effect.provide(setup(state)))
	})

	it.effect(
		"multi-input branch waits for all upstream parallel branches (AND-join) before deciding",
		() => {
			const state = { tracesAggregateRows: errorRateRows(10) }
			return Effect.gen(function* () {
				const alerts = yield* alertServices
				const flows = yield* AlertFlowsService
				const destination = yield* createWebhookDestination(alerts, orgId, userId)
				const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
				yield* flows.create(
					orgId,
					userId,
					adminGrants,
					new AlertFlowUpsertRequest({
						mode: "live",
						name: "Parallel AND-join",
						graph: decodeGraph({
							nodes: [
								{ id: "errors", kind: "signal", rule_id: rule.id },
								{
									id: "fast_gather",
									kind: "gather",
									items: [{ type: "error_traces", limit: 5 }],
								},
								{ id: "slow_wait", kind: "wait", minutes: 3, recheck: false },
								{
									id: "slow_gather",
									kind: "gather",
									items: [{ type: "error_traces", limit: 5 }],
								},
								{
									id: "join_branch",
									kind: "branch",
									paths: [
										{
											id: "has_both",
											when: [
												{ field: "gather.fast_gather.count", op: "gte", value: 0 },
												{ field: "gather.slow_gather.count", op: "gte", value: 0 },
											],
										},
									],
								},
								{
									id: "tell",
									kind: "notify",
									destination_ids: [destination.id],
									severity: "critical",
								},
							],
							edges: [
								{ from: "errors", to: "fast_gather" },
								{ from: "errors", to: "slow_wait" },
								{ from: "slow_wait", to: "slow_gather" },
								{ from: "fast_gather", to: "join_branch" },
								{ from: "slow_gather", to: "join_branch" },
								{ from: "join_branch.has_both", to: "tell" },
							],
						}),
					}),
				)
				// Breach at min 3: fast_gather completes immediately, slow_wait suspends for 3 minutes.
				// join_branch MUST NOT run yet!
				yield* minutes(3)
				const midSteps = Arr.map(yield* runSteps, (s) => [s.nodeId, s.outcome])
				assert.deepInclude(midSteps, ["fast_gather", "passed"])
				assert.deepInclude(midSteps, ["slow_wait", "waiting"])
				assert.isFalse(Arr.some(midSteps, ([nodeId]) => nodeId === "join_branch"))
				assert.isFalse(Arr.some(midSteps, ([nodeId]) => nodeId === "tell"))

				// 3 minutes later: slow_wait finishes -> slow_gather runs -> join_branch evaluates with BOTH
				// gather contexts and takes has_both -> tell fires!
				yield* minutes(4)
				const finalSteps = Arr.map(yield* runSteps, (s) => [s.nodeId, s.port, s.outcome])
				assert.deepInclude(finalSteps, ["slow_gather", "out", "passed"])
				assert.deepInclude(finalSteps, ["join_branch", "has_both", "passed"])
				assert.deepInclude(finalSteps, ["tell", "out", "sent"])
			}).pipe(Effect.provide(setup(state)))
		},
	)

	it.effect("preserves the stored flow-disabled stop reason on the incident timeline", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const database = yield* Database
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			const created = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({
					mode: "live",
					name: "Flow disable reason",
					graph: graphFor(rule.id, destination.id),
				}),
			)
			yield* minutes(3)
			yield* flows.update(
				orgId,
				userId,
				adminGrants,
				created.id,
				new AlertFlowPatchRequest({ enabled: false }),
			)
			yield* minutes(1)
			const events = yield* database.execute((db) =>
				db.run(
					PG.from(AlertIncidentEvents)
						.select("type", "detail")
						.where(($) => [$.orgId.eq(orgId), $.type.eq("resolved")]),
				),
			)
			assert.strictEqual(events.length, 1)
			assert.strictEqual(events[0]?.detail, "Resolved: the flow was disabled")
		}).pipe(Effect.provide(setup(state)))
	})

	it.effect(
		"queues both trigger and resolution notifications when signal and resolved phases share a notify node",
		() => {
			const state = { tracesAggregateRows: errorRateRows(10) }
			return Effect.gen(function* () {
				const alerts = yield* alertServices
				const flows = yield* AlertFlowsService
				const database = yield* Database
				const destination = yield* createWebhookDestination(alerts, orgId, userId)
				const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
				yield* flows.create(
					orgId,
					userId,
					adminGrants,
					new AlertFlowUpsertRequest({
						mode: "live",
						name: "Shared notify across signal and resolved",
						graph: decodeGraph({
							nodes: [
								{ id: "errors", kind: "signal", rule_id: rule.id },
								{ id: "resolved", kind: "incident_event", event: { type: "resolved" } },
								{
									id: "tell",
									kind: "notify",
									destination_ids: [destination.id],
									severity: "critical",
								},
							],
							edges: [
								{ from: "errors", to: "tell" },
								{ from: "resolved", to: "tell" },
							],
						}),
					}),
				)
				yield* minutes(3)
				const triggerDeliveries = yield* database.execute((db) =>
					db.run(
						PG.from(AlertDeliveryEvents)
							.select("eventType")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				assert.deepStrictEqual(
					Arr.map(triggerDeliveries, (d) => d.eventType),
					["trigger"],
				)

				// Signal recovers -> incident auto-resolves -> shared `tell` runs again for resolved phase!
				state.tracesAggregateRows = errorRateRows(0)
				yield* minutes(4)
				const allDeliveries = yield* database.execute((db) =>
					db.run(
						PG.from(AlertDeliveryEvents)
							.select("eventType")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				const resolveDeliveries = Arr.filter(allDeliveries, (d) => d.eventType === "resolve")
				// Auto-resolve queues the incident's own all-clear + the shared resolved-phase notify queues its own resolve delivery.
				assert.isAtLeast(resolveDeliveries.length, 2)
			}).pipe(Effect.provide(setup(state)))
		},
	)

	it.effect(
		"retries investigation kickoff after a transient beginTurn RPC error instead of journaling unavailable",
		() => {
			const state = { tracesAggregateRows: errorRateRows(10) }
			let rpcAttempts = 0
			const seenMessageIds: Array<string> = []
			const flakyRpcSessions = fakeChatSessions(() => ({
				beginTurn: async (input: { sessionId: string; messageId: string }) => {
					rpcAttempts += 1
					seenMessageIds.push(input.messageId)
					if (rpcAttempts === 1) {
						throw new Error("simulated transient DO RPC failure")
					}
					return {
						cursor: 0,
						messageId: input.messageId,
						turnMessageId: input.messageId,
					}
				},
			}))
			return Effect.gen(function* () {
				const alerts = yield* alertServices
				const flows = yield* AlertFlowsService
				const database = yield* Database
				const destination = yield* createWebhookDestination(alerts, orgId, userId)
				const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
				yield* flows.create(
					orgId,
					userId,
					adminGrants,
					new AlertFlowUpsertRequest({
						mode: "live",
						name: "Transient kickoff RPC retry",
						graph: decodeGraph({
							nodes: [
								{ id: "errors", kind: "signal", rule_id: rule.id },
								{ id: "inv", kind: "investigate", timeout_minutes: 10 },
								{
									id: "tell",
									kind: "notify",
									destination_ids: [destination.id],
									severity: "critical",
								},
							],
							edges: [
								{ from: "errors", to: "inv" },
								{ from: "inv.timeout", to: "tell" },
							],
						}),
					}),
				)
				// Tick 2: admit succeeds, first beginTurn RPC rejects -> leaves investigation `investigating` (NOT failed) and does not route to timeout.
				yield* minutes(2)
				assert.strictEqual(rpcAttempts, 1)
				const invMid = yield* database.execute((db) =>
					db.run(
						PG.from(Investigations)
							.select("status")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				assert.deepStrictEqual(
					Arr.map(invMid, (row) => row.status),
					["investigating"],
				)
				const stepsAfterRpcBlip = yield* runSteps
				assert.isFalse(Arr.some(stepsAfterRpcBlip, (s) => s.nodeId === "inv" && s.port === "timeout"))

				// Tick 3: kickoff retries with the exact same deterministic messageId and succeeds!
				yield* minutes(1)
				assert.strictEqual(rpcAttempts, 2)
				assert.strictEqual(seenMessageIds[0], seenMessageIds[1])
				const stepsAfterRetry = yield* runSteps
				assert.isFalse(Arr.some(stepsAfterRetry, (s) => s.nodeId === "inv" && s.port === "timeout"))
			}).pipe(Effect.provide(setup(state, undefined, flakyRpcSessions)))
		},
	)
})
