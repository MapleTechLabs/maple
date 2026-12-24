import { AgentPolicyError } from "@yielded/agent/agent-error"
import { Effect, Layer, Stream } from "effect"
import { LanguageModel, Tool, Toolkit } from "effect/ai"

import { assert, describe, it } from "vitest"
import { answeringWhenWarned, childFailureMessage } from "./fanout"

describe("childFailureMessage", () => {
	it("names the failure of a child that failed some other way", () => {
		const message = childFailureMessage(
			AgentPolicyError.make({ limit: "tool-calls", message: "too many" }),
		)
		assert.include(message, "AgentPolicyError: too many")
		assert.notInclude(message, "ran out of")
	})
})

describe("answeringWhenWarned", () => {
	const lastCall = async (status: string) => {
		const seen: Array<LanguageModel.ProviderOptions> = []
		const model = Layer.effect(
			LanguageModel.LanguageModel,
			LanguageModel.make({
				generateText: () => Effect.die("a child streams"),
				streamText: (options) => {
					seen.push(options)
					return Stream.empty
				},
			}),
		)
		await Effect.runPromise(
			LanguageModel.streamText({
				prompt: `<run-status>${status}</run-status>`,
				toolkit: Toolkit.make(Tool.make("read")),
				disableToolCallResolution: true,
			}).pipe(Stream.runDrain, Effect.provide(answeringWhenWarned(model))),
		)
		const [call] = seen
		return { toolChoice: call?.toolChoice, prompt: JSON.stringify(call?.prompt.content) }
	}

	it("closes the tools and asks for the answer once the run status warns", async () => {
		const { toolChoice, prompt } = await lastCall("tool-calls 39/48 · WARNING: approaching limits")
		assert.strictEqual(toolChoice, "none")
		assert.include(prompt, "Write your answer now")
	})

	it("leaves an earlier call as it was", async () => {
		const { toolChoice, prompt } = await lastCall("tool-calls 3/48")
		assert.strictEqual(toolChoice, "auto")
		assert.notInclude(prompt, "Write your answer now")
	})
})
