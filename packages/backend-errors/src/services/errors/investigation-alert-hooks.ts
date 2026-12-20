import type { MapleDb, MapleDbError } from "@maple/db/client"
import type {
	AlertFlowRunId,
	AnomalyIncidentId,
	AnomalyTriageStatus,
	ErrorIssueId,
	InvestigationId,
	OrgId,
} from "@maple/domain/http"
import { type NonEmptyReadonlyArray } from "effect/Array"
import { Context, Effect, Layer } from "effect"

/**
 * Alerting callbacks fired when an investigation changes status or finishes diagnosing.
 * Implemented by `services/alerts` so `services/errors` stays strictly below `services/alerts`.
 */
export interface InvestigationAlertHooksApi {
	readonly setAnomalyTriageStatus: (
		db: MapleDb,
		orgId: OrgId,
		incidentIds: NonEmptyReadonlyArray<AnomalyIncidentId>,
		status: AnomalyTriageStatus,
		nowMs: number,
	) => Effect.Effect<unknown, MapleDbError>
	readonly recordDiagnosisReady: (
		db: MapleDb,
		orgId: OrgId,
		investigationId: InvestigationId,
		nowMs: number,
	) => Effect.Effect<ReadonlyArray<AlertFlowRunId>, MapleDbError>
	readonly wakeFlowRunsAfterCommit: (
		orgId: OrgId,
		runIds: ReadonlyArray<AlertFlowRunId>,
	) => Effect.Effect<void>
	readonly deleteIssueEscalations: (
		db: MapleDb,
		orgId: OrgId,
		ids: ReadonlyArray<ErrorIssueId>,
	) => Effect.Effect<unknown, MapleDbError>
}

export class InvestigationAlertHooks extends Context.Service<
	InvestigationAlertHooks,
	InvestigationAlertHooksApi
>()("@maple/backend/services/errors/InvestigationAlertHooks") {
	static readonly noop = Layer.succeed(this, {
		setAnomalyTriageStatus: () => Effect.void,
		recordDiagnosisReady: () => Effect.succeed([]),
		wakeFlowRunsAfterCommit: () => Effect.void,
		deleteIssueEscalations: () => Effect.void,
	})
}
