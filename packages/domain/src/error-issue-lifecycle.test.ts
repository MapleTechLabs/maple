import { Array as Arr, Record as Rec } from "effect"
import { expect, it } from "vitest"
import { issueReopenFor, snoozeHolds, SYSTEM_WORKFLOW_MOVES } from "./error-issue-lifecycle"
import { WorkflowState } from "./error-issues"
import { MACHINE_OWNED_WORKFLOW_STATES, WORKFLOW_TRANSITIONS } from "./http/errors"

const NOW = 1_700_000_000_000
const SNOOZES = [null, NOW - 1, NOW, NOW + 1] as const
const NOT_WONTFIX: ReadonlyArray<WorkflowState> = Arr.filter(
	WorkflowState.literals,
	(state: WorkflowState) => state !== "wontfix",
)

it("error issue system moves", () => {
	// travel only edges the workflow table allows
	Arr.forEach(Rec.values(SYSTEM_WORKFLOW_MOVES), (move) =>
		Arr.forEach(move.from, (from) => {
			const allowed: ReadonlyArray<WorkflowState> = WORKFLOW_TRANSITIONS[from]
			expect.soft(allowed.includes(move.to)).toBe(true)
		}),
	)

	// regress into a state nobody can choose by hand
	expect.soft(MACHINE_OWNED_WORKFLOW_STATES.has(SYSTEM_WORKFLOW_MOVES.regress.to)).toBe(true)

	// either keep a wontfix asleep or wake it, never both or neither, at every snooze boundary
	Arr.forEach(SNOOZES, (snoozeUntil) => {
		const issue = { workflowState: "wontfix" as const, snoozeUntil, resolvedAt: null }
		const holds = snoozeHolds(issue, NOW)
		const reopen = issueReopenFor(issue, NOW)
		expect.soft(holds).toBe(reopen === null)
		if (reopen !== null) expect.soft(reopen.toState).toBe(SYSTEM_WORKFLOW_MOVES.wake.to)
	})
	expect.soft(snoozeHolds({ workflowState: "wontfix", snoozeUntil: NOW }, NOW)).toBe(false)
	expect.soft(snoozeHolds({ workflowState: "wontfix", snoozeUntil: null }, NOW)).toBe(true)

	// reopens a fixed issue as regressed and leaves every open state alone
	const outcomes = Arr.flatMap(NOT_WONTFIX, (workflowState) =>
		Arr.map(SNOOZES, (snoozeUntil) => ({
			workflowState,
			reopensAs: issueReopenFor({ workflowState, snoozeUntil, resolvedAt: null }, NOW)?.toState ?? null,
			asleep: snoozeHolds({ workflowState, snoozeUntil }, NOW),
		})),
	)
	expect.soft(Arr.filter(outcomes, (o) => o.asleep)).toEqual([])
	expect
		.soft(Arr.dedupe(Arr.map(outcomes, (o) => `${o.workflowState}:${o.reopensAs}`)))
		.toEqual(Arr.map(NOT_WONTFIX, (state) => `${state}:${state === "done" ? "regressed" : null}`))

	// an event from before the fix, reported late, leaves the issue resolved
	const reopenAfter = (resolvedAt: number) =>
		issueReopenFor({ workflowState: "done", snoozeUntil: null, resolvedAt }, NOW)?.toState ?? null
	expect.soft(Arr.map([NOW - 1, NOW, NOW + 1], reopenAfter)).toEqual(["regressed", null, null])
})
