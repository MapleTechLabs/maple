import { assert, it } from "@effect/vitest"
import { DEFAULT_AUDIT_MODELS } from "@maple/domain/security-audit"
import { agentPrices, expectedAgentUsd, minimumRunUsd, planUsd } from "./audit-budget"

const FEE = 0.02

it("prices agents from the run's models, then from what its own agents cost", () => {
	const usual = expectedAgentUsd(DEFAULT_AUDIT_MODELS.us)
	const strongHunter = expectedAgentUsd({
		discovery: "anthropic/claude-sonnet-5.6",
		validation: "anthropic/claude-haiku-5.5",
	})
	// Only the stage whose model changed moves, with its list price.
	assert.isAbove(strongHunter.hunter, usual.hunter * 10)
	assert.isBelow(strongHunter["candidate-verifier"], usual["candidate-verifier"] / 10)
	// A model the catalogue does not list is priced as the default.
	assert.deepStrictEqual(expectedAgentUsd({ discovery: "acme/unknown", validation: "acme/unknown" }), usual)

	const before = agentPrices(usual, [], FEE)
	const costly = Array.from({ length: 30 }, () => ({ role: "hunter", costUsd: 0.5 }))
	const after = agentPrices(usual, [...costly, { role: null, costUsd: 9 }], FEE)
	assert.isAbove(before.hunter, usual.hunter)
	assert.isAbove(after.hunter, 0.5)
	assert.strictEqual(after.critic, before.critic)
	assert.strictEqual(planUsd(before, { hunter: 2, critic: 1 }), before.hunter * 2 + before.critic)
})

it("asks for less to start a quick audit, and more on dearer models", () => {
	const usual = DEFAULT_AUDIT_MODELS.us
	const deep = minimumRunUsd(usual, "deep", FEE)
	assert.isBelow(minimumRunUsd(usual, "quick", FEE), deep)
	assert.isAbove(minimumRunUsd({ ...usual, discovery: "anthropic/claude-sonnet-5.6" }, "deep", FEE), deep)
	assert.isAtMost(deep, 10)
})
