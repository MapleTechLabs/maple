import {
	AlertFlowGraph,
	AlertFlowUpsertRequest,
	type AlertDestinationId,
	type AlertRuleId,
} from "@maple/domain/http"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, Duration, Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertFlowRuns, AlertIncidents, AlertRuleStates } from "@maple/db/tables"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { AlertFlowsService } from "./AlertFlowsService"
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

const setup = (state: { tracesAggregateRows: ReadonlyArray<Record<string, unknown>> }) => {
	const testDb = createTestDb(trackedDbs)
	return Layer.merge(makeLayer(testDb, makeWarehouseStub(state)), testDb.layer)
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
				new AlertFlowUpsertRequest({ name: "Checkout", graph: graphFor(rule.id, destination.id) }),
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

			state.tracesAggregateRows = errorRateRows(0)
			yield* Effect.forEach(
				Arr.range(1, 3),
				() => Effect.andThen(TestClock.adjust(Duration.minutes(1)), alerts.runSchedulerTick()),
				{ discard: true },
			)
			const recovered = yield* snapshot
			assert.isNull(recovered.states[0]?.signalSince ?? null)
			assert.strictEqual(recovered.runs.length, 1)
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
