import type { ChatAbortReason } from "@maple/domain/chat-session-stub"
import type { PrReviewFailureReason } from "@maple/domain/http"
import { Effect } from "effect"
import { assert, describe, it } from "vitest"
import { makeAutonomousOutcome } from "./autonomous-outcome"
import {
	NO_DIAGNOSIS_INTERRUPTED,
	makeUnfinishedSettler,
	runAutonomousTurn,
	NO_REPLY_INTERRUPTED,
	settleAbandonedTurn,
} from "./autonomous-settle"
import { interruptOnAbort, makeTurnObservability } from "./turn-outcome"

/** A turn that owns all three rows, recording every write that marks one failed. */
const harness = () => {
	const controller = new AbortController()
	const outcome = makeAutonomousOutcome()
	const observability = makeTurnObservability()
	const writes: Array<string> = []
	const settler = makeUnfinishedSettler({
		outcome,
		signal: controller.signal,
		observability,
		rows: {
			failInvestigation: (error: string) =>
				Effect.sync(() => void writes.push(`investigation:${error}`)),
			failReply: Effect.sync(() => void writes.push("reply")),
			failReview: (reason: PrReviewFailureReason) =>
				Effect.sync(() => void writes.push(`review:${reason}`)),
		},
	})
	let holds = true
	const settle = settler.failUnfinished("no_report", "no diagnosis")
	return {
		outcome,
		observability,
		writes,
		release: () => {
			holds = false
		},
		abort: (reason: ChatAbortReason) => controller.abort(reason),
		/** The runner's wiring: the turn is interrupted when the session aborts it. */
		turn: (phases: Effect.Effect<void>, settleWith: Effect.Effect<void> = settle) =>
			runAutonomousTurn({
				phases,
				settle: settleWith,
				aborted: settler.aborted,
				holdsTurn: () => holds,
			}).pipe(interruptOnAbort(controller.signal, observability)),
	}
}

const INTERRUPTED_ROWS = [`investigation:${NO_DIAGNOSIS_INTERRUPTED}`, "reply", "review:interrupted"]

describe("runAutonomousTurn", () => {
	it("marks the rows interrupted when the slot expired between phases", async () => {
		const turn = harness()

		await Effect.runPromise(turn.turn(Effect.sync(() => turn.release())))

		assert.deepEqual(turn.writes, INTERRUPTED_ROWS)
		assert.strictEqual(turn.observability.outcome, "aborted")
	})
})

describe("settleAbandonedTurn", () => {
	const calls = () => {
		const made: Array<ReadonlyArray<string>> = []
		const record =
			(write: string) =>
			(...args: ReadonlyArray<string>) =>
				Effect.sync(() => void made.push([write, ...args]))
		return { made, failReview: record("failReview"), failReply: record("failReply") }
	}

	it("fails an evicted reply turn's row once, with the interrupted message, and nothing else", async () => {
		const { made, failReview, failReply } = calls()
		await Effect.runPromise(
			settleAbandonedTurn({
				orgId: "org_1",
				prReviewId: undefined,
				prReplyId: "reply_1",
				reviewInterrupted: "review interrupted",
				failReview,
				failReply,
			}),
		)

		assert.deepEqual(made, [["failReply", "org_1", "reply_1", NO_REPLY_INTERRUPTED]])
	})
})
