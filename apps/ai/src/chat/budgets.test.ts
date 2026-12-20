/**
 * The ceilings, pinned against the traffic they were set from.
 *
 * Every number here was chosen from prod (internal org, 2026-09-17..19) and a number chosen from
 * traffic drifts silently when the traffic changes. These tests say what each bound was meant to
 * clear, so raising the model's window or swapping the model cannot quietly disable one again.
 */
import { expect, it } from "vitest"

import { AGENTS, agentPolicyFor } from "./agents"
import {
	CHAT_BUDGET,
	INVESTIGATION_BUDGET,
	liveContextLimit,
	MAX_LIVE_CONTEXT_TOKENS,
	PR_REPLY_BUDGET,
	PR_REVIEW_BUDGET,
} from "./budgets"

/** The window `z-ai/glm-5.3-flash:nitro` reports, which is what made this a bug. */
const GLM_CONTEXT = 1_000_000
/** The largest single model-call prompt observed over the window. */
const WORST_OBSERVED_CALL = 140_464
/** p95 of the same. */
const P95_OBSERVED_CALL = 98_062

it("liveContextLimit", () => {
	/**
	 * The regression this exists for: `contextTokenLimit` was the model's whole window, so a call
	 * would have had to reach a million tokens before compaction ran, and it never did.
	 */
	// is far below the model's own window on a long-context model
	expect.soft(liveContextLimit(GLM_CONTEXT)).toBeLessThan(GLM_CONTEXT / 4)

	// sits above the observed p95 call, so compaction stays exceptional
	expect.soft(liveContextLimit(GLM_CONTEXT)).toBeGreaterThan(P95_OBSERVED_CALL)

	// sits below the worst observed call, so the runaway tail does compact
	expect.soft(liveContextLimit(GLM_CONTEXT)).toBeLessThan(WORST_OBSERVED_CALL)

	/** It is a hard rail: a prompt that cannot be compacted under it fails the run. */
	// leaves a small-window model room for its own output
	expect.soft(liveContextLimit(128_000)).toBeLessThanOrEqual(128_000 * 0.75)

	// never exceeds the absolute cap, whatever the model claims
	expect.soft(liveContextLimit(10_000_000)).toBe(MAX_LIVE_CONTEXT_TOKENS)
})

it("agent budgets", () => {
	/**
	 * A chat turn hit a 600k rail at 23 tool calls, and a review hit 800k at 18: tokens count every
	 * re-sent prompt, so the step cap or the wall clock must bind first on every agent.
	 */
	// lets every turn reach its step cap at a full live context
	for (const budget of [CHAT_BUDGET, INVESTIGATION_BUDGET, PR_REVIEW_BUDGET, PR_REPLY_BUDGET]) {
		expect.soft(budget.tokenBudget).toBeGreaterThanOrEqual(budget.maxToolCalls * MAX_LIVE_CONTEXT_TOKENS)
	}

	/** p95 turn was 1.16M tokens: the budget is meant to catch the tail, not ordinary work. */
	// leaves the median investigation untouched
	expect.soft(INVESTIGATION_BUDGET.tokenBudget).toBeGreaterThan(343_128 * 2)

	/** The engine admits the final call regardless, but research must stop with real room left. */
	// reserves more than one observed prompt for the closing call
	expect.soft(INVESTIGATION_BUDGET.completionReserveTokens).toBeGreaterThan(54_627)

	// reserves less than the budget it is carved from
	for (const budget of [CHAT_BUDGET, INVESTIGATION_BUDGET]) {
		expect.soft(budget.completionReserveTokens).toBeLessThan(budget.tokenBudget)
	}
})

it("agentPolicyFor", () => {
	/** It ignored its agent argument until 2026-09-20, so every surface got the same rail. */
	// reads the agent's own budget rather than one shared number
	const investigate = agentPolicyFor(AGENTS.investigate, GLM_CONTEXT)
	const chat = agentPolicyFor(AGENTS.default, GLM_CONTEXT)
	expect.soft(investigate.maxToolCalls).not.toBe(chat.maxToolCalls)
	expect.soft(investigate.tokenBudget).not.toBe(chat.tokenBudget)

	// derives the context limit instead of passing the window through
	expect
		.soft(agentPolicyFor(AGENTS.investigate, GLM_CONTEXT).contextTokenLimit)
		.toBe(liveContextLimit(GLM_CONTEXT))
})
