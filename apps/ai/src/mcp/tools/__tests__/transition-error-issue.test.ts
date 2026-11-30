import { describe, expect, it } from "vitest"
import { Effect } from "effect"
import type { WorkflowState } from "@maple/domain/http"
import { moveThroughClaim } from "../transition-error-issue"

/** Runs a move from `from` to `to` against a recorder, returning every move made in order. */
const movesFor = async (from: WorkflowState, to: WorkflowState) => {
	const moves: Array<{
		readonly to: WorkflowState
		readonly note?: string
		readonly expectedState?: string
	}> = []
	const result = await Effect.runPromise(
		moveThroughClaim(from, to, (target, opts) => {
			moves.push({
				to: target,
				...(opts.note === undefined ? undefined : { note: opts.note }),
				...(opts.expectedState === undefined ? undefined : { expectedState: opts.expectedState }),
			})
			return Effect.succeed(target)
		})({ note: "fix in PR #12" }),
	)
	return { moves, result }
}

describe("transition_error_issue moves", () => {
	it("claims an issue on the way from triage to in_review, both moves recorded", async () => {
		const { moves, result } = await movesFor("triage", "in_review")
		expect(moves).toEqual([
			{ to: "in_progress", expectedState: "triage" },
			// The final move expects the claim's state, so a merge landing in between is not overwritten.
			{ to: "in_review", note: "fix in PR #12", expectedState: "in_progress" },
		])
		expect(result).toEqual({ issue: "in_review", via: "in_progress" })
	})

	it("claims from todo and regressed too", async () => {
		expect((await movesFor("todo", "in_review")).result.via).toBe("in_progress")
		expect((await movesFor("regressed", "in_review")).result.via).toBe("in_progress")
	})

	it("does not claim an issue that is already in review", async () => {
		const { moves, result } = await movesFor("in_review", "in_review")
		expect(moves).toEqual([{ to: "in_review", note: "fix in PR #12" }])
		expect(result).toEqual({ issue: "in_review" })
	})

	it("makes a legal move directly", async () => {
		const { moves, result } = await movesFor("in_progress", "in_review")
		expect(moves).toEqual([{ to: "in_review", note: "fix in PR #12" }])
		expect(result).toEqual({ issue: "in_review" })
	})

	it("leaves other refused moves to the state machine", async () => {
		const { moves } = await movesFor("wontfix", "in_review")
		expect(moves).toEqual([{ to: "in_review", note: "fix in PR #12" }])
		expect((await movesFor("triage", "verifying")).moves).toHaveLength(1)
	})
})
