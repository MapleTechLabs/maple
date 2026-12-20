import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Clock, Effect, Layer, Schema } from "effect"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AnomalyIncidents } from "@maple/db/tables"
import {
	AiTriageEvidence,
	AiTriageResult,
	InvestigationCreateRequest,
	InvestigationIncidentSubject,
	OrgId,
	SubmitDiagnosisRequest,
} from "@maple/domain/http"
import { AnomalyIncidentId } from "@maple/primitives"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { envPorts } from "@maple/backend-platform/env-ports"
import { fakeChatSessionsLayer } from "@maple/backend-testing/chat-sessions-fake"
import { testEnvLayer } from "@maple/backend-testing/env-test-support"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { InvestigationService } from "@maple/backend-errors/InvestigationService"
import { InvestigationAlertHooksLive } from "./InvestigationAlertHooksLive"

const freshDb = useFreshTestDb()
const ORG = Schema.decodeSync(OrgId)("org_investigation_alert_hooks")
const NOBODY = { userId: null, roles: [], permissions: [], mayReadDataSources: false } as const

const sampleReport = () =>
	new AiTriageResult({
		summary: "Checkout latency doubled after the 14:00 deploy.",
		suspectedCause: "Regression in the payments client connection pool",
		severityAssessment: "high",
		affectedScope: "checkout-api, p95 across all regions",
		evidence: [
			new AiTriageEvidence({
				traceIds: ["abc123def456"],
				logPatterns: ["pool exhausted"],
				relatedServices: ["payments"],
				note: "Pool saturation in the failing traces",
			}),
		],
		suggestedActions: ["Roll back the 14:00 deploy", "Raise the pool size"],
		confidence: "high",
	})

describe("InvestigationAlertHooksLive", () => {
	it.effect("keeps an anomaly's triage status in step with its investigation", () => {
		const testDb = freshDb()
		const chat = fakeChatSessionsLayer(() => ({
			history: async () => [],
			beginTurn: async () => ({
				cursor: 1,
				messageId: "msg_1",
				turnMessageId: "turn_1",
			}),
		}))
		const layer = InvestigationService.layer.pipe(
			Layer.provideMerge(InvestigationAlertHooksLive),
			Layer.provideMerge(testDb.layer),
			Layer.provideMerge(
				testEnvLayer({ MCP_PORT: "3473", INTERNAL_SERVICE_TOKEN: "test-internal-token" }),
			),
			Layer.provideMerge(Layer.merge(envPorts({}), chat)),
		)
		return Effect.gen(function* () {
			const database = yield* Database
			const service = yield* InvestigationService
			const asAnomalyId = Schema.decodeUnknownSync(AnomalyIncidentId)
			const FAST_ID = "1a1a1a1a-0000-4000-8000-000000000001"
			const FAILED_ID = "2b2b2b2b-0000-4000-8000-000000000002"
			const MANUAL_ID = "3c3c3c3c-0000-4000-8000-000000000003"
			const now = yield* Clock.currentTimeMillis
			const anomaly = (id: string, triageStatus: "none" | "pending") => ({
				id: asAnomalyId(id),
				orgId: ORG,
				detectorKey: `error_rate:checkout:${id}`,
				signalType: "error_rate" as const,
				serviceName: "checkout",
				status: "open" as const,
				severity: "warning" as const,
				openedValue: 12,
				baselineMedian: 1,
				baselineSigma: 0.5,
				thresholdValue: 4,
				lastObservedValue: 12,
				firstTriggeredAt: now,
				lastTriggeredAt: now,
				triageStatus,
				dedupeKey: id,
				createdAt: now,
				updatedAt: now,
			})
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(AnomalyIncidents).values([
						anomaly(FAST_ID, "none"),
						anomaly(FAILED_ID, "pending"),
						anomaly(MANUAL_ID, "pending"),
					]),
				),
			)
			const triage = (incidentId: string) =>
				service.createInvestigation(
					ORG,
					null,
					new InvestigationCreateRequest({
						subject: new InvestigationIncidentSubject({
							type: "incident",
							incidentKind: "anomaly",
							incidentId,
						}),
					}),
				)
			const statuses = database
				.execute((db) =>
					db.run(PG.from(AnomalyIncidents).select("id", "triageStatus").orderBy(["id", "asc"])),
				)
				.pipe(Effect.map((rows) => Arr.map(rows, (row) => row.triageStatus)))

			const fast = yield* triage(FAST_ID)
			yield* service.submitDiagnosis(
				ORG,
				fast.id,
				new SubmitDiagnosisRequest({ report: sampleReport() }),
			)
			const failed = yield* triage(FAILED_ID)
			yield* service.failInvestigation(ORG, failed.id, "no_diagnosis: the pass ended in prose")
			const manual = yield* triage(MANUAL_ID)
			yield* service.failInvestigation(ORG, manual.id, "no_diagnosis: the pass ended in prose")
			yield* service.updateStatus(ORG, manual.id, "resolved")
			assert.deepStrictEqual(yield* statuses, ["completed", "skipped", "skipped"])

			yield* service.restartInvestigation(ORG, failed.id, NOBODY)
			assert.deepStrictEqual(yield* statuses, ["completed", "pending", "skipped"])
			yield* service.submitDiagnosis(
				ORG,
				failed.id,
				new SubmitDiagnosisRequest({ report: sampleReport() }),
			)
			assert.deepStrictEqual(yield* statuses, ["completed", "completed", "skipped"])
		}).pipe(Effect.provide(layer))
	})
})
