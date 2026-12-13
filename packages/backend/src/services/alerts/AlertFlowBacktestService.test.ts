import { afterEach, assert, describe, it } from "@effect/vitest"
import { DateTime, Array as Arr, Effect, Layer, Schema, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { AlertFlowGraph, type AlertDestinationId, type AlertRuleId } from "@maple/domain/http"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { AlertFlowBacktestService } from "./AlertFlowBacktestService"
import {
	alertServices,
	asOrgId,
	asUserId,
	createErrorRateRule,
	createWebhookDestination,
	DEFAULT_CLOCK_EPOCH_MS,
	makeLayer,
	makeWarehouseStubByContext,
} from "./alerts-service-test-support"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const orgId = asOrgId("org_flow_backtest")
const userId = asUserId("user_flow_backtest")
const decodeGraph = Schema.decodeUnknownSync(AlertFlowGraph)
const MIN = 60_000
const NOW = DEFAULT_CLOCK_EPOCH_MS + 10 * 86_400_000
/** When the outage starts: a day before now. */
const T0 = NOW - 86_400_000

const warehouseTime = (ms: number) =>
	Str.replace("Z", "")(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))

/** One check per minute from `startMin`: B breached, H healthy. */
const checks = (ruleId: string, startMin: number, statuses: string) =>
	Arr.map(Array.from(statuses), (code, index) => ({
		ruleId,
		groupKey: "checkout",
		timestamp: warehouseTime(T0 + (startMin + index) * MIN),
		status: code === "B" ? "breached" : "healthy",
		level: code === "B" ? "critical" : "",
		observedValue: code === "B" ? 12 : 1,
	}))

const deploy = (serviceName: string, atMs: number) => ({
	serviceName,
	environment: "production",
	commitSha: `sha_${serviceName}_${atMs}`,
	firstSeen: warehouseTime(atMs),
	spanCount: 100,
	errorCount: 0,
	p50LatencyMs: 1,
	p95LatencyMs: 2,
	p99LatencyMs: 3,
	apdexSatisfiedCount: 100,
	apdexToleratingCount: 0,
})

const graphFor = (errors: AlertRuleId, latency: AlertRuleId, destination: AlertDestinationId) =>
	decodeGraph({
		nodes: [
			{ id: "errors", kind: "signal", rule_id: errors },
			{ id: "latency", kind: "signal", rule_id: latency },
			{ id: "both", kind: "correlate", mode: "all", within_minutes: 10, match_groups_on: [] },
			{
				id: "gate",
				kind: "gate",
				conditions: [{ type: "deploy", service_name: "checkout", within_minutes: 15 }],
			},
			{ id: "confirm", kind: "wait", minutes: 3, recheck: true },
			{ id: "tell", kind: "notify", destination_ids: [destination], severity: "critical" },
		],
		edges: [
			{ from: "errors", to: "both" },
			{ from: "latency", to: "both" },
			{ from: "both.met", to: "gate" },
			{ from: "gate.pass", to: "confirm" },
			{ from: "confirm.holds", to: "tell" },
		],
	})

const layer = (deploys: ReadonlyArray<Record<string, unknown>>) => {
	const testDb = createTestDb(trackedDbs)
	const holder: RowsHolder = { rows: [] }
	const stub = makeWarehouseStubByContext({
		get alertFlowBacktestChecks() {
			return holder.rows
		},
		alertFlowBacktestDeploys: deploys,
	})
	return { layer: Layer.merge(makeLayer(testDb, stub), testDb.layer), holder }
}

type Rows = ReadonlyArray<Record<string, unknown>>
interface RowsHolder {
	rows: Rows
}
interface Ids {
	readonly errors: AlertRuleId
	readonly latency: AlertRuleId
	readonly destination: AlertDestinationId
}

const setup = (holder: RowsHolder, rows: (ids: Ids) => Rows) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(NOW)
		const alerts = yield* alertServices
		const destination = yield* createWebhookDestination(alerts, orgId, userId)
		const errors = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
		const latency = yield* createErrorRateRule(alerts, orgId, userId, destination.id, "Payments latency")
		const ids = { errors: errors.id, latency: latency.id, destination: destination.id }
		holder.rows = rows(ids)
		return { ids, backtest: yield* AlertFlowBacktestService }
	})

const outageRows = (ids: Ids) => [
	// Errors breach for 20 minutes, then recover; latency breaches from minute 2.
	...checks(ids.errors, 0, `${Str.repeat(20)("B")}HHH`),
	...checks(ids.latency, 2, Str.repeat(28)("B")),
]

describe("AlertFlowBacktestService", () => {
	it.effect(
		"replays the rules' checks through the flow: one correlated incident for two rule incidents",
		() => {
			const env = layer([deploy("checkout", NOW - 7 * 86_400_000 + MIN), deploy("cart", T0)])
			return Effect.gen(function* () {
				const { ids, backtest } = yield* setup(env.holder, outageRows)
				const result = yield* backtest.backtest(
					orgId,
					graphFor(ids.errors, ids.latency, ids.destination),
				)
				assert.strictEqual(result.days, 7)
				assert.strictEqual(result.runs, 1)
				assert.strictEqual(result.incidentsOpened, 1)
				assert.strictEqual(result.ruleIncidents, 2)
				assert.deepStrictEqual(
					Arr.map(result.edges, (edge) => [edge.from, edge.count]),
					[
						["errors", 1],
						["latency", 0],
						["both.met", 1],
						["gate.pass", 1],
						["confirm.holds", 1],
					],
				)
				assert.deepStrictEqual(result.stopped, [])
				assert.deepStrictEqual(result.notes, [])
			}).pipe(Effect.provide(env.layer))
		},
	)

	it.effect("a checkout deploy just before the outage suppresses the run at the gate", () => {
		const env = layer([deploy("checkout", T0 - 5 * MIN)])
		return Effect.gen(function* () {
			const { ids, backtest } = yield* setup(env.holder, outageRows)
			const result = yield* backtest.backtest(
				orgId,
				graphFor(ids.errors, ids.latency, ids.destination),
				3,
			)
			assert.strictEqual(result.days, 3)
			assert.strictEqual(result.incidentsOpened, 0)
			assert.deepStrictEqual(
				Arr.map(result.stopped, (stop) => [stop.nodeId, stop.port, stop.count]),
				[["gate", "suppressed", 1]],
			)
		}).pipe(Effect.provide(env.layer))
	})

	it.effect("a deploy read that hit its cap says the oldest deploys were not read", () => {
		// A full page of newer releases: the read cannot tell the gate what came before them.
		const env = layer(Arr.map(Arr.range(1, 500), (i) => deploy("cart", T0 + i * MIN)))
		return Effect.gen(function* () {
			const { ids, backtest } = yield* setup(env.holder, outageRows)
			const result = yield* backtest.backtest(
				orgId,
				graphFor(ids.errors, ids.latency, ids.destination),
				3,
			)
			assert.include(
				result.notes,
				"Read only the newest 500 deploys in the window, so deploy gates before them passed. Try fewer days.",
			)
		}).pipe(Effect.provide(env.layer))
	})

	it.effect("refuses a graph with problems, listing each with its node", () => {
		const env = layer([])
		return Effect.gen(function* () {
			const { ids, backtest } = yield* setup(env.holder, () => [])
			const graph = decodeGraph({
				nodes: [
					{ id: "errors", kind: "signal", rule_id: ids.errors },
					{ id: "tell", kind: "notify", destination_ids: [ids.destination], severity: "critical" },
					{ id: "orphan", kind: "wait", minutes: 3, recheck: false },
				],
				edges: [{ from: "errors", to: "tell" }],
			})
			const error = yield* Effect.flip(backtest.backtest(orgId, graph))
			assert.strictEqual(error._tag, "@maple/http/errors/AlertFlowInvalidError")
			if (error._tag === "@maple/http/errors/AlertFlowInvalidError")
				assert.deepStrictEqual(
					Arr.map(error.issues, (issue) => [issue.code, issue.node_id]),
					[["unreachable", "orphan"]],
				)
		}).pipe(Effect.provide(env.layer))
	})
})
