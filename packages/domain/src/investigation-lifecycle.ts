/**
 * The investigation status machine: every move a row's `status` can make, who makes it, and the
 * states it may start from. Pure; the backend's writers guard their UPDATEs on these `from` sets
 * and the dashboard reads the same rules, so a rule changes here and nowhere else.
 */
import { Array as Arr } from "effect"
import type { InvestigationStatus } from "./investigations"

interface Transition {
	/** `person` moves come from the dashboard or API; `run` moves from the agent's pass; `system` from sweeps. */
	readonly by: "person" | "run" | "system"
	readonly from: Arr.NonEmptyReadonlyArray<InvestigationStatus>
	readonly to: Arr.NonEmptyReadonlyArray<InvestigationStatus>
}

export const INVESTIGATION_TRANSITIONS = {
	/** A new pass on a settled run. A row whose start never claimed it also restarts: see `canRestartInvestigation`. */
	restart: {
		by: "person",
		from: ["diagnosed", "inconclusive", "failed", "resolved"],
		to: ["investigating"],
	},
	/** A report lands on a run still going, or supersedes an earlier verdict (an attended follow-up). */
	diagnose: { by: "run", from: ["investigating", "diagnosed", "inconclusive"], to: ["diagnosed"] },
	/** A partial only ever closes out the pass that is still running. */
	concludePartial: { by: "run", from: ["investigating"], to: ["inconclusive"] },
	/** The pass could not start, or was abandoned (the stale sweep). */
	fail: { by: "system", from: ["investigating"], to: ["failed"] },
	resolve: { by: "person", from: ["diagnosed", "inconclusive", "failed"], to: ["resolved"] },
	/** Lands on the verdict the run reached: `reopenedInvestigationStatus` picks the one target. */
	reopen: { by: "person", from: ["resolved"], to: ["diagnosed", "inconclusive", "failed"] },
} as const satisfies Record<string, Transition>

export type InvestigationTransition = keyof typeof INVESTIGATION_TRANSITIONS

const STATUS_EDITS = ["resolve", "reopen"] as const satisfies ReadonlyArray<InvestigationTransition>

const manualTargets = (status: InvestigationStatus): ReadonlyArray<InvestigationStatus> =>
	Arr.dedupe(
		Arr.flatMap(STATUS_EDITS, (edit) => {
			const transition: Transition = INVESTIGATION_TRANSITIONS[edit]
			return transition.from.includes(status) ? transition.to : []
		}),
	)

/**
 * The status moves a person may make by hand, derived from the table. Starting a new pass is a
 * restart, not a status change, so it is not here.
 */
export const MANUAL_INVESTIGATION_TRANSITIONS = {
	investigating: manualTargets("investigating"),
	diagnosed: manualTargets("diagnosed"),
	inconclusive: manualTargets("inconclusive"),
	failed: manualTargets("failed"),
	resolved: manualTargets("resolved"),
} satisfies Record<InvestigationStatus, ReadonlyArray<InvestigationStatus>>

/** A run in flight cannot be restarted underneath itself; every settled one can. */
export const RESTARTABLE_INVESTIGATION_STATUSES = INVESTIGATION_TRANSITIONS.restart.from

/** Settled runs, plus one whose start never claimed it (no `startedAt`), which is not in flight. */
export const canRestartInvestigation = (row: {
	readonly status: InvestigationStatus
	readonly startedAt: unknown
}): boolean =>
	Arr.contains(RESTARTABLE_INVESTIGATION_STATUSES, row.status) ||
	(row.status === "investigating" && row.startedAt === null)

/**
 * Where reopening a resolved investigation lands: back on the verdict its run reached, so a
 * reopen cannot claim a diagnosis that never happened. `failed` is the latest run's own outcome
 * (a failure records an error, a restart or a report clears it), so a rerun that failed after an
 * earlier diagnosis reopens as `failed`, not on the stale report.
 */
export const reopenedInvestigationStatus = (run: {
	readonly failed: boolean
	readonly diagnosed: boolean
	readonly hasReport: boolean
}): InvestigationStatus =>
	run.failed ? "failed" : run.diagnosed ? "diagnosed" : run.hasReport ? "inconclusive" : "failed"

export type ManualStatusDecision =
	| { readonly _tag: "Unchanged" }
	| { readonly _tag: "Allowed"; readonly from: InvestigationStatus; readonly to: InvestigationStatus }
	| { readonly _tag: "Refused"; readonly message: string }

/** Decide a by-hand status change. Total: every (row, target) pair gets an answer. */
export const decideManualStatusChange = (
	row: {
		readonly status: InvestigationStatus
		readonly failed: boolean
		readonly diagnosed: boolean
		readonly hasReport: boolean
	},
	to: InvestigationStatus,
): ManualStatusDecision => {
	const from = row.status
	if (from === to) return { _tag: "Unchanged" }
	const reopened = from === "resolved" ? reopenedInvestigationStatus(row) : null
	const allowed: ReadonlyArray<InvestigationStatus> =
		reopened === null ? MANUAL_INVESTIGATION_TRANSITIONS[from] : [reopened]
	if (allowed.includes(to)) return { _tag: "Allowed", from, to }
	return {
		_tag: "Refused",
		message:
			from === "investigating"
				? "This investigation is still running; its status settles when the run ends."
				: reopened !== null
					? `A resolved investigation can only reopen to '${reopened}', the verdict its run reached, not '${to}'.`
					: `An investigation cannot move from '${from}' to '${to}' by hand. From '${from}' it can go to: ${Arr.join(allowed, ", ")}.`,
	}
}
