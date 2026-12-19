/**
 * How a run's model calls become AI credit charges.
 *
 * Autumn prices one `track_tokens` charge from its own total input, and switches a model to its
 * long-context rate past a tier (as low as 32k on models.dev). So calls are merged only while the
 * sum stays under every tier; a merged turn would otherwise be billed at the long-context rate.
 */
import type { RunUsageDelta } from "@yielded/agent/run-options"
import { InputTokenUsage, ModelCallUsage, OutputTokenUsage } from "@yielded/agent/usage"
import { Effect, Array as Arr } from "effect"
import { Response } from "effect/ai"
import { assert, describe, it } from "vitest"

import { accumulateUsage, makeRunUsage, type RunUsage } from "./usage"

const GLM = "z-ai/glm-5.3-flash:nitro"

interface Call {
	readonly model: string
	readonly uncached: number
	readonly cacheRead?: number
	readonly text: number
	readonly reasoning?: number
	/** What the provider reported the call cost, in microdollars; absent when it reported none. */
	readonly costMicrousd?: number
}

const consume = (usage: RunUsage, call: Call) => {
	const cacheRead = call.cacheRead ?? 0
	const reasoning = call.reasoning ?? 0
	const input = call.uncached + cacheRead
	const output = call.text + reasoning
	const delta: RunUsageDelta = {
		modelCalls: 1,
		inputTokens: input,
		outputTokens: output,
		totalTokens: input + output,
		toolCalls: 0,
		costMicrousd: 0,
		usage: new Response.Usage({
			inputTokens: { uncached: call.uncached, total: input, cacheRead },
			outputTokens: { total: output, text: call.text, reasoning },
		}),
		modelUsage: new ModelCallUsage({
			provider: "openrouter",
			model: call.model,
			inputTokens: new InputTokenUsage({
				total: input,
				uncached: call.uncached,
				cacheRead,
				cacheWrite: 0,
			}),
			outputTokens: new OutputTokenUsage({ total: output, text: call.text, reasoning }),
			costMicrousd: call.costMicrousd ?? 0,
			pricingStatus: call.costMicrousd === undefined ? "unknown" : "estimated",
		}),
	}
	return Effect.runPromise(accumulateUsage(usage).consume(delta))
}

describe("AI credit charges", () => {
	it("merges small calls to one model into one charge", async () => {
		const usage = makeRunUsage()
		await consume(usage, { model: GLM, uncached: 3000, text: 100 })
		await consume(usage, { model: GLM, uncached: 4000, text: 200 })

		assert.strictEqual(usage.charges.length, 1)
		assert.strictEqual(usage.charges[0]?.inputTokens, 7000)
		assert.strictEqual(usage.charges[0]?.outputTokens, 300)
	})

	it("keeps a call with no reported cost apart from priced ones, to bill by its tokens", async () => {
		const usage = makeRunUsage()
		await consume(usage, { model: GLM, uncached: 1000, text: 100, costMicrousd: 500 })
		await consume(usage, { model: GLM, uncached: 1000, text: 100 })

		assert.deepEqual(
			Arr.map(usage.charges, (charge) => charge.providerCostMicrousd),
			[500, undefined],
		)
	})
})
