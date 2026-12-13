/**
 * Shared agent loop ceilings reused across `apps/ai` and `apps/security-audit`.
 */

/** Fan-out cap for tool calls issued in the same assistant turn. */
import * as Num from "effect/Number"
import { floor } from "@maple/math"
export const TOOL_CONCURRENCY = 4

/**
 * Consecutive tool-call failures that mean the model is stuck rather than working.
 * Passed as `AgentPolicy.repeatedFailureLimit`.
 */
export const REPEATED_TOOL_CALLS = 5

/**
 * Retries of a model call that failed with a 429 or 5xx before any content streamed.
 */
export const MODEL_RETRIES = 3

/** Default prompt ceiling before compaction triggers on large-context models. */
export const MAX_LIVE_CONTEXT_TOKENS = 128_000
const LIVE_CONTEXT_FRACTION = 0.6

export const liveContextLimit = (modelContextTokens: number, cap: number = MAX_LIVE_CONTEXT_TOKENS): number =>
	Num.ReducerMax.combine(
		1,
		Num.ReducerMin.combine(floor(Num.multiply(modelContextTokens, LIVE_CONTEXT_FRACTION)), cap),
	)
