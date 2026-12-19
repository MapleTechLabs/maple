import { afterEach, assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Option, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { OrgId } from "@maple/domain/http"
import { AlertIncidentId, AlertRuleId } from "@maple/primitives"

import * as PG from "@maple-dev/effect-orm/postgres"
import { ErrorIssueEvents, ErrorIssues } from "@maple/db/tables"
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
})
