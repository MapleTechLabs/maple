import { ModelProtocolError } from "@yielded/agent/agent-error"
import { Effect, Array as Arr, String as Str } from "effect"
import { assert, it } from "vitest"
import { AGENTS, type RowMode } from "./agents"
import { makeAutonomousOutcome } from "./autonomous-outcome"

import { type PhaseTurn, runAutonomousPhases } from "./autonomous-phases"

/** What the engine raises when a 200 stream ends on the provider's `error` part. */
const PROVIDER_500 = ModelProtocolError.make({
	message: "Model response failed: The server had an error while processing your request.",
})

/** What the engine raises when the provider streams a tool call before its parameters end. */
const CUT_SHORT_CALL = ModelProtocolError.make({
	message: "Model response declared Tool Call call-1 before its parameters completed",
})

/** Runs the phases over a scripted run: each phase files when `files` says so, and ends on `stop`. */
const phasesOf = (
	mode: RowMode,
	files: (turn: PhaseTurn, index: number) => boolean,
	fails: (index: number) => boolean = () => false,
	failure: ModelProtocolError = PROVIDER_500,
) => {
	const outcome = makeAutonomousOutcome()
	const turns: Array<PhaseTurn> = []
	const run = (turn: PhaseTurn) =>
		Effect.suspend(() => {
			turns.push(turn)
			const index = turns.length - 1
			if (fails(index)) return Effect.fail(failure)
			outcome.hold("stop")
			return Effect.succeed({ submitted: files(turn, index), compactions: 0 })
		})
	const agent = AGENTS[mode]
	return Effect.runPromise(
		runAutonomousPhases({
			agent,
			completion: agent.completion,
			text: "kickoff",
			prior: [],
			outcome,
			holdsTurn: () => true,
			transcript: () => [],
			run,
			ownKey: false,
		}),
	).then(() => ({ outcome, turns }))
}

it("runAutonomousPhases", async () => {
	{
		// resumes a review a malformed tool call cut short, which then files
		const { outcome, turns } = await phasesOf(
			"pr-review",
			(_, index) => index === 1,
			(index) => index === 0,
			CUT_SHORT_CALL,
		)
		assert.lengthOf(turns, 2)
		// The pass runs on the budget it was given, which a bug hunt has already drawn on.
		assert.strictEqual(turns[0]?.agent, AGENTS["pr-review"])
		assert.isTrue(
			Str.startsWith(AGENTS["pr-review"].completion.resumePrompt ?? "-")(turns[1]?.text ?? ""),
		)
		assert.isTrue(outcome.submitted())
	}
	{
		// resumes a review whose prose continuation a provider error cut short
		const { outcome, turns } = await phasesOf(
			"pr-review",
			(turn) => turn.closeOut === true,
			(index) => index === 1,
		)
		const prompts = AGENTS["pr-review"].completion
		assert.deepEqual(
			Arr.map(turns, (turn) => Str.slice(0, 40)(turn.text)),
			Arr.map(
				["kickoff", prompts.continuePrompt ?? "", prompts.resumePrompt ?? "", prompts.closeOutPrompt],
				Str.slice(0, 40),
			),
		)
		assert.equal(outcome.failure(), "provider_unavailable")
	}
})
