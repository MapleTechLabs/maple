import { Array as Arr, Record as Rec } from "effect"
import { describe, expect, it } from "vitest"
import { issueReopenFor, snoozeHolds, SYSTEM_WORKFLOW_MOVES } from "./error-issue-lifecycle"
import { WorkflowState } from "./error-issues"
import { MACHINE_OWNED_WORKFLOW_STATES, WORKFLOW_TRANSITIONS } from "./http/errors"

const NOW = 1_700_000_000_000
const SNOOZES = [null, NOW - 1, NOW, NOW + 1] as const
const NOT_WONTFIX: ReadonlyArray<WorkflowState> = Arr.filter(
	WorkflowState.literals,
	(state: WorkflowState) => state !== "wontfix",
)

describe("error issue system moves", () => {
	it("travel only edges the workflow table allows", () => {
		Arr.forEach(Rec.values(SYSTEM_WORKFLOW_MOVES), (move) =>
			Arr.forEach(move.from, (from) => {
				const allowed: ReadonlyArray<WorkflowState> = WORKFLOW_TRANSITIONS[from]
				expect(allowed.includes(move.to)).toBe(true)
			}),
		)
	})

	it("regress into a state nobody can choose by hand", () => {
		expect(MACHINE_OWNED_WORKFLOW_STATES.has(SYSTEM_WORKFLOW_MOVES.regress.to)).toBe(true)
	})

	it("either keep a wontfix asleep or wake it, never both or neither, at every snooze boundary", () => {
		Arr.forEach(SNOOZES, (snoozeUntil) => {
			const issue = { workflowState: "wontfix" as const, snoozeUntil }
			const holds = snoozeHolds(issue, NOW)
			const reopen = issueReopenFor(issue, NOW)
			expect(holds).toBe(reopen === null)
			if (reopen !== null) expect(reopen.toState).toBe(SYSTEM_WORKFLOW_MOVES.wake.to)
		})
		expect(snoozeHolds({ workflowState: "wontfix", snoozeUntil: NOW }, NOW)).toBe(false)
		expect(snoozeHolds({ workflowState: "wontfix", snoozeUntil: null }, NOW)).toBe(true)
	})

	it("reopens a fixed issue as regressed and leaves every open state alone", () => {
		const outcomes = Arr.flatMap(NOT_WONTFIX, (workflowState) =>
			Arr.map(SNOOZES, (snoozeUntil) => ({
				workflowState,
				reopensAs: issueReopenFor({ workflowState, snoozeUntil }, NOW)?.toState ?? null,
				asleep: snoozeHolds({ workflowState, snoozeUntil }, NOW),
			})),
		)
		expect(Arr.filter(outcomes, (o) => o.asleep)).toEqual([])
		expect(Arr.dedupe(Arr.map(outcomes, (o) => `${o.workflowState}:${o.reopensAs}`))).toEqual(
			Arr.map(NOT_WONTFIX, (state) => `${state}:${state === "done" ? "regressed" : null}`),
		)
	})
})
