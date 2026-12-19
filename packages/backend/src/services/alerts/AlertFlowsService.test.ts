import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import {
	AlertFlowGraph,
	AlertFlowUpsertRequest,
	type AlertDestinationId,
	type AlertRuleId,
} from "@maple/domain/http"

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

describe("AlertFlowsService", () => {
	it.effect("creates a flow with its rules, a sentence summary and version 1, starting in shadow", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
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
			}).pipe(Effect.provide(layer()))

			// refuses a graph naming a rule another org owns, listing the node to fix
			yield* Effect.gen(function* () {
				const alerts = yield* alertServices
				const { destination, flows } = yield* setup
				const otherDestination = yield* createWebhookDestination(alerts, otherOrgId, userId)
				const foreignRule = yield* createErrorRateRule(
					alerts,
					otherOrgId,
					userId,
					otherDestination.id,
				)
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
			}).pipe(Effect.provide(layer()))

			// validate reports structure problems without saving
			yield* Effect.gen(function* () {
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
			}).pipe(Effect.provide(layer()))
		}),
	)

	it.effect(
		"deleting a flow takes the org's flow lock, as create and update do and writes need alerts:manage",
		() =>
			Effect.gen(function* () {
				{
					const testDb = createTestDb(trackedDbs)
					yield* Effect.gen(function* () {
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
							Layer.merge(
								makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: [] })),
								testDb.layer,
							),
						),
					)
				}

				yield* Effect.gen(function* () {
					const { rule, destination, flows } = yield* setup
					const error = yield* Effect.flip(
						flows.create(
							orgId,
							userId,
							memberGrants,
							new AlertFlowUpsertRequest({
								name: "Nope",
								graph: graphFor(rule.id, destination.id),
							}),
						),
					)
					assert.strictEqual(error._tag, "@maple/http/errors/AlertForbiddenError")
				}).pipe(Effect.provide(layer()))
			}),
	)
})
