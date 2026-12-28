/**
 * The moves Maple makes on an error issue by itself, and the snooze rule they share. Pure. The
 * choosable moves are `WORKFLOW_TRANSITIONS` (`http/errors.ts`); every move here is one of its edges.
 */
import { Array as Arr } from "effect"
import type { WorkflowState } from "./error-issues"

interface SystemMove {
	readonly from: Arr.NonEmptyReadonlyArray<WorkflowState>
	readonly to: WorkflowState
}

export const SYSTEM_WORKFLOW_MOVES = {
	/** A fixed issue fires from a build that was not running when it was resolved. */
	regress: { from: ["done"], to: "regressed" },
	/** A `wontfix` whose snooze elapsed wakes back into triage. */
	wake: { from: ["wontfix"], to: "triage" },
} as const satisfies Record<string, SystemMove>

/**
 * A `wontfix` still asleep at `timestamp`: a null snooze is indefinite. New occurrences leave such
 * an issue alone. Elapsed means `snoozeUntil <= timestamp`, the exact complement.
 */
export const snoozeHolds = (
	issue: { readonly workflowState: WorkflowState; readonly snoozeUntil: number | null },
	timestamp: number,
): boolean =>
	Arr.contains(SYSTEM_WORKFLOW_MOVES.wake.from, issue.workflowState) &&
	(issue.snoozeUntil === null || issue.snoozeUntil > timestamp)

/** A closed issue that fires again: fixed ones regress, an elapsed snooze wakes. */
export type IssueReopen =
	| { readonly fromState: "done"; readonly toState: "regressed" }
	| { readonly fromState: "wontfix"; readonly toState: "triage" }

/** An event reported late, from before the fix, is no regression. */
export const issueReopenFor = (
	issue: {
		readonly workflowState: WorkflowState
		readonly snoozeUntil: number | null
		readonly resolvedAt: number | null
	},
	timestamp: number,
): IssueReopen | null => {
	if (issue.workflowState === "done") {
		if (issue.resolvedAt !== null && timestamp <= issue.resolvedAt) return null
		return { fromState: "done", toState: "regressed" }
	}
	if (issue.workflowState === "wontfix" && !snoozeHolds(issue, timestamp)) {
		return { fromState: "wontfix", toState: "triage" }
	}
	return null
}
