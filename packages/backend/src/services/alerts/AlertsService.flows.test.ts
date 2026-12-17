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
} from "@maple/domain/http"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { DateTime, Array as Arr, Cause, Clock, Duration, Effect, Exit, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEvents,
	AlertDestinations,
	AlertEscalationRuns,
	AlertFlowRuns,
	AlertFlowRunSteps,
	AlertIncidentEvents,
	AlertIncidents,
	AlertRuleStates,
	EscalationChains,
	Investigations,
} from "@maple/db/tables"
import { Database } from "@maple/backend/platform/DatabaseLive"
import type { ChatSessionsApi } from "@maple/backend/platform/bindings"
import { fakeChatSessions } from "@maple/backend/testing/chat-sessions-fake"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
import { closeSignalEpisode } from "./alert-flow-routing"
import { AlertFlowRunner } from "./AlertFlowRunner"
import { AlertFlowsService } from "./AlertFlowsService"
import { AlertSilencesService } from "./AlertSilencesService"
import {
	adminGrants,
	alertServices,
	asOrgId,
	asUserId,
	createErrorRateRule,
	createWebhookDestination,
	makeLayer,
	makeWarehouseStub,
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

describe("rules routed by an alert flow", () => {
	it.effect("a breach starts one flow run instead of opening an incident, and recovery wakes it", () => {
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
					name: "Checkout",
					graph: graphFor(rule.id, destination.id),
				}),
			)

			// The rule needs two breaching checks; four ticks keep breaching.
			yield* Effect.forEach(
				Arr.range(1, 4),
				() => Effect.andThen(TestClock.adjust(Duration.minutes(1)), alerts.runSchedulerTick()),
				{ discard: true },
			)
			const breached = yield* snapshot
			assert.deepStrictEqual(breached.incidents, [])
			assert.deepStrictEqual(
				Arr.map(breached.runs, (run) => [run.status, run.triggerNodeId]),
				[["running", "errors"]],
			)
			assert.isNotNull(breached.states[0]?.signalSince ?? null)

			// Two healthy checks end the episode; the second wakes the waiting run at that moment.
			state.tracesAggregateRows = errorRateRows(0)
			yield* Effect.andThen(TestClock.adjust(Duration.minutes(1)), alerts.runSchedulerTick())
			const holding = yield* snapshot
			assert.isNotNull(holding.states[0]?.signalSince ?? null)
			yield* TestClock.adjust(Duration.minutes(1))
			const recoveredAt = yield* Clock.currentTimeMillis
			yield* alerts.runSchedulerTick()
			const recovered = yield* snapshot
			assert.isNull(recovered.states[0]?.signalSince ?? null)
			assert.deepStrictEqual(
				Arr.map(recovered.runs, (run) => run.nextWakeAt),
				[recoveredAt],
			)
		}).pipe(Effect.provide(setup(state)))
	})

	it.effect("a disabled flow gives the rule back its own incidents", () => {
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
					name: "Checkout",
					enabled: false,
					graph: graphFor(rule.id, destination.id),
				}),
			)
			yield* Effect.forEach(
				Arr.range(1, 3),
				() => Effect.andThen(TestClock.adjust(Duration.minutes(1)), alerts.runSchedulerTick()),
				{ discard: true },
			)
			const after = yield* snapshot
			assert.deepStrictEqual(
				Arr.map(after.incidents, (incident) => incident.flowId),
				[null],
			)
			assert.deepStrictEqual(after.runs, [])
		}).pipe(Effect.provide(setup(state)))
	})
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
	const runner = yield* AlertFlowRunner
	yield* TestClock.adjust(Duration.minutes(1))
	yield* alerts.runSchedulerTick()
	yield* runner.runTick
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
	it.effect(
		"waits, rechecks, then opens one flow incident that notifies, and resolves with the signal",
		() => {
			const state = { tracesAggregateRows: errorRateRows(10) }
			return Effect.gen(function* () {
				const flow = yield* createFlow("live")
				yield* minutes(3)
				const waiting = yield* snapshot
				assert.deepStrictEqual(waiting.incidents, [])
				yield* minutes(4)
				const opened = yield* snapshot
				assert.deepStrictEqual(
					Arr.map(opened.incidents, (incident) => incident.flowId),
					[flow.id],
				)
				assert.deepStrictEqual(
					Arr.map(yield* runSteps, (step) => [step.nodeId, step.port, step.outcome]),
					[
						["errors", "out", "passed"],
						["confirm", "holds", "passed"],
						["tell", "out", "sent"],
					],
				)
				assert.deepStrictEqual(
					Arr.map(opened.runs, (run) => run.status),
					["incident_open"],
				)

				state.tracesAggregateRows = errorRateRows(0)
				yield* minutes(4)
				const database = yield* Database
				const incidents = yield* database.execute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select("status")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				assert.deepStrictEqual(
					Arr.map(incidents, (incident) => incident.status),
					["resolved"],
				)
				assert.deepStrictEqual(
					Arr.map((yield* snapshot).runs, (run) => run.status),
					["completed"],
				)
			}).pipe(Effect.provide(setup(state)))
		},
	)

	it.effect(
		"a signal that recovers while the flow waits ends the run as suppressed, telling nobody",
		() => {
			const state = { tracesAggregateRows: errorRateRows(10) }
			return Effect.gen(function* () {
				yield* createFlow("live")
				yield* minutes(3)
				state.tracesAggregateRows = errorRateRows(0)
				yield* minutes(6)
				const after = yield* snapshot
				assert.deepStrictEqual(after.incidents, [])
				assert.deepStrictEqual(
					Arr.map(after.runs, (run) => run.status),
					["suppressed"],
				)
				assert.deepStrictEqual(
					Arr.map(yield* runSteps, (step) => [step.nodeId, step.port, step.outcome]),
					[
						["errors", "out", "passed"],
						["confirm", "recovered", "suppressed"],
					],
				)
			}).pipe(Effect.provide(setup(state)))
		},
	)

	it.effect(
		"shadow mode walks the whole flow, records what it would have sent, and leaves the rule alerting",
		() => {
			const state = { tracesAggregateRows: errorRateRows(10) }
			return Effect.gen(function* () {
				yield* createFlow("shadow")
				yield* minutes(7)
				const after = yield* snapshot
				// The rule pages on its own as before: one incident, not the flow's.
				assert.deepStrictEqual(
					Arr.map(after.incidents, (incident) => incident.flowId),
					[null],
				)
				assert.deepStrictEqual(
					Arr.map(yield* runSteps, (step) => [step.nodeId, step.outcome]),
					[
						["errors", "passed"],
						["confirm", "passed"],
						["tell", "would_send"],
					],
				)
				// A shadow run that reached an action completed; suppressed is for gates.
				assert.deepStrictEqual(
					Arr.map(after.runs, (run) => run.status),
					["completed"],
				)
			}).pipe(Effect.provide(setup(state)))
		},
	)

	it.effect("a shadow flow on a rule that opens on its first breach marks the episode on the state", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* alerts.createRule(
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
					mode: "shadow",
					name: "Checkout",
					graph: graphFor(rule.id, destination.id),
				}),
			)
			// The group has no state row before this tick; its run's recheck reads signalSince.
			yield* Effect.andThen(TestClock.adjust(Duration.minutes(1)), alerts.runSchedulerTick())
			const opened = yield* snapshot
			assert.deepStrictEqual(
				Arr.map(opened.incidents, (incident) => incident.flowId),
				[null],
			)
			assert.strictEqual(opened.runs.length, 1)
			assert.isNotNull(opened.states[0]?.signalSince ?? null)
		}).pipe(Effect.provide(setup(state)))
	})

	it.effect("a live flow taking a rule whose own incident already resolved starts no run", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const flows = yield* AlertFlowsService
			const flow = yield* createFlow("shadow")
			yield* minutes(7)
			state.tracesAggregateRows = errorRateRows(0)
			// The rule resolves its own incident by its hysteresis before the flow goes live.
			yield* minutes(4)
			yield* flows.update(
				orgId,
				userId,
				adminGrants,
				flow.id,
				new AlertFlowPatchRequest({ mode: "live" }),
			)
			yield* minutes(3)
			const after = yield* snapshot
			assert.deepStrictEqual(
				Arr.map(after.incidents, (incident) => incident.flowId),
				[null],
			)
			// Only the shadow run from before the switch: the recovered group started none.
			assert.strictEqual(after.runs.length, 1)
		}).pipe(Effect.provide(setup(state)))
	})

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

	it.effect("a shadow flow saved while its rule is already breaching watches that episode", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
			// The rule breaches and opens its own incident before any flow reads it.
			yield* minutes(4)
			assert.deepStrictEqual(
				Arr.map((yield* snapshot).incidents, (incident) => incident.flowId),
				[null],
			)
			yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({
					name: "Checkout, watched",
					mode: "shadow",
					graph: confirmGraph(rule.id, destination.id),
				}),
			)
			yield* minutes(5)
			const after = yield* snapshot
			assert.strictEqual(after.runs.length, 1)
			// The rule still alerts on its own: one incident, the rule's.
			assert.deepStrictEqual(
				Arr.map(after.incidents, (incident) => incident.flowId),
				[null],
			)
		}).pipe(Effect.provide(setup(state)))
	})

	it.effect("a shadow flow whose run cannot be written still lets the rule open its own incident", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* createFlow("shadow")
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`CREATE FUNCTION refuse_flow_runs() RETURNS trigger AS $$
					 BEGIN RAISE EXCEPTION 'flow run refused'; END $$ LANGUAGE plpgsql`,
				),
			)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`CREATE TRIGGER refuse_flow_runs BEFORE INSERT ON alert_flow_runs
					 FOR EACH ROW EXECUTE FUNCTION refuse_flow_runs()`,
				),
			)
			yield* minutes(4)
			const after = yield* snapshot
			assert.deepStrictEqual(after.runs, [])
			assert.deepStrictEqual(
				Arr.map(after.incidents, (incident) => incident.flowId),
				[null],
			)
		}).pipe(Effect.provide(Layer.merge(makeLayer(testDb, makeWarehouseStub(state)), testDb.layer)))
	})

	it.effect("closing an episode fenced to its start leaves a newer episode and its run alone", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const flow = yield* createFlow("live")
			yield* minutes(3)
			const before = yield* snapshot
			const since = before.states[0]?.signalSince ?? null
			if (since === null) return yield* Effect.die("expected an open episode")
			const ruleId = flow.ruleIds[0]
			if (ruleId === undefined) return yield* Effect.die("expected the flow's rule")
			const database = yield* Database
			const close = (fence: number) =>
				database.execute((db) =>
					closeSignalEpisode(
						db,
						{
							orgId,
							ruleId,
							groupKey: "__total__",
							severity: "critical",
							value: null,
							labels: {},
							nowMs: since + 10 * 60_000,
						},
						fence,
					),
				)
			// A probe that read an older episode closes nothing.
			yield* close(since - 60_000)
			assert.deepStrictEqual(yield* snapshot, before)
			yield* close(since)
			const after = yield* snapshot
			assert.isNull(after.states[0]?.signalSince ?? null)
			assert.deepStrictEqual(
				Arr.map(after.runs, (run) => run.nextWakeAt),
				[since + 10 * 60_000],
			)
		}).pipe(Effect.provide(setup(state)))
	})

	it.effect("a correlation across groups records the value of the group whose breach met it", () => {
		const state = { tracesAggregateRows: errorRateRows(0) }
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const runner = yield* AlertFlowRunner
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
			yield* runner.runTick
			const steps = yield* runSteps
			assert.deepStrictEqual(
				Arr.flatMap(steps, (step) => (step.nodeId === "route" ? [step.port] : [])),
				["slow"],
			)
		}).pipe(Effect.provide(setup(state)))
	})

	it.effect("flags that cannot be read leave a live flow and its incident as they are", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		const flag: AlertFlowsFlag = { value: true }
		return Effect.gen(function* () {
			const flow = yield* createFlow("live")
			yield* minutes(7)
			flag.value = null
			yield* minutes(3)
			const database = yield* Database
			const incidents = yield* database.execute((db) =>
				db.run(
					PG.from(AlertIncidents)
						.select("flowId", "status")
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			assert.deepStrictEqual(
				Arr.map(incidents, ({ flowId, status }) => ({ flowId, status })),
				[{ flowId: flow.id, status: "open" }],
			)
			assert.deepStrictEqual(
				Arr.map((yield* snapshot).runs, (run) => run.status),
				["incident_open"],
			)
		}).pipe(Effect.provide(setup(state, flag)))
	})

	it.effect(
		"one healthy check the rule's hysteresis still holds is handed over to a flow switched live",
		() => {
			const state = { tracesAggregateRows: errorRateRows(10) }
			return Effect.gen(function* () {
				const flows = yield* AlertFlowsService
				const flow = yield* createFlow("shadow")
				yield* minutes(7)
				// The first healthy check: the rule's incident stays open, waiting on a second.
				state.tracesAggregateRows = errorRateRows(0)
				yield* flows.update(
					orgId,
					userId,
					adminGrants,
					flow.id,
					new AlertFlowPatchRequest({ mode: "live" }),
				)
				yield* minutes(1)
				const database = yield* Database
				const incidents = yield* database.execute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select("flowId", "status")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				assert.deepStrictEqual(
					Arr.map(incidents, ({ flowId, status }) => ({ flowId, status })),
					[{ flowId: null, status: "resolved" }],
				)
				// The shadow run from the breach, and the live run the handover started.
				assert.strictEqual((yield* snapshot).runs.length, 2)
			}).pipe(Effect.provide(setup(state)))
		},
	)

	it.effect("a run given up on after repeated failures resolves the incident it opened", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			yield* createFlow("live")
			yield* minutes(7)
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.update(AlertFlowRuns)
						.set({ failures: 10, nextWakeAt: 0 })
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			yield* minutes(1)
			const incidents = yield* database.execute((db) =>
				db.run(
					PG.from(AlertIncidents)
						.select("flowId", "status")
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			assert.deepStrictEqual(
				Arr.map(incidents, (incident) => incident.status),
				["resolved"],
			)
		}).pipe(Effect.provide(setup(state)))
	})

	it.effect("a given-up run whose incident cannot close fails alone; the other runs still stop", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flows = yield* AlertFlowsService
			const runner = yield* AlertFlowRunner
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
			const result = yield* runner.runTick
			assert.deepStrictEqual(result, { claimed: 2, acted: 0, ended: 1, failed: 2 })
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
			const runner = yield* AlertFlowRunner
			yield* runner.runTick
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

	it.effect(
		"a tick whose run write fails after starting an investigation leaves the next tick polling it",
		() => {
			const state = { tracesAggregateRows: errorRateRows(10) }
			const testDb = createTestDb(trackedDbs)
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
						name: "Investigate",
						graph: decodeGraph({
							nodes: [
								{ id: "errors", kind: "signal", rule_id: rule.id },
								{ id: "inv", kind: "investigate", timeout_minutes: 30 },
								{ id: "stop", kind: "end", outcome: "suppressed" },
							],
							edges: [
								{ from: "errors", to: "inv" },
								{ from: "inv.diagnosis", to: "stop" },
								{ from: "inv.timeout", to: "stop" },
							],
						}),
					}),
				)
				// The first write that releases a run carrying an investigation fails, once.
				yield* Effect.promise(() => executeSql(testDb, "CREATE SEQUENCE run_write_refusals"))
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`CREATE FUNCTION refuse_run_write() RETURNS trigger AS $$
					 BEGIN
					   IF OLD.claimed_at IS NOT NULL AND NEW.claimed_at IS NULL
					      AND NEW.investigation_id IS NOT NULL
					      AND nextval('run_write_refusals') = 1 THEN
					     RAISE EXCEPTION 'run write refused';
					   END IF;
					   RETURN NEW;
					 END $$ LANGUAGE plpgsql`,
					),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`CREATE TRIGGER refuse_run_write BEFORE UPDATE ON alert_flow_runs
					 FOR EACH ROW EXECUTE FUNCTION refuse_run_write()`,
					),
				)
				yield* minutes(8)
				const database = yield* Database
				const investigations = yield* database.execute((db) =>
					db.run(
						PG.from(Investigations)
							.select("id")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				assert.strictEqual(investigations.length, 1)
			}).pipe(Effect.provide(Layer.merge(makeLayer(testDb, makeWarehouseStub(state)), testDb.layer)))
		},
	)
})

describe("alert flow act fencing (AlertFlowRun oracle)", () => {
	it.effect("an act from a tick whose claim lapsed queues nothing", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const flow = yield* createFlow("live")
			// Two rule ticks: the run exists, but no runner tick has claimed it yet.
			yield* Effect.forEach(
				Arr.range(1, 3),
				() => Effect.andThen(TestClock.adjust(Duration.minutes(1)), alerts.runSchedulerTick()),
				{ discard: true },
			)
			const database = yield* Database
			const runs = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRuns)
						.select("id", "attempt", "triggerRuleId")
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			const run = runs[0]
			if (run === undefined) return assert.fail("no run started")
			const stale = yield* Effect.flip(
				alerts.flowAct(
					{
						orgId,
						flowId: flow.id,
						flowName: flow.name,
						runId: run.id,
						nodeId: "tell",
						attempt: run.attempt + 5,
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
				),
			)
			assert.strictEqual(stale._tag, "@maple/http/errors/AlertPersistenceError")
			assert.deepStrictEqual((yield* snapshot).incidents, [])
		}).pipe(Effect.provide(setup(state)))
	})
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

describe("stopping and repeating flows (review findings)", () => {
	it.effect("disabling a flow resolves the incident it opened, and the rule pages on its own again", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const flows = yield* AlertFlowsService
			const flow = yield* createFlow("live")
			yield* minutes(7)
			assert.deepStrictEqual(
				Arr.map((yield* snapshot).incidents, (incident) => incident.flowId),
				[flow.id],
			)
			yield* flows.update(
				orgId,
				userId,
				adminGrants,
				flow.id,
				new AlertFlowPatchRequest({ enabled: false }),
			)
			yield* minutes(3)
			const database = yield* Database
			const incidents = yield* database.execute((db) =>
				db.run(
					PG.from(AlertIncidents)
						.select("flowId", "status")
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			// The flow's incident resolved; the rule, breaching still and routed no more, opened its own.
			assert.deepStrictEqual(
				Arr.map(incidents, (incident) => [
					incident.flowId === null ? "rule" : "flow",
					incident.status,
				]).sort(),
				[
					["flow", "resolved"],
					["rule", "open"],
				],
			)
			assert.deepStrictEqual(
				Arr.map((yield* snapshot).runs, (run) => run.status),
				["cancelled"],
			)
		}).pipe(Effect.provide(setup(state)))
	})

	it.effect("a run polling its open incident is never counted as failing", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			yield* createFlow("live")
			yield* minutes(40)
			const database = yield* Database
			const runs = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRuns)
						.select("status", "failures")
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			assert.deepStrictEqual(
				Arr.map(runs, (run) => [run.status, run.failures]),
				[["incident_open", 0]],
			)
		}).pipe(Effect.provide(setup(state)))
	})

	it.effect("two notify nodes to the same destination each send", () => {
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
					name: "Heads-up, then confirmed",
					graph: decodeGraph({
						nodes: [
							{ id: "errors", kind: "signal", rule_id: rule.id },
							{
								id: "heads_up",
								kind: "notify",
								destination_ids: [destination.id],
								severity: "warning",
							},
							{ id: "confirm", kind: "wait", minutes: 3, recheck: true },
							{
								id: "confirmed",
								kind: "notify",
								destination_ids: [destination.id],
								severity: "critical",
							},
						],
						edges: [
							{ from: "errors", to: "heads_up" },
							{ from: "heads_up", to: "confirm" },
							{ from: "confirm.holds", to: "confirmed" },
						],
					}),
				}),
			)
			yield* minutes(8)
			const database = yield* Database
			const deliveries = yield* database.execute((db) =>
				db.run(
					PG.from(AlertDeliveryEvents)
						.select("eventType")
						.where(($) => [$.orgId.eq(orgId), $.eventType.eq("trigger")]),
				),
			)
			assert.strictEqual(deliveries.length, 2)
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
							// Call 1 selects due runs; call 2 claims the run; call 3 loads facts inside `step`.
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
			interruptAfterClaim = true
			const exit = yield* Effect.exit(runner.runTick)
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

	it.effect("cancelRun resolves any open incident the run opened", () => {
		const state = { tracesAggregateRows: errorRateRows(10) }
		return Effect.gen(function* () {
			const flows = yield* AlertFlowsService
			const database = yield* Database
			yield* createFlow("live")
			yield* minutes(7)
			const runsBefore = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRuns)
						.select("id", "status")
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			assert.strictEqual(runsBefore.length, 1)
			const runBefore = runsBefore[0]
			assert.isDefined(runBefore)
			if (runBefore === undefined) return
			const runId = runBefore.id
			assert.strictEqual(runBefore.status, "incident_open")

			const cancelled = yield* flows.cancelRun(orgId, adminGrants, runId)
			assert.strictEqual(cancelled.status, "cancelled")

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
		}).pipe(Effect.provide(setup(state)))
	})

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
		"two sequential investigate nodes in one flow each create and await their own investigation",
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
						name: "Two investigations",
						graph: decodeGraph({
							nodes: [
								{ id: "errors", kind: "signal", rule_id: rule.id },
								{ id: "inv_a", kind: "investigate", timeout_minutes: 10 },
								{ id: "inv_b", kind: "investigate", timeout_minutes: 10 },
								{
									id: "tell",
									kind: "notify",
									destination_ids: [destination.id],
									severity: "critical",
								},
							],
							edges: [
								{ from: "errors", to: "inv_a" },
								{ from: "inv_a.diagnosis", to: "inv_b" },
								{ from: "inv_b.diagnosis", to: "tell" },
							],
						}),
					}),
				)
				// Start inv_a
				yield* minutes(3)
				const firstInvs = yield* database.execute((db) =>
					db.run(
						PG.from(Investigations)
							.select("id")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				assert.strictEqual(firstInvs.length, 1)
				const firstInv = firstInvs[0]
				assert.isDefined(firstInv)
				if (firstInv === undefined) return
				const invAId = firstInv.id
				yield* database.execute((db) =>
					db.run(
						PG.update(Investigations)
							.set({
								status: "diagnosed",
								confidence: "high",
								reportJson: new AiTriageResult({
									headline: "First investigation complete",
									summary: "First summary",
									suspectedCause: "First cause",
									affectedScope: "checkout",
									evidence: [],
									suggestedActions: [],
									confidence: "high",
								}),
							})
							.where(($) => [$.id.eq(invAId)]),
					),
				)
				// Next tick completes inv_a and starts inv_b
				yield* minutes(1)
				const secondInvs = yield* database.execute((db) =>
					db.run(
						PG.from(Investigations)
							.select("id")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				assert.strictEqual(secondInvs.length, 2)
				const invB = Arr.findFirst(secondInvs, (row) => row.id !== invAId)
				assert.isTrue(Option.isSome(invB))
				if (Option.isNone(invB)) return
				const invBId = invB.value.id
				yield* database.execute((db) =>
					db.run(
						PG.update(Investigations)
							.set({
								status: "diagnosed",
								confidence: "high",
								reportJson: new AiTriageResult({
									headline: "Second investigation complete",
									summary: "Second summary",
									suspectedCause: "Second cause",
									affectedScope: "checkout",
									evidence: [],
									suggestedActions: [],
									confidence: "high",
								}),
							})
							.where(($) => [$.id.eq(invBId)]),
					),
				)
				// Next tick completes inv_b and sends notify
				yield* minutes(1)
				const steps = Arr.map(yield* runSteps, (s) => [s.nodeId, s.port, s.outcome])
				assert.deepInclude(steps, ["inv_a", "diagnosis", "passed"])
				assert.deepInclude(steps, ["inv_b", "diagnosis", "passed"])
				assert.deepInclude(steps, ["tell", "out", "sent"])
			}).pipe(Effect.provide(setup(state, undefined, stubChatSessions())))
		},
	)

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

	it.effect(
		"resolves a live incident immediately on signal recovery even while a post-notify wait is still sleeping",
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
						name: "Notify then long wait",
						graph: decodeGraph({
							nodes: [
								{ id: "errors", kind: "signal", rule_id: rule.id },
								{
									id: "tell",
									kind: "notify",
									destination_ids: [destination.id],
									severity: "critical",
								},
								{ id: "hold", kind: "wait", minutes: 60, recheck: false },
								{ id: "done", kind: "end", outcome: "done" },
							],
							edges: [
								{ from: "errors", to: "tell" },
								{ from: "tell", to: "hold" },
								{ from: "hold", to: "done" },
							],
						}),
					}),
				)
				// Breach opens the incident and enters the 60m wait.
				yield* minutes(3)
				const openIncidents = yield* database.execute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select("status")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				assert.deepStrictEqual(
					Arr.map(openIncidents, (i) => i.status),
					["open"],
				)

				// Signal recovers at minute 5 (well before the 60m wait finishes): incident resolves promptly!
				state.tracesAggregateRows = errorRateRows(0)
				yield* minutes(4)
				const resolvedIncidents = yield* database.execute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select("status")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				assert.deepStrictEqual(
					Arr.map(resolvedIncidents, (i) => i.status),
					["resolved"],
				)
			}).pipe(Effect.provide(setup(state)))
		},
	)

	it.effect(
		"retries investigation admission after a transient DB failure instead of permanently memoizing refusal (F10)",
		() => {
			const state = { tracesAggregateRows: errorRateRows(10) }
			const testDb = createTestDb(trackedDbs)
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
						name: "Transient admit failure retry",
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
								{ from: "inv.diagnosis", to: "tell" },
							],
						}),
					}),
				)
				// Force the first `investigations` insert to fail with a transient DB error.
				// Use a Postgres sequence because `nextval` is non-transactional and survives rollback.
				yield* Effect.promise(() => executeSql(testDb, `CREATE SEQUENCE fail_inv_admit_once_seq`))
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`CREATE OR REPLACE FUNCTION fail_inv_admit_once_fn() RETURNS trigger AS $$
						BEGIN
							IF nextval('fail_inv_admit_once_seq') = 1 THEN
								RAISE EXCEPTION 'simulated transient investigation admission db blip';
							END IF;
							RETURN NEW;
						END;
						$$ LANGUAGE plpgsql`,
					),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`CREATE TRIGGER fail_inv_admit_once BEFORE INSERT ON investigations
						FOR EACH ROW EXECUTE FUNCTION fail_inv_admit_once_fn()`,
					),
				)

				// Tick 2 opens the breach & hits the transient DB blip; Tick 3 retries and admits cleanly!
				yield* minutes(2)
				const invAfterBlip = yield* database.execute((db) =>
					db.run(
						PG.from(Investigations)
							.select("id")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				assert.strictEqual(invAfterBlip.length, 0)
				const stepsAfterBlip = yield* runSteps
				assert.isFalse(Arr.some(stepsAfterBlip, (s) => s.nodeId === "inv" && s.port === "timeout"))

				// Next tick: retry succeeds and admits the investigation cleanly!
				yield* minutes(1)
				const invAfterRetry = yield* database.execute((db) =>
					db.run(
						PG.from(Investigations)
							.select("id", "status")
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				assert.strictEqual(invAfterRetry.length, 1)
				assert.strictEqual(invAfterRetry[0]?.status, "investigating")
			}).pipe(
				Effect.provide(
					Layer.merge(
						makeLayer(testDb, makeWarehouseStub(state), { chatSessions: stubChatSessions() }),
						testDb.layer,
					),
				),
			)
		},
	)

	it.effect(
		"retries investigation kickoff after a transient defect instead of permanently memoizing unavailable (F11)",
		() => {
			const state = { tracesAggregateRows: errorRateRows(10) }
			let sessionLookups = 0
			let turnsStarted = 0
			const flakySessions: ChatSessionsApi = {
				session: (sessionId) => {
					sessionLookups += 1
					if (sessionLookups === 1) {
						throw new Error("simulated transient ChatSessions stub defect")
					}
					return fakeChatSessions(() => ({
						beginTurn: async (input: { sessionId: string; messageId: string }) => {
							turnsStarted += 1
							return {
								cursor: 0,
								messageId: input.messageId,
								turnMessageId: input.messageId,
							}
						},
					})).session(sessionId)
				},
			}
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
						name: "Transient kickoff retry",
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
				// Tick 2: breach opens, admit succeeds, first kickoff hits transient defect -> NOT memoized as unavailable.
				yield* minutes(2)
				assert.strictEqual(sessionLookups, 1)
				assert.strictEqual(turnsStarted, 0)
				const stepsAfterBlip = yield* runSteps
				assert.isFalse(Arr.some(stepsAfterBlip, (s) => s.nodeId === "inv" && s.port === "timeout"))

				// Tick 3: kickoff retries and starts the autonomous turn cleanly!
				yield* minutes(1)
				assert.strictEqual(sessionLookups, 2)
				assert.strictEqual(turnsStarted, 1)
				const stepsAfterRetry = yield* runSteps
				assert.isFalse(Arr.some(stepsAfterRetry, (s) => s.nodeId === "inv" && s.port === "timeout"))
			}).pipe(Effect.provide(setup(state, undefined, flakySessions)))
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
