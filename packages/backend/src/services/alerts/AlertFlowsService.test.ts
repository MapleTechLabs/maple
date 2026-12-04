import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import {
	AlertFlowGraph,
	AlertFlowPatchRequest,
	AlertFlowUpsertRequest,
	AlertFlowRunId,
	type AlertFlowId,
	type AlertDestinationId,
	type AlertRuleId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertFlowRuns, AlertFlowVersions, AlertRuleStates } from "@maple/db/tables"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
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
	memberGrants,
} from "./alerts-service-test-support"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const orgId = asOrgId("org_flows")
const otherOrgId = asOrgId("org_flows_other")
const userId = asUserId("user_flows")
const decodeGraph = Schema.decodeUnknownSync(AlertFlowGraph)

const layer = () => {
	const testDb = createTestDb(trackedDbs)
	return Layer.merge(makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: [] })), testDb.layer)
}

const graphFor = (
	ruleId: AlertRuleId,
	destinationId: AlertDestinationId,
	extra: { readonly waitMinutes?: number } = {},
) =>
	decodeGraph({
		nodes: [
			{ id: "errors", kind: "signal", rule_id: ruleId },
			{ id: "confirm", kind: "wait", minutes: extra.waitMinutes ?? 3, recheck: true },
			{ id: "tell", kind: "notify", destination_ids: [destinationId], severity: "critical" },
		],
		edges: [
			{ from: "errors", to: "confirm" },
			{ from: "confirm.holds", to: "tell" },
		],
	})

const setup = Effect.gen(function* () {
	const alerts = yield* alertServices
	const destination = yield* createWebhookDestination(alerts, orgId, userId)
	const rule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)
	return { rule, destination, flows: yield* AlertFlowsService }
})

const insertRun = (flowId: AlertFlowId, ruleId: AlertRuleId, id: string, startedAt = 0) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AlertFlowRuns).values({
					id: Schema.decodeSync(AlertFlowRunId)(id),
					orgId,
					flowId,
					version: 1,
					mode: "live",
					groupKey: "__total__",
					triggerRuleId: ruleId,
					triggerNodeId: "errors",
					status: "running",
					tokensJson: {
						tokens: [{ nodeId: "confirm", enteredAtMs: 0, wakeAtMs: 180_000 }],
						visited: ["errors"],
					},
					contextJson: {},
					incidentId: null,
					investigationId: null,
					nextWakeAt: 180_000,
					claimedAt: null,
					attempt: 0,
					acted: false,
					startedAt,
					endedAt: null,
					updatedAt: 0,
				}),
			),
		)
		return Schema.decodeSync(AlertFlowRunId)(id)
	})

const signalSinceOf = (ruleId: AlertRuleId) =>
	Effect.gen(function* () {
		const database = yield* Database
		const rows = yield* database.execute((db) =>
			db.run(
				PG.from(AlertRuleStates)
					.select("signalSince")
					.where(($) => [$.ruleId.eq(ruleId)]),
			),
		)
		return Arr.map(rows, (row) => row.signalSince)
	})

const openEpisode = (ruleId: AlertRuleId) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AlertRuleStates).values({
					orgId,
					ruleId,
					groupKey: "__total__",
					consecutiveBreaches: 3,
					consecutiveHealthy: 0,
					historyJson: null,
					lastStatus: "breached",
					lastValue: 10,
					lastSampleCount: 200,
					lastEvaluatedAt: 0,
					lastError: null,
					lastErrorKind: null,
					signalSince: 60_000,
					signalSeverity: "critical",
					updatedAt: 0,
				}),
			),
		)
	})

describe("AlertFlowsService", () => {
	it.effect("creates a flow with its rules, a sentence summary and version 1, starting in shadow", () =>
		Effect.gen(function* () {
			const { rule, destination, flows } = yield* setup
			const flow = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({ name: "Checkout", graph: graphFor(rule.id, destination.id) }),
			)
			assert.strictEqual(flow.version, 1)
			assert.strictEqual(flow.mode, "shadow")
			assert.deepStrictEqual(flow.ruleIds, [rule.id])
			assert.strictEqual(
				flow.summary,
				Arr.join(
					[
						"errors: Checkout error rate breaches",
						"  confirm: wait 3m and recheck",
						"    [holds] tell: notify Primary webhook at critical",
					],
					"\n",
				),
			)
			const listed = yield* flows.list(orgId)
			assert.deepStrictEqual(
				Arr.map(listed, (f) => f.id),
				[flow.id],
			)
			assert.deepStrictEqual(yield* flows.list(otherOrgId), [])
		}).pipe(Effect.provide(layer())),
	)

	it.effect("refuses a graph naming a rule another org owns, listing the node to fix", () =>
		Effect.gen(function* () {
			const alerts = yield* alertServices
			const { destination, flows } = yield* setup
			const otherDestination = yield* createWebhookDestination(alerts, otherOrgId, userId)
			const foreignRule = yield* createErrorRateRule(alerts, otherOrgId, userId, otherDestination.id)
			const error = yield* Effect.flip(
				flows.create(
					orgId,
					userId,
					adminGrants,
					new AlertFlowUpsertRequest({
						name: "Stolen",
						graph: graphFor(foreignRule.id, destination.id),
					}),
				),
			)
			assert.strictEqual(error._tag, "@maple/http/errors/AlertFlowInvalidError")
			if (error._tag === "@maple/http/errors/AlertFlowInvalidError")
				assert.deepStrictEqual(
					Arr.map(error.issues, (i) => [i.code, i.node_id]),
					[["unknown_rule", "errors"]],
				)
		}).pipe(Effect.provide(layer())),
	)

	it.effect("validate reports structure problems without saving", () =>
		Effect.gen(function* () {
			const { rule, flows } = yield* setup
			const result = yield* flows.validate(
				orgId,
				decodeGraph({
					nodes: [
						{ id: "errors", kind: "signal", rule_id: rule.id },
						{ id: "a", kind: "wait", minutes: 1, recheck: false },
						{ id: "b", kind: "wait", minutes: 1, recheck: false },
					],
					edges: [
						{ from: "errors", to: "a" },
						{ from: "a", to: "b" },
						{ from: "b", to: "a" },
					],
				}),
			)
			assert.isFalse(result.valid)
			assert.include(
				Arr.map(result.issues, (i) => i.code),
				"cycle",
			)
			assert.deepStrictEqual(yield* flows.list(orgId), [])
		}).pipe(Effect.provide(layer())),
	)

	it.effect("a graph change bumps the version and keeps the old one for runs under way", () =>
		Effect.gen(function* () {
			const { rule, destination, flows } = yield* setup
			const flow = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({ name: "Checkout", graph: graphFor(rule.id, destination.id) }),
			)
			const renamed = yield* flows.update(
				orgId,
				userId,
				adminGrants,
				flow.id,
				new AlertFlowPatchRequest({ name: "Renamed" }),
			)
			assert.strictEqual(renamed.version, 1)
			const changed = yield* flows.update(
				orgId,
				userId,
				adminGrants,
				flow.id,
				new AlertFlowPatchRequest({ graph: graphFor(rule.id, destination.id, { waitMinutes: 10 }) }),
			)
			assert.strictEqual(changed.version, 2)
			const database = yield* Database
			const versions = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowVersions)
						.select(($) => ({ version: $.version }))
						.where(($) => [$.flowId.eq(flow.id)])
						.orderBy(["version", "asc"]),
				),
			)
			assert.deepStrictEqual(
				Arr.map(versions, (v) => v.version),
				[1, 2],
			)
		}).pipe(Effect.provide(layer())),
	)

	it.effect("disabling a flow wakes its runs for the runner and fences out a tick holding one", () =>
		Effect.gen(function* () {
			const { rule, destination, flows } = yield* setup
			const flow = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({ name: "Checkout", graph: graphFor(rule.id, destination.id) }),
			)
			const database = yield* Database
			const runId = "0199b000-0000-7000-8000-000000000001"
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(AlertFlowRuns).values({
						id: Schema.decodeSync(AlertFlowRunId)(runId),
						orgId,
						flowId: flow.id,
						version: 1,
						mode: "live",
						groupKey: "__total__",
						triggerRuleId: rule.id,
						triggerNodeId: "errors",
						status: "running",
						tokensJson: {
							tokens: [{ nodeId: "confirm", enteredAtMs: 0, wakeAtMs: 180_000 }],
							visited: ["errors"],
						},
						contextJson: {},
						incidentId: null,
						investigationId: null,
						nextWakeAt: 180_000,
						claimedAt: null,
						attempt: 0,
						acted: false,
						startedAt: 0,
						endedAt: null,
						updatedAt: 0,
					}),
				),
			)
			yield* flows.update(
				orgId,
				userId,
				adminGrants,
				flow.id,
				new AlertFlowPatchRequest({ enabled: false }),
			)
			const runs = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRuns)
						.select("attempt", "nextWakeAt")
						.where(($) => [$.flowId.eq(flow.id)]),
				),
			)
			// Woken now (the test clock's epoch), and claimed under attempt 0 no more.
			assert.deepStrictEqual(
				Arr.map(runs, (r) => r.attempt),
				[1],
			)
			assert.isTrue((runs[0]?.nextWakeAt ?? Number.POSITIVE_INFINITY) < 180_000)
		}).pipe(Effect.provide(layer())),
	)

	it.effect("a shadow flow whose rule was deleted cannot be switched live", () =>
		Effect.gen(function* () {
			const alerts = yield* alertServices
			const { rule, destination, flows } = yield* setup
			const flow = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({ name: "Checkout", graph: graphFor(rule.id, destination.id) }),
			)
			assert.strictEqual(flow.mode, "shadow")
			yield* alerts.deleteRule(orgId, adminGrants, rule.id)
			const promoted = yield* Effect.flip(
				flows.update(
					orgId,
					userId,
					adminGrants,
					flow.id,
					new AlertFlowPatchRequest({ mode: "live" }),
				),
			)
			assert.strictEqual(promoted._tag, "@maple/http/errors/AlertFlowInvalidError")
		}).pipe(Effect.provide(layer())),
	)

	it.effect("a flow whose rule was deleted can still be renamed and disabled, not re-enabled", () =>
		Effect.gen(function* () {
			const alerts = yield* alertServices
			const { rule, destination, flows } = yield* setup
			const flow = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({ name: "Checkout", graph: graphFor(rule.id, destination.id) }),
			)
			yield* alerts.deleteRule(orgId, adminGrants, rule.id)
			const disabled = yield* flows.update(
				orgId,
				userId,
				adminGrants,
				flow.id,
				new AlertFlowPatchRequest({ name: "Checkout (old)", enabled: false }),
			)
			assert.isFalse(disabled.enabled)
			const reenabled = yield* Effect.flip(
				flows.update(
					orgId,
					userId,
					adminGrants,
					flow.id,
					new AlertFlowPatchRequest({ enabled: true }),
				),
			)
			assert.strictEqual(reenabled._tag, "@maple/http/errors/AlertFlowInvalidError")
		}).pipe(Effect.provide(layer())),
	)

	it.effect("cancelling a run stops it where it is and fences out a tick holding it", () =>
		Effect.gen(function* () {
			const { rule, destination, flows } = yield* setup
			const flow = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({ name: "Checkout", graph: graphFor(rule.id, destination.id) }),
			)
			const runId = yield* insertRun(flow.id, rule.id, "0199b000-0000-7000-8000-000000000002")
			const cancelled = yield* flows.cancelRun(orgId, adminGrants, runId)
			assert.strictEqual(cancelled.status, "cancelled")
			const database = yield* Database
			const [row] = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRuns)
						.select("attempt", "nextWakeAt")
						.where(($) => [$.id.eq(runId)]),
				),
			)
			assert.deepStrictEqual(row, { attempt: 1, nextWakeAt: null })
		}).pipe(Effect.provide(layer())),
	)

	it.effect("lists a flow's runs newest first, a page at a time", () =>
		Effect.gen(function* () {
			const { rule, destination, flows } = yield* setup
			const flow = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({ name: "Checkout", graph: graphFor(rule.id, destination.id) }),
			)
			// One active run per group: each ends before the next starts. The lowest id started last;
			// the other two tie on startedAt, so the id breaks the tie.
			const ids = yield* Effect.forEach(
				[
					["1", 120_000],
					["2", 0],
					["3", 0],
				] as const,
				([n, startedAt]) =>
					insertRun(flow.id, rule.id, `0199b000-0000-7000-8000-00000000001${n}`, startedAt).pipe(
						Effect.tap((id) => flows.cancelRun(orgId, adminGrants, id)),
					),
			)
			const first = yield* flows.listRuns(orgId, flow.id, { limit: 2, offset: 0 })
			const second = yield* flows.listRuns(orgId, flow.id, { limit: 2, offset: 2 })
			assert.deepStrictEqual(
				Arr.map(first, (run) => run.id),
				[ids[0], ids[2]],
			)
			assert.deepStrictEqual(
				Arr.map(second, (run) => run.id),
				[ids[1]],
			)
			// The flow list carries each flow's latest run, read once for the whole list.
			const [listed] = yield* flows.list(orgId)
			assert.deepStrictEqual(
				{ id: listed?.lastRun?.id, status: listed?.lastRun?.status },
				{ id: ids[0], status: "cancelled" },
			)
			const missing = yield* Effect.flip(flows.listRuns(otherOrgId, flow.id, { limit: 2, offset: 0 }))
			assert.strictEqual(missing._tag, "@maple/http/errors/AlertFlowNotFoundError")
		}).pipe(Effect.provide(layer())),
	)

	it.effect("deleting a flow wakes its runs, removes its versions, and releases its rules", () =>
		Effect.gen(function* () {
			const { rule, destination, flows } = yield* setup
			const flow = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({ name: "Checkout", graph: graphFor(rule.id, destination.id) }),
			)
			const runId = yield* insertRun(flow.id, rule.id, "0199b000-0000-7000-8000-000000000003")
			yield* openEpisode(rule.id)
			yield* flows.delete(orgId, adminGrants, flow.id)
			const database = yield* Database
			const [run] = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRuns)
						.select("attempt", "status")
						.where(($) => [$.id.eq(runId)]),
				),
			)
			// The runner stops it: it resolves what the run opened, then cancels it.
			assert.deepStrictEqual(run, { attempt: 1, status: "running" })
			const versions = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowVersions)
						.select("version")
						.where(($) => [$.flowId.eq(flow.id)]),
				),
			)
			assert.deepStrictEqual(versions, [])
			assert.deepStrictEqual(yield* signalSinceOf(rule.id), [null])
		}).pipe(Effect.provide(layer())),
	)

	it.effect("a rule another enabled flow still reads keeps its episode when one flow lets go", () =>
		Effect.gen(function* () {
			const { rule, destination, flows } = yield* setup
			const first = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({ name: "First", graph: graphFor(rule.id, destination.id) }),
			)
			yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({ name: "Second", graph: graphFor(rule.id, destination.id) }),
			)
			yield* openEpisode(rule.id)
			yield* flows.update(
				orgId,
				userId,
				adminGrants,
				first.id,
				new AlertFlowPatchRequest({ enabled: false }),
			)
			assert.deepStrictEqual(yield* signalSinceOf(rule.id), [60_000])
		}).pipe(Effect.provide(layer())),
	)

	it.effect(
		"a cancel that loses to a tick every time says so instead of answering with a running run",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const { rule, destination, flows } = yield* setup
				const flow = yield* flows.create(
					orgId,
					userId,
					adminGrants,
					new AlertFlowUpsertRequest({
						name: "Checkout",
						graph: graphFor(rule.id, destination.id),
					}),
				)
				const runId = yield* insertRun(flow.id, rule.id, "0199b000-0000-7000-8000-000000000009")
				// Every fenced write matches nothing, as when a tick claims the run between read and write.
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`CREATE FUNCTION skip_run_updates() RETURNS trigger AS $$
					 BEGIN RETURN NULL; END $$ LANGUAGE plpgsql`,
					),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`CREATE TRIGGER skip_run_updates BEFORE UPDATE ON alert_flow_runs
					 FOR EACH ROW EXECUTE FUNCTION skip_run_updates()`,
					),
				)
				const refused = yield* Effect.flip(flows.cancelRun(orgId, adminGrants, runId))
				assert.strictEqual(refused._tag, "@maple/http/errors/AlertPersistenceError")
			}).pipe(
				Effect.provide(
					Layer.merge(
						makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: [] })),
						testDb.layer,
					),
				),
			)
		},
	)

	it.effect("deleting a flow takes the org's flow lock, as create and update do", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const { rule, destination, flows } = yield* setup
			const flow = yield* flows.create(
				orgId,
				userId,
				adminGrants,
				new AlertFlowUpsertRequest({ name: "Checkout", graph: graphFor(rule.id, destination.id) }),
			)
			// PGlite runs one transaction at a time, so the race itself cannot happen here: the delete
			// must hold the org lock, which serializes it against other flow writes on real Postgres.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`CREATE FUNCTION require_org_lock() RETURNS trigger AS $$
					 BEGIN
					   IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory'
					                  AND pid = pg_backend_pid() AND granted) THEN
					     RAISE EXCEPTION 'flow delete without the org lock';
					   END IF;
					   RETURN OLD;
					 END $$ LANGUAGE plpgsql`,
				),
			)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`CREATE TRIGGER require_org_lock BEFORE DELETE ON alert_flows
					 FOR EACH ROW EXECUTE FUNCTION require_org_lock()`,
				),
			)
			yield* flows.delete(orgId, adminGrants, flow.id)
			assert.deepStrictEqual(yield* flows.list(orgId), [])
		}).pipe(
			Effect.provide(
				Layer.merge(makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: [] })), testDb.layer),
			),
		)
	})

	it.effect("writes need alerts:manage", () =>
		Effect.gen(function* () {
			const { rule, destination, flows } = yield* setup
			const error = yield* Effect.flip(
				flows.create(
					orgId,
					userId,
					memberGrants,
					new AlertFlowUpsertRequest({ name: "Nope", graph: graphFor(rule.id, destination.id) }),
				),
			)
			assert.strictEqual(error._tag, "@maple/http/errors/AlertForbiddenError")
		}).pipe(Effect.provide(layer())),
	)
})
