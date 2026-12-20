import { afterEach, expect, it } from "@effect/vitest"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AnomalyDetectorSettings, AnomalyDetectorStates } from "@maple/db/tables"
import { OrgId } from "@maple/domain/http"
import { Array as Arr, Effect, Schema } from "effect"
import { makePersistenceError } from "./incident-model"
import { persistDecisions } from "./persist-decisions"
import { makeAnomalySettings } from "./settings"

const orgId = Schema.decodeSync(OrgId)("org_anomaly_decisions")
const testDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(testDbs))

const opening = (serviceName: string, fingerprintHash: string) => ({
	evaluation: {
		detectorKey: `${serviceName}:${fingerprintHash}`,
		signalType: "error_spike" as const,
		serviceName,
		deploymentEnv: "production",
		fingerprintHash,
		status: "breached" as const,
		value: 100,
		baselineMedian: 1,
		baselineSigma: 1,
		threshold: 10,
		sampleCount: 100,
		severity: "critical" as const,
	},
	transition: "open" as const,
	consecutiveBreaches: 2,
	consecutiveHealthy: 0,
	state: undefined,
})

it.effect("only the current claim can spend the opening budget, and attaching remains free", () => {
	const testDb = createTestDb(testDbs)
	return Effect.gen(function* () {
		const database = yield* Database
		const execute = makeDbExecute(database, "AnomalyDetectionService", makePersistenceError)
		const nowMs = 1_800_000_000_000
		yield* makeAnomalySettings(execute).ensureSettingsRow(orgId, nowMs)
		yield* execute((db) =>
			db.run(
				PG.update(AnomalyDetectorSettings)
					.set({ lastTickAt: nowMs })
					.where(($) => [$.orgId.eq(orgId)]),
			),
		)
		const inputs = {
			orderedDecisions: [
				...Arr.map(Arr.range(1, 10), (n) => opening(`service-${n}`, "primary")),
				opening("service-1", "attached"),
				opening("service-11", "deferred"),
			],
			issueIdByFingerprint: new Map(),
			incidentById: new Map(),
			openSpikeByServiceEnv: new Map(),
		}
		const stale = yield* persistDecisions(execute, orgId, 1_799_999_999_999, inputs)
		expect(stale.pendingTriages).toHaveLength(0)
		const current = yield* persistDecisions(execute, orgId, nowMs, inputs)
		expect(current.txStats.incidentsOpened).toBe(10)
		expect(current.txStats.incidentsAttached).toBe(1)
		expect(current.pendingTriages).toHaveLength(10)
		const states = yield* execute((db) =>
			db.run(
				PG.from(AnomalyDetectorStates)
					.select()
					.where(($) => [$.orgId.eq(orgId)]),
			),
		)
		const byKey = new Map(Arr.map(states, (state) => [state.detectorKey, state]))
		expect(byKey.get("service-1:attached")?.openIncidentId).toBe(current.pendingTriages[0]?.incidentId)
		expect(byKey.get("service-11:deferred")).toMatchObject({
			openIncidentId: null,
			consecutiveBreaches: 2,
		})
	}).pipe(Effect.provide(testDb.layer))
})
