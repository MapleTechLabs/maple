/**
 * Every ceiling a run answers to, in one place.
 *
 * Collected deliberately. These numbers only make sense against each other, and against the two
 * rails outside this file: the product has to stay under `ChatSession`'s `TURN_STALE_MS` watchdog
 * or the Durable Object will declare a *still-running* turn abandoned and write a terminal event
 * underneath it, and `contextTokenLimit` is a hard failure rather than a nudge (see
 * {@link liveContextLimit}).
 *
 * `agentPolicyFor` in `./agents.ts` is the only reader: these are the inputs to an `AgentPolicy`,
 * and the engine enforces them.
 *
 * The numbers below are set from prod, internal org, 2026-09-17..19: per turn p50 343k input
 * tokens and p95 1.16M (max 2.06M); p50 21 tool calls and max 54; the largest single call's input
 * p95 98k and max 140k.
 */

import type * as Duration from "effect/Duration"
export {
	liveContextLimit,
	MAX_LIVE_CONTEXT_TOKENS,
	MODEL_RETRIES,
	REPEATED_TOOL_CALLS,
	TOOL_CONCURRENCY,
} from "@maple/ai-platform/budgets"

/**
 * What one kind of turn may spend.
 *
 * Per agent, because the kinds of turn are not the same work: an unattended pass needs rails that
 * force it to conclude, while an attended chat turn has a person who can stop it.
 */
export interface AgentBudget {
	/** Hard cap on tool calls, and on assistant turns, so a turn can never be stopped for thinking more often than it called a tool. */
	readonly maxToolCalls: number
	/** Wall clock. Held under `ChatSession`'s `TURN_STALE_MS` so the deadline that stops a turn is the turn's own. */
	readonly maxDuration: Duration.Input
	/**
	 * Total tokens, input plus output, the run may consume: a runaway backstop, never a pace.
	 *
	 * The engine counts every re-sent prompt, cache reads included, so this grows with the square of
	 * the run's length and says little about spend. Sized at 800k it stopped a 9-file review after 18
	 * calls (2026-09-24), and the close-out then reported the diff as unread. Every budget therefore
	 * clears `maxToolCalls` calls at a full `MAX_LIVE_CONTEXT_TOKENS` prompt, so tokens never bind
	 * before the call cap or the wall clock does.
	 */
	readonly tokenBudget: number
	/**
	 * Tokens withheld from research calls so one final delivery call stays admissible.
	 *
	 * The engine stops offering tools once the next call would eat into this, then admits the final
	 * call regardless of the budget. Sized as one real call rather than the engine's 4,096 default,
	 * which is smaller than any prompt this agent sends and would let research run to the last token.
	 */
	readonly completionReserveTokens: number
	/**
	 * Append the engine's `<run-status>` line (elapsed time, calls used, a warning at 80% of any
	 * limit) to each model call, so an unattended pass submits before its deadline rather than after.
	 * Only on the outgoing prompt, after the cached prefix.
	 */
	readonly runStatus?: boolean
}

/**
 * An autonomous investigation: a long evidence-gathering pass that must end on `submit_diagnosis`.
 *
 * Runaway guards only, far above the 54 calls the worst observed run made; the wall clock is what
 * ends a stuck pass. A run cost about $0.04 at 79% cache reads (2026-09-19), so a long one is cheap.
 *
 * 15 minutes: at 10, 17% of passes ran out of clock (2026-11-11..16) after 9-17 model calls that
 * spent 90% of the pass streaming at about 45 tokens a second. The 80% warning at 10 minutes left
 * room for one such call; at 12 it leaves room for two.
 */
export const INVESTIGATION_BUDGET: AgentBudget = {
	maxToolCalls: 200,
	maxDuration: "15 minutes",
	tokenBudget: 25_600_000,
	completionReserveTokens: 64_000,
	// Without its clock the pass ran into the 10-minute rail instead of submitting before it.
	runStatus: true,
}

/**
 * An unattended pull request review: read every hunk that adds code, check the warehouse where the
 * diff names a service or an attribute, file one report through `submit_review`.
 *
 * Runaway guards, not a pace: a review that stops early files a partial report, so the wall clock
 * is what bounds a stuck run and nothing else should end one that is still reading.
 */
export const PR_REVIEW_BUDGET: AgentBudget = {
	maxToolCalls: 500,
	// This plus `CLOSE_OUT_MAX_DURATION` and the margin must stay under `TURN_STALE_MS`. 15, as an
	// investigation: a review reasons at high effort, and its children run six minutes each.
	maxDuration: "15 minutes",
	tokenBudget: 64_000_000,
	completionReserveTokens: 48_000,
	runStatus: true,
}

/**
 * The most a close-out run may take, whatever the pass had. One or two calls from the transcript
 * (56-204s observed); the cap is what keeps a pass and its close-out under `TURN_STALE_MS`.
 */
export const CLOSE_OUT_MAX_DURATION: Duration.Input = "5 minutes"

/** An answer on a pull request: narrower than a review, with room to read and to stage a fix. */
export const PR_REPLY_BUDGET: AgentBudget = {
	maxToolCalls: 200,
	maxDuration: "6 minutes",
	tokenBudget: 25_600_000,
	completionReserveTokens: 32_000,
}

/**
 * An attended chat turn, in the app or through a chat connector.
 *
 * Generous on purpose: a real investigation in chat hit the old 40-call, 600k-token rail around
 * its 23rd tool call. Someone is watching and can stop it, so the step cap binds rather than
 * tokens: `tokenBudget` clears `maxToolCalls` calls at a full `MAX_LIVE_CONTEXT_TOKENS` prompt.
 */
export const CHAT_BUDGET: AgentBudget = {
	maxToolCalls: 120,
	maxDuration: "15 minutes",
	tokenBudget: 16_000_000,
	completionReserveTokens: 32_000,
}
