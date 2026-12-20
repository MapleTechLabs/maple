import { Effect, Layer } from "effect"
import { AlertingClusterWake } from "@maple/backend-platform/cluster-wake"
import { InvestigationAlertHooks } from "@maple/backend-errors/investigation-alert-hooks"
import { setAnomalyTriageStatus } from "./anomaly/triage-status"
import { recordDiagnosisReady, wakeFlowRunsAfterCommit } from "./alert-flow-routing"
import { deleteIssueEscalations } from "./issue-escalation-rows"

export const InvestigationAlertHooksLive = Layer.effect(
	InvestigationAlertHooks,
	Effect.gen(function* () {
		const clusterWake = yield* Effect.serviceOption(AlertingClusterWake)
		return {
			setAnomalyTriageStatus: (db, orgId, incidentIds, status, nowMs) =>
				setAnomalyTriageStatus(db, orgId, incidentIds, status, nowMs),
			recordDiagnosisReady: (db, orgId, investigationId, nowMs) =>
				recordDiagnosisReady(db, orgId, investigationId, nowMs),
			wakeFlowRunsAfterCommit: (orgId, runIds) =>
				wakeFlowRunsAfterCommit(orgId, runIds).pipe(
					clusterWake._tag === "Some"
						? Effect.provideService(AlertingClusterWake, clusterWake.value)
						: (e) => e,
				),
			deleteIssueEscalations: (db, orgId, ids) => deleteIssueEscalations(db, orgId, ids),
		}
	}),
)
