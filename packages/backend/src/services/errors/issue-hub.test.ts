import { afterEach, assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Option, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { OrgId } from "@maple/domain/http"
import { AlertIncidentId, AlertRuleId, ErrorIssueId } from "@maple/primitives"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertIncidents, ErrorIssueEvents, ErrorIssues } from "@maple/db/tables"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { Env } from "@maple/backend/platform/Env"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { alertIssueFingerprint, upsertAlertIssue } from "./issue-hub"

const createdDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(createdDbs))

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3474",
			MCP_PORT: "3475",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

const makeLayer = () => {
	const testDb = createTestDb(createdDbs)
	return testDb.layer.pipe(Layer.provideMerge(Env.layer), Layer.provide(testConfig()))
}

const asOrgId = Schema.decodeUnknownSync(OrgId)
const ORG = asOrgId("org_issue_hub_test")

// Rule/incident ids are UUID-branded end to end, so fixtures must be real UUIDs.
const RULE_1 = Schema.decodeSync(AlertRuleId)("11111111-1111-4111-8111-111111111111")
const INCIDENT_1 = Schema.decodeSync(AlertIncidentId)("22222222-2222-4222-8222-222222222222")
const INCIDENT_2 = Schema.decodeSync(AlertIncidentId)("33333333-3333-4333-8333-333333333333")

// Single time base for the whole file: seeded rows, upsert input timestamps,
// and the service's own Clock reads (via TestClock.setTime) all derive from T0
// instead of mixing literal epochs with wall-clock time.
const T0 = 1_750_000_000_000

const baseInput = (overrides: Partial<Parameters<typeof upsertAlertIssue>[0]> = {}) => ({
	orgId: ORG,
	ruleId: RULE_1,
	ruleName: "High p95 latency",
	groupKey: "checkout",
	signalType: "p95_latency",
	severity: "warning" as const,
	comparator: "gte",
	threshold: 800,
	thresholdUpper: null,
	windowMinutes: 5,
	observedValue: 1240,
	sampleCount: 412,
	incidentId: INCIDENT_1,
	serviceName: "checkout",
	timestamp: T0,
	internalServiceToken: Option.none(),
	...overrides,
})

const loadIssue = Effect.gen(function* () {
	const database = yield* Database
	const rows = yield* database.execute((db) =>
		db.run(
			PG.from(ErrorIssues)
				.select()
				.where(($) => [
					$.orgId.eq(ORG),
					$.fingerprintHash.eq(alertIssueFingerprint(RULE_1, "checkout")),
				]),
		),
	)
	return rows
})

describe("upsertAlertIssue", () => {
	it.effect("creates an alert-kind issue with detector severity and links the incident", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(AlertIncidents).values({
						id: INCIDENT_1,
						orgId: ORG,
						ruleId: RULE_1,
						incidentKey: INCIDENT_1,
						ruleName: "High p95 latency",
						groupKey: "checkout",
						signalType: "p95_latency",
						severity: "warning",
						status: "open",
						comparator: "gte",
						threshold: 800,
						firstTriggeredAt: T0,
						lastTriggeredAt: T0,
						dedupeKey: `${ORG}:${RULE_1}:checkout`,
						createdAt: T0,
						updatedAt: T0,
					}),
				),
			)

			const result = yield* upsertAlertIssue(baseInput())
			assert.strictEqual(result.action, "created")
			assert.isNotNull(result.issueId)
			assert.strictEqual(result.triage?.issueId, result.issueId)

			const issues = yield* loadIssue
			assert.lengthOf(issues, 1)
			const issue = issues[0]
			assert.isDefined(issue)
			assert.strictEqual(issue.kind, "alert")
			assert.strictEqual(issue.workflowState, "triage")
			assert.strictEqual(issue.severity, "medium")
			assert.strictEqual(issue.severitySource, "detector")
			assert.strictEqual(issue.exceptionType, "High p95 latency")
			assert.strictEqual(issue.serviceName, "checkout")
			assert.deepStrictEqual(issue.sourceRefJson, {
				ruleId: RULE_1,
				groupKey: "checkout",
				signalType: "p95_latency",
				latestIncidentId: INCIDENT_1,
			})

			const incidents = yield* database.execute((db) =>
				db.run(
					PG.from(AlertIncidents)
						.select()
						.where(($) => [$.id.eq(INCIDENT_1)]),
				),
			)
			assert.strictEqual(incidents[0]?.errorIssueId, issue.id)

			const events = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select()
						.where(($) => [$.issueId.eq(issue.id)]),
				),
			)
			assert.lengthOf(events, 1)
			assert.strictEqual(events[0]?.type, "created")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("re-fires refresh the same issue instead of creating a new one", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const first = yield* upsertAlertIssue(baseInput())
			const second = yield* upsertAlertIssue(
				baseInput({ incidentId: INCIDENT_2, timestamp: T0 + 100_000 }),
			)
			assert.strictEqual(second.action, "refreshed")
			assert.strictEqual(second.issueId, first.issueId)

			const issues = yield* loadIssue
			assert.lengthOf(issues, 1)
			assert.strictEqual(issues[0]?.occurrenceCount, 2)
			assert.deepStrictEqual(issues[0]?.sourceRefJson, {
				ruleId: RULE_1,
				groupKey: "checkout",
				signalType: "p95_latency",
				latestIncidentId: INCIDENT_2,
			})
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("does not clobber an existing severity on re-fire", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const database = yield* Database
			const first = yield* upsertAlertIssue(baseInput())
			yield* database.execute((db) =>
				db.run(
					PG.update(ErrorIssues)
						.set({ severity: "low", severitySource: "manual" })
						.where(($) => [$.id.eq(first.issueId!)]),
				),
			)

			yield* upsertAlertIssue(
				baseInput({ incidentId: INCIDENT_2, severity: "critical", timestamp: T0 + 100_000 }),
			)

			const issues = yield* loadIssue
			assert.strictEqual(issues[0]?.severity, "low")
			assert.strictEqual(issues[0]?.severitySource, "manual")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("backfills the detector severity on re-fire when severity was cleared", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const database = yield* Database
			const first = yield* upsertAlertIssue(baseInput())
			// Simulate a triager clearing the severity back to "untriaged".
			yield* database.execute((db) =>
				db.run(
					PG.update(ErrorIssues)
						.set({ severity: null, severitySource: null })
						.where(($) => [$.id.eq(first.issueId!)]),
				),
			)

			const second = yield* upsertAlertIssue(
				baseInput({ incidentId: INCIDENT_2, severity: "critical", timestamp: T0 + 100_000 }),
			)
			assert.strictEqual(second.action, "refreshed")

			const issues = yield* loadIssue
			assert.strictEqual(issues[0]?.severity, "critical")
			assert.strictEqual(issues[0]?.severitySource, "detector")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("reopens a done issue as regressed with regression events", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const database = yield* Database
			const first = yield* upsertAlertIssue(baseInput())
			yield* database.execute((db) =>
				db.run(
					PG.update(ErrorIssues)
						.set({ workflowState: "done", resolvedAt: T0 + 50_000 })
						.where(($) => [$.id.eq(first.issueId!)]),
				),
			)

			const second = yield* upsertAlertIssue(
				baseInput({ incidentId: INCIDENT_2, timestamp: T0 + 100_000 }),
			)
			assert.strictEqual(second.action, "reopened")

			const issues = yield* loadIssue
			// A fixed issue that fires again lands in `regressed`, as the errors tick does.
			assert.strictEqual(issues[0]?.workflowState, "regressed")
			assert.isNull(issues[0]?.resolvedAt)
			assert.strictEqual(issues[0]?.regressionCount, 1)
			assert.strictEqual(issues[0]?.lastRegressedAt, T0 + 100_000)

			const events = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select()
						.where(($) => [$.issueId.eq(first.issueId!)]),
				),
			)
			const types = Arr.map(events, (e) => e.type)
			assert.include(types, "state_change")
			assert.include(types, "regression")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("skips a wontfix issue while its snooze is active", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const database = yield* Database
			const first = yield* upsertAlertIssue(baseInput())
			yield* database.execute((db) =>
				db.run(
					PG.update(ErrorIssues)
						.set({ workflowState: "wontfix", snoozeUntil: T0 + 999_000 })
						.where(($) => [$.id.eq(first.issueId!)]),
				),
			)

			const second = yield* upsertAlertIssue(
				baseInput({ incidentId: INCIDENT_2, timestamp: T0 + 100_000 }),
			)
			assert.strictEqual(second.action, "skipped")

			const issues = yield* loadIssue
			assert.strictEqual(issues[0]?.workflowState, "wontfix")
			assert.strictEqual(issues[0]?.occurrenceCount, 1)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("skips a wontfix issue with an indefinite snooze (snoozeUntil null)", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const database = yield* Database
			const first = yield* upsertAlertIssue(baseInput())
			yield* database.execute((db) =>
				db.run(
					PG.update(ErrorIssues)
						.set({ workflowState: "wontfix", snoozeUntil: null })
						.where(($) => [$.id.eq(first.issueId!)]),
				),
			)

			const second = yield* upsertAlertIssue(
				baseInput({ incidentId: INCIDENT_2, timestamp: T0 + 100_000 }),
			)
			assert.strictEqual(second.action, "skipped")
			assert.strictEqual(second.issueId, first.issueId)

			const issues = yield* loadIssue
			// Indefinitely snoozed means left alone entirely: no reopen, no refresh.
			assert.strictEqual(issues[0]?.workflowState, "wontfix")
			assert.strictEqual(issues[0]?.occurrenceCount, 1)
			assert.isNull(issues[0]?.snoozeUntil)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("reopens a wontfix issue once its snooze has expired", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const database = yield* Database
			const first = yield* upsertAlertIssue(baseInput())
			yield* database.execute((db) =>
				db.run(
					PG.update(ErrorIssues)
						.set({ workflowState: "wontfix", snoozeUntil: T0 + 50_000, resolvedAt: T0 + 10_000 })
						.where(($) => [$.id.eq(first.issueId!)]),
				),
			)

			const second = yield* upsertAlertIssue(
				baseInput({ incidentId: INCIDENT_2, timestamp: T0 + 100_000 }),
			)
			assert.strictEqual(second.action, "reopened")

			const issues = yield* loadIssue
			assert.strictEqual(issues[0]?.workflowState, "triage")
			assert.isNull(issues[0]?.snoozeUntil)
			assert.isNull(issues[0]?.resolvedAt)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("raises a detector severity when a critical incident reopens a wontfix issue", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const database = yield* Database
			const first = yield* upsertAlertIssue(baseInput())
			yield* database.execute((db) =>
				db.run(
					PG.update(ErrorIssues)
						.set({ workflowState: "wontfix", snoozeUntil: T0 + 50_000 })
						.where(($) => [$.id.eq(first.issueId!)]),
				),
			)

			yield* upsertAlertIssue(
				baseInput({ incidentId: INCIDENT_2, severity: "critical", timestamp: T0 + 100_000 }),
			)
			const issues = yield* loadIssue
			assert.strictEqual(issues[0]?.workflowState, "triage")
			assert.strictEqual(issues[0]?.severity, "critical")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("keeps a manually set severity when a critical incident re-fires", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const database = yield* Database
			const first = yield* upsertAlertIssue(baseInput())
			yield* database.execute((db) =>
				db.run(
					PG.update(ErrorIssues)
						.set({ severity: "low", severitySource: "manual" })
						.where(($) => [$.id.eq(first.issueId!)]),
				),
			)

			yield* upsertAlertIssue(
				baseInput({ incidentId: INCIDENT_2, severity: "critical", timestamp: T0 + 100_000 }),
			)
			assert.strictEqual((yield* loadIssue)[0]?.severity, "low")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("never relinks an incident that already has an issue or has resolved", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const database = yield* Database
			const otherIssue = Schema.decodeSync(ErrorIssueId)("44444444-4444-4444-8444-444444444444")
			const incident = (
				id: AlertIncidentId,
				status: "open" | "resolved",
				errorIssueId: ErrorIssueId | null,
			) => ({
				id,
				orgId: ORG,
				ruleId: RULE_1,
				incidentKey: id,
				ruleName: "High p95 latency",
				groupKey: "checkout",
				signalType: "p95_latency",
				severity: "warning" as const,
				status,
				comparator: "gte",
				threshold: 800,
				firstTriggeredAt: T0,
				lastTriggeredAt: T0,
				dedupeKey: `${ORG}:${RULE_1}:checkout:${id}`,
				errorIssueId,
				createdAt: T0,
				updatedAt: T0,
			})
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(AlertIncidents).values([
						incident(INCIDENT_1, "open", otherIssue),
						incident(INCIDENT_2, "resolved", null),
					]),
				),
			)

			const first = yield* upsertAlertIssue(baseInput())
			const second = yield* upsertAlertIssue(baseInput({ incidentId: INCIDENT_2, timestamp: T0 + 1 }))
			assert.isNotNull(first.issueId)
			assert.strictEqual(second.issueId, first.issueId)
			// Neither incident is linked to this issue, so neither may start its investigation.
			assert.isNull(first.triage)
			assert.isNull(second.triage)

			const incidents = yield* database.execute((db) =>
				db.run(
					PG.from(AlertIncidents)
						.select("id", "errorIssueId")
						.where(($) => [$.orgId.eq(ORG)])
						.orderBy(["id", "asc"]),
				),
			)
			assert.deepStrictEqual(incidents, [
				{ id: INCIDENT_1, errorIssueId: otherIssue },
				{ id: INCIDENT_2, errorIssueId: null },
			])
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("reports { issueId: null, action: 'error' } instead of failing when the DB breaks", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			const database = yield* Database
			// Sabotage the schema so the very first select inside the upsert fails;
			// the catchCause wrapper must swallow it and report `action: "error"`.
			yield* database.execute((db) => db.execute(Orm.sql`DROP TABLE error_issues`))

			const result = yield* upsertAlertIssue(baseInput())
			assert.isNull(result.issueId)
			assert.strictEqual(result.action, "error")
		}).pipe(Effect.provide(makeLayer())),
	)
})
