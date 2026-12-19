import { describe, expect, it } from "vitest"
import {
	CLOSED_WORKFLOW_STATES,
	WORKFLOW_TRANSITIONS,
	allowedTransitionsForAll,
	canReachInReview,
	WorkflowState,
	describeWorkflowTransitions,
} from "./errors"
import { Record as Rec } from "effect"

const ALL_STATES = WorkflowState.literals

describe("WORKFLOW_TRANSITIONS", () => {
	it("covers every workflow state as a source", () => {
		expect(Rec.keys(WORKFLOW_TRANSITIONS).sort()).toEqual([...ALL_STATES].sort())
	})

	it("only ever targets real workflow states", () => {
		for (const [from, targets] of Rec.toEntries(WORKFLOW_TRANSITIONS)) {
			for (const to of targets) {
				expect(ALL_STATES, `${from}→${to}`).toContain(to)
			}
		}
	})

	it("never lets a state transition to itself", () => {
		for (const [from, targets] of Rec.toEntries(WORKFLOW_TRANSITIONS)) {
			expect(targets, from).not.toContain(from)
		}
	})

	it("lets every actionable state reach done", () => {
		// The issue hub creates alert- and integration-kind issues in `triage` and
		// never advances them through review; requiring `in_review` first left them
		// permanently un-retirable.
		for (const from of ["triage", "todo", "in_progress", "in_review"] as const) {
			expect(allowedTransitionsForAll([from]), from).toContain("done")
		}
	})

	it("keeps done reopenable so the regression path still works", () => {
		// The errors tick transitions done→triage when a resolved issue recurs.
		expect(allowedTransitionsForAll(["done"])).toContain("triage")
	})

	it("keeps wontfix wakeable so snooze expiry still works", () => {
		expect(allowedTransitionsForAll(["wontfix"])).toContain("triage")
	})

	it("treats done and cancelled as closed — the states that end the work and drop the lease", () => {
		// `done` is closed but NOT a dead end: it reopens to `regressed`,
		// `verifying` and `triage`. `cancelled` is the only real dead end.
		expect([...CLOSED_WORKFLOW_STATES].sort()).toEqual(["cancelled", "done"])
		expect(WORKFLOW_TRANSITIONS.done.length).toBeGreaterThan(0)
	})
})

describe("fixProposalRoute", () => {
	it("reaches in_review from every state an issue can be worked from", () => {
		// The regression this exists for: `propose_fix` on a `triage` issue used to
		// fail with "Illegal transition from 'triage' to 'in_review'" AFTER it had
		// already written the fix_proposed event and linked the PR.
		for (const from of ["triage", "regressed", "todo", "in_progress", "verifying", "done"] as const) {
			expect(canReachInReview(from), from).toBe(true)
		}
	})
})

describe("describeWorkflowTransitions", () => {
	it("renders every source that has targets, and omits the dead ends", () => {
		const description = describeWorkflowTransitions()
		expect(description).toContain("triage→(todo|in_progress|done|cancelled|wontfix)")
		expect(description).toContain("wontfix→(triage|cancelled)")
		// `cancelled` has no legal moves, so listing it would only mislead the model.
		expect(description).not.toContain("cancelled→")
	})
})

describe("allowedTransitionsForAll", () => {
	it("returns the intersection for a mixed selection", () => {
		// triage: todo, in_progress, done, cancelled, wontfix
		// in_review: triage, in_progress, done, cancelled, wontfix
		expect(allowedTransitionsForAll(["triage", "in_review"])).toEqual([
			"in_progress",
			"done",
			"cancelled",
			"wontfix",
		])
	})

	it("returns nothing when a mixed selection has an empty intersection", () => {
		// One dead-end issue kills the whole selection's options: every other
		// row still allows `cancelled`, so `cancelled`'s empty row is the only
		// thing that can empty an intersection.
		expect(allowedTransitionsForAll(["triage", "todo", "cancelled"])).toEqual([])
		expect(allowedTransitionsForAll(["cancelled", "wontfix"])).toEqual([])
	})
})
