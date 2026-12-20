import { AgentPolicyError } from "@yielded/agent/agent-error"

import { assert, describe, it } from "vitest"
import { childFailureMessage } from "./fanout"

describe("childFailureMessage", () => {
	it("names the failure of a child that failed some other way", () => {
		const message = childFailureMessage(
			AgentPolicyError.make({ limit: "tool-calls", message: "too many" }),
		)
		assert.include(message, "AgentPolicyError: too many")
		assert.notInclude(message, "ran out of")
	})
})
