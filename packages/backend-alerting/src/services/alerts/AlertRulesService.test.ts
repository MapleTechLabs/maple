import * as Policy from "@maple/domain/policy"
import { afterEach, assert, it } from "@effect/vitest"
import {
	AlertDestinationId,
	AlertRuleId,
	AlertRuleUpsertRequest,
	OrgId,
	RoleName,
	UserId,
} from "@maple/domain/http"
import { Effect, Layer, Schema, Array as Arr } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { msToDate } from "@maple/backend-platform/time"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend-testing/test-pglite"
import { AlertRuntime, type AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import { AlertRulesService, makeAlertRulePersistence } from "./AlertRulesService"

// Compile-time guard: warehouse/query-engine, Env, delivery, scheduler, and
// incident capabilities cannot enter this layer without failing the assignment.
const ruleRequirements: Layer.Layer<AlertRulesService, never, Database> = AlertRulesService.layer

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
const asRoleName = Schema.decodeUnknownSync(RoleName)
const asDestinationId = Schema.decodeUnknownSync(AlertDestinationId)
const asRuleId = Schema.decodeUnknownSync(AlertRuleId)

const ORG = asOrgId("org_alert_rules_service")
const OTHER_ORG = asOrgId("org_alert_rules_service_other")
const USER = asUserId("user_alert_rules_service")
const DESTINATION = asDestinationId("00000000-0000-4000-8000-000000000021")
const RULE = asRuleId("00000000-0000-4000-8000-000000000022")
const ADMIN_ROLES = Policy.grantsOf([asRoleName("org:admin")])
const MEMBER_ROLES = Policy.grantsOf([asRoleName("org:member")])
const NOW = Date.parse("2026-08-11T12:00:00.000Z")

const createdDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(createdDbs))

const runtime: AlertRuntimeApi = {
	now: Effect.succeed(NOW),
	makeUuid: () => RULE,
	deliveryTimeoutMs: () => 15_000,
	schedulerTickBudgetMs: () => 25_000,
	schedulerEvalTimeoutMs: () => 15_000,
	schedulerSpreadMs: () => 0,
}

const makeLayer = (testDb: TestDb) =>
	ruleRequirements.pipe(Layer.provide(Layer.mergeAll(testDb.layer, Layer.succeed(AlertRuntime, runtime))))

const seedDestination = (testDb: TestDb) =>
	executeSql(
		testDb,
		`INSERT INTO alert_destinations
		   (id, org_id, name, type, enabled, config_json, secret_ciphertext, secret_iv, secret_tag,
		    created_at, updated_at, created_by, updated_by)
		 VALUES ($1, $2, 'Primary webhook', 'webhook', true, '{}'::jsonb, '', '', '',
		         $3, $3, $4, $4)`,
		[DESTINATION, ORG, msToDate(NOW), USER],
	)

const request = new AlertRuleUpsertRequest({
	name: "Checkout error rate",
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
	destinationIds: [DESTINATION],
})

it.effect("AlertRulesService", () =>
	Effect.gen(function* () {
		{
			// creates, lists, and deletes rules without the evaluator graph
			const testDb = createTestDb(createdDbs)
			yield* Effect.gen(function* () {
				yield* Effect.promise(() => seedDestination(testDb))
				const rules = yield* AlertRulesService

				const forbidden = yield* Effect.flip(rules.createRule(ORG, USER, MEMBER_ROLES, request))
				assert.strictEqual(forbidden._tag, "@maple/http/errors/AlertForbiddenError")

				const created = yield* rules.createRule(ORG, USER, ADMIN_ROLES, request)
				assert.strictEqual(created.id, RULE)
				assert.strictEqual(created.createdAt, "2026-08-11T12:00:00.000Z")
				assert.deepStrictEqual(created.serviceNames, ["checkout"])

				const listed = yield* rules.listRules(ORG)
				assert.deepStrictEqual(
					Arr.map(listed.rules, (rule) => rule.id),
					[RULE],
				)
				assert.deepStrictEqual((yield* rules.listRules(OTHER_ORG)).rules, [])

				const wrongOrg = yield* Effect.flip(rules.deleteRule(OTHER_ORG, ADMIN_ROLES, RULE))
				assert.strictEqual(wrongOrg._tag, "@maple/http/errors/AlertRuleNotFoundError")

				const deleted = yield* rules.deleteRule(ORG, ADMIN_ROLES, RULE)
				assert.strictEqual(deleted.id, RULE)
				assert.deepStrictEqual((yield* rules.listRules(ORG)).rules, [])
			}).pipe(Effect.provide(makeLayer(testDb)))
		}
		{
			// refuses a name another rule has, instead of failing at the database
			const testDb = createTestDb(createdDbs)
			yield* Effect.gen(function* () {
				yield* Effect.promise(() => seedDestination(testDb))
				yield* (yield* AlertRulesService).createRule(ORG, USER, ADMIN_ROLES, request)
				const { upsertRuleRow } = makeAlertRulePersistence({
					database: yield* Database,
					runtime: yield* AlertRuntime,
				})
				yield* upsertRuleRow(ORG, USER, RULE, request)

				const second = makeAlertRulePersistence({
					database: yield* Database,
					runtime: { ...runtime, makeUuid: () => "00000000-0000-4000-8000-000000000023" },
				})
				const error = yield* Effect.flip(second.createRule(ORG, USER, ADMIN_ROLES, request))
				assert.strictEqual(error._tag, "@maple/http/errors/AlertValidationError")
				assert.include(error.message, "already an alert rule named")
			}).pipe(Effect.provide([makeLayer(testDb), testDb.layer, Layer.succeed(AlertRuntime, runtime)]))
		}
		{
			// rejects destination ids that do not belong to the organization
			const testDb = createTestDb(createdDbs)
			yield* Effect.gen(function* () {
				yield* Effect.promise(() => seedDestination(testDb))
				const rules = yield* AlertRulesService
				const unknown = asDestinationId("00000000-0000-4000-8000-000000000099")
				const error = yield* Effect.flip(
					rules.createRule(
						ORG,
						USER,
						ADMIN_ROLES,
						new AlertRuleUpsertRequest({ ...request, destinationIds: [unknown] }),
					),
				)
				assert.deepInclude(error, {
					_tag: "@maple/http/errors/AlertRuleDestinationNotFoundError",
					destinationId: unknown,
				})
			}).pipe(Effect.provide(makeLayer(testDb)))
		}
		{
			// concurrent delete during upsertRuleRow returns AlertRuleNotFoundError before afterCommit,
			// and updates enforce strictly monotonic updatedAt even if clock does not advance
			const testDb = createTestDb(createdDbs)
			yield* Effect.gen(function* () {
				yield* Effect.promise(() => seedDestination(testDb))
				const database = yield* Database
				const persistence = makeAlertRulePersistence({ database, runtime })

				const created = yield* persistence.createRule(ORG, USER, ADMIN_ROLES, request)
				const createdUpdatedAt = Date.parse(created.updatedAt)
				assert.strictEqual(createdUpdatedAt, NOW)

				// Same clock timestamp (or clock skew backward): updatedAt must still strictly advance.
				const updated = yield* persistence.upsertRuleRow(
					ORG,
					USER,
					RULE,
					new AlertRuleUpsertRequest({ ...request, name: "Checkout error rate v2" }),
				)
				assert.strictEqual(Date.parse(updated.document.updatedAt), NOW + 1)

				// Delete the rule concurrently before upsertRuleRow writes: must fail with
				// AlertRuleNotFoundError (404) and must NOT invoke afterCommit.
				yield* persistence.deleteRule(ORG, ADMIN_ROLES, RULE)
				let afterCommitCalled = false
				const error = yield* Effect.flip(
					persistence.upsertRuleRow(
						ORG,
						USER,
						RULE,
						new AlertRuleUpsertRequest({ ...request, name: "Ghost edit" }),
						() =>
							Effect.sync(() => {
								afterCommitCalled = true
							}),
					),
				)
				assert.strictEqual(error._tag, "@maple/http/errors/AlertRuleNotFoundError")
				assert.isFalse(afterCommitCalled)
			}).pipe(Effect.provide(testDb.layer))
		}
	}),
)
