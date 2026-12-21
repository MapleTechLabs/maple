import { expect, it } from "vitest"
import { Effect, Option } from "effect"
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
				...Option.match(Option.fromUndefinedOr(opts.note), {
					onNone: () => undefined,
					onSome: (note) => ({ note }),
				}),
				...Option.match(Option.fromUndefinedOr(opts.expectedState), {
					onNone: () => undefined,
					onSome: (expectedState) => ({ expectedState }),
				}),
			})
			return Effect.succeed(target)
		})({ note: "fix in PR #12" }),
	)
	return { moves, result }
}

it("transition_error_issue moves", async () => {
	// claims from todo and regressed too
	expect((await movesFor("todo", "in_review")).result.via).toBe("in_progress")
	expect((await movesFor("regressed", "in_review")).result.via).toBe("in_progress")

	// leaves other refused moves to the state machine
	const { moves } = await movesFor("wontfix", "in_review")
	expect(moves).toEqual([{ to: "in_review", note: "fix in PR #12" }])
	expect((await movesFor("triage", "verifying")).moves).toHaveLength(1)
})
