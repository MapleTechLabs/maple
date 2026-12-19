import { assert, describe, it } from "vitest"
import { makeAutonomousOutcome } from "./autonomous-outcome"

describe("makeAutonomousOutcome", () => {
	it("keeps an earlier phase's step limit in the final reason after a close-out reports", () => {
		const outcome = makeAutonomousOutcome()
		outcome.hold("max-steps")
		outcome.record("pass", false)
		outcome.hold("stop")
		outcome.record("close-out", true)

		assert.deepEqual(outcome.ending("no report"), { reason: "max-steps" })
		assert.strictEqual(outcome.failure(), "step_limit")
	})
})
