import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { ErrorIssueEvents, ErrorIssues } from "@maple/db/tables"
import type { IssueSeverity, OrgId, WorkflowState } from "@maple/domain/http"
import { type ActorId, ErrorIssueEventId, type ErrorIssueId } from "@maple/primitives"

interface Occurrence {
	readonly orgId: OrgId
	readonly timestamp: number
	readonly description: string
	readonly sourceRefJson: Record<string, unknown>
}

interface InitialIssue extends Occurrence {
	readonly kind: "integration" | "alert"
	readonly fingerprintHash: string
	readonly serviceName: string
	readonly title: string
	readonly severity: IssueSeverity
}

/** The caller decides whether a conflict represents a distinct occurrence or a replay. */
export const insertDetectedIssue = (db: MapleDb, id: ErrorIssueId, input: InitialIssue) =>
	db.run(
		PG.insertInto(ErrorIssues)
			.values({
				id,
				orgId: input.orgId,
				kind: input.kind,
				sourceRefJson: input.sourceRefJson,
				fingerprintHash: input.fingerprintHash,
				serviceName: input.serviceName,
				exceptionType: input.title,
				exceptionMessage: input.description,
				errorLabel: input.title,
				topFrame: "",
				workflowState: "triage",
				priority: 3,
				severity: input.severity,
				severitySource: "detector",
				assignedActorId: null,
				leaseHolderActorId: null,
				leaseExpiresAt: null,
				claimedAt: null,
				notes: null,
				firstSeenAt: input.timestamp,
				lastSeenAt: input.timestamp,
				occurrenceCount: 1,
				resolvedAt: null,
				resolvedByActorId: null,
				snoozeUntil: null,
				archivedAt: null,
				createdAt: input.timestamp,
				updatedAt: input.timestamp,
			})
			.onConflictDoNothing({ target: ["orgId", "fingerprintHash"] })
			.returning("id"),
	)

/** Counts an occurrence. One delivered late leaves what the newest one said. */
export const refreshDetectedIssue = (db: MapleDb, id: ErrorIssueId, input: Occurrence) =>
	db.run(
		PG.update(ErrorIssues)
			.set(($) => {
				const columns = ErrorIssues.columns
				const isNewest = $.lastSeenAt.lte(input.timestamp)
				return {
					lastSeenAt: PG.greatest($.lastSeenAt, PG.typedValue(columns.lastSeenAt, input.timestamp)),
					occurrenceCount: $.occurrenceCount.add(1),
					exceptionMessage: PG.caseWhen(
						[[isNewest, PG.typedValue(columns.exceptionMessage, input.description)]],
						$.exceptionMessage,
					),
					sourceRefJson: PG.caseWhen(
						[[isNewest, PG.typedValue(columns.sourceRefJson, input.sourceRefJson)]],
						$.sourceRefJson,
					),
					updatedAt: PG.greatest($.updatedAt, PG.typedValue(columns.updatedAt, input.timestamp)),
				}
			})
			.where(($) => [$.orgId.eq(input.orgId), $.id.eq(id)]),
	)

export interface DetectorEvent {
	readonly fromState?: WorkflowState
	readonly toState?: WorkflowState
	readonly payload?: Record<string, unknown>
}

export const insertDetectorEvent = (
	db: MapleDb,
	orgId: OrgId,
	issueId: ErrorIssueId,
	actorId: ActorId,
	type: "created" | "state_change" | "regression",
	timestamp: number,
	opts: DetectorEvent,
) =>
	db.run(
		PG.insertInto(ErrorIssueEvents).values({
			id: ErrorIssueEventId.make(randomUUID()),
			orgId,
			issueId,
			actorId,
			type,
			fromState: opts.fromState ?? null,
			toState: opts.toState ?? null,
			payloadJson: opts.payload ?? {},
			createdAt: timestamp,
		}),
	)
