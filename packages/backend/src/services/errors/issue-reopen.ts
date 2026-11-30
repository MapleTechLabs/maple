import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb, MapleDbError } from "@maple/db/client"
import { ErrorIssues, type ErrorIssueRow } from "@maple/db/tables"
import type { OrgId, WorkflowState } from "@maple/domain/http"
import { type IssueReopen, SYSTEM_WORKFLOW_MOVES } from "@maple/domain/error-issue-lifecycle"
import { transitionRow } from "@maple/backend/platform/transition-row"

// A snooze has elapsed at `snoozeUntil <= t` here, in `snoozeHolds`, in the workflow guard and in
// the tick's suppression. Only the tick's wake scan in `ErrorsService` uses `< now`, so a snooze
// ending exactly at `now` wakes on the next tick.

/** What a fixed issue's regression writes, for the errors tick and alert/integration reopens alike. */
export const regressedColumns = <Increment>(incrementedCount: Increment, timestamp: number) => ({
	workflowState: SYSTEM_WORKFLOW_MOVES.regress.to,
	resolvedAt: null,
	resolvedByActorId: null,
	lastRegressedAt: timestamp,
	regressionCount: incrementedCount,
	// A regression on an issue retention already archived must be seen.
	archivedAt: null,
	updatedAt: timestamp,
})

/**
 * Apply a reopen, guarded on the state it was decided from. Fails with
 * `TransitionConflictError` when a concurrent transition moved the issue first (or re-snoozed
 * it), so the caller records no regression for a reopen that did not happen.
 */
export const applyIssueReopen = (
	db: MapleDb,
	orgId: OrgId,
	issueId: ErrorIssueRow["id"],
	reopen: IssueReopen,
	timestamp: number,
) =>
	transitionRow<WorkflowState, { readonly id: ErrorIssueRow["id"] }, MapleDbError, never>(
		{ table: "error_issues", id: issueId, from: [reopen.fromState], to: reopen.toState },
		(from) =>
			reopen.toState === "regressed"
				? db.run(
						PG.update(ErrorIssues)
							.set(($) => regressedColumns($.regressionCount.add(1), timestamp))
							.where(($) => [$.orgId.eq(orgId), $.id.eq(issueId), $.workflowState.in_(...from)])
							.returning("id"),
					)
				: db.run(
						PG.update(ErrorIssues)
							.set({
								workflowState: SYSTEM_WORKFLOW_MOVES.wake.to,
								snoozeUntil: null,
								// Waking up reopens the issue, so it no longer reads as resolved.
								resolvedAt: null,
								resolvedByActorId: null,
								updatedAt: timestamp,
							})
							.where(($) => [
								$.orgId.eq(orgId),
								$.id.eq(issueId),
								$.workflowState.in_(...from),
								// A snooze renewed since the read keeps the issue asleep.
								$.snoozeUntil.lte(timestamp),
							])
							.returning("id"),
					),
	)
