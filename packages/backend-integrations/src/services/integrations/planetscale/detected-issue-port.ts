import type { MapleDb, MapleDbError } from "@maple/db/client"
import type { ActorRow, ErrorIssueRow } from "@maple/db/tables"
import type { IssueReopen } from "@maple/domain/error-issue-lifecycle"
import type { IssueSeverity, OrgId, UserId, WorkflowState } from "@maple/domain/http"
import type { ActorId, ErrorIssueId } from "@maple/primitives"
import type { TransitionConflictError } from "@maple/backend-platform/transition-row"
import { Context, type Effect, type Option } from "effect"

type DbRunError = Effect.Error<ReturnType<MapleDb["run"]>>

export interface DetectedIssueOccurrence {
	readonly orgId: OrgId
	readonly timestamp: number
	readonly description: string
	readonly sourceRefJson: Record<string, unknown>
}

export interface DetectedIssueInsertInput extends DetectedIssueOccurrence {
	readonly kind: "integration" | "alert"
	readonly fingerprintHash: string
	readonly serviceName: string
	readonly title: string
	readonly severity: IssueSeverity
}

export interface DetectorEventInput {
	readonly fromState?: WorkflowState
	readonly toState?: WorkflowState
	readonly payload?: Record<string, unknown>
}

/**
 * Port for integration webhook consumers (such as PlanetScale) to record detected issues inside
 * their own database transaction. Implemented by `services/errors` so integrations stay below errors.
 */
export interface DetectedIssueWriterApi {
	readonly ensureAgentActorRow: (
		db: MapleDb,
		orgId: OrgId,
		agentName: string,
		fields: {
			readonly capabilities: ReadonlyArray<string>
			readonly createdBy: UserId | null
			readonly timestamp: number
		},
	) => Effect.Effect<Option.Option<ActorRow>, MapleDbError>
	readonly insertDetectedIssue: (
		db: MapleDb,
		id: ErrorIssueId,
		input: DetectedIssueInsertInput,
	) => Effect.Effect<ReadonlyArray<{ readonly id: ErrorIssueId }>, DbRunError>
	readonly refreshDetectedIssue: (
		db: MapleDb,
		id: ErrorIssueId,
		input: DetectedIssueOccurrence,
	) => Effect.Effect<unknown, DbRunError>
	readonly insertDetectorEvent: (
		db: MapleDb,
		orgId: OrgId,
		issueId: ErrorIssueId,
		actorId: ActorId,
		type: "created" | "state_change" | "regression",
		timestamp: number,
		event: DetectorEventInput,
	) => Effect.Effect<unknown, DbRunError>
	readonly applyIssueReopen: (
		db: MapleDb,
		orgId: OrgId,
		issueId: ErrorIssueRow["id"],
		reopen: IssueReopen,
		timestamp: number,
	) => Effect.Effect<{ readonly id: ErrorIssueRow["id"] }, MapleDbError | TransitionConflictError>
}

export class DetectedIssueWriter extends Context.Service<DetectedIssueWriter, DetectedIssueWriterApi>()(
	"@maple/backend/services/integrations/DetectedIssueWriter",
) {}
