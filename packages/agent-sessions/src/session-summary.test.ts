import { describe, expect, it } from "vitest"

import { agentSpan, llmSpan, makeSpan, toolSpan } from "./span-test-support"
import { buildSessionTurns } from "./session-turns"
import { buildSessionSummary, countTurnTokens, type AgentTimeKind } from "./session-summary"
import { Array as Arr, Option } from "effect"

const SECOND = 1000
const MINUTE = 60 * SECOND

const summarize = (spans: Parameters<typeof buildSessionTurns>[0]) =>
	buildSessionSummary({ spans, turns: buildSessionTurns(spans) })

const segment = (
	segments: readonly { readonly kind: AgentTimeKind; readonly ms: number }[],
	kind: AgentTimeKind,
) =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(segments, (entry) => entry.kind === kind),
			(entry) => entry.ms,
		),
	)

it("buildSessionSummary — time", () => {
	{
		// splits a streaming call into time to first token and the rest
		const summary = summarize([
			llmSpan({ spanId: "llm", startMs: 0, durationMs: 10 * SECOND, ttftSeconds: 4 }),
		])

		expect.soft(segment(summary.agentTime.segments, "ttft")).toBe(4 * SECOND)
		expect.soft(segment(summary.agentTime.segments, "inference")).toBe(6 * SECOND)
	}
	{
		// omits the time-to-first-token segment when no vendor reported one
		const summary = summarize([llmSpan({ spanId: "llm", startMs: 0, durationMs: 10 * SECOND })])

		expect.soft(segment(summary.agentTime.segments, "ttft")).toBeUndefined()
	}
})

it("buildSessionSummary — tokens and models", () => {
	{
		// sums the five disjoint buckets and the cost the gateway stamped
		const summary = summarize([
			agentSpan({ spanId: "agent", startMs: 0, durationMs: 5 * SECOND }),
			llmSpan({
				spanId: "chat",
				parentSpanId: "agent",
				startMs: SECOND,
				durationMs: SECOND,
				genAi: {
					mapleInputTokens: 18,
					mapleCacheReadTokens: 200,
					mapleOutputTokens: 20,
					mapleReasoningTokens: 8,
					mapleCost: 0.002,
				},
			}),
		])

		expect.soft(summary.tokens).toEqual({
			input: 18,
			cacheRead: 200,
			cacheWrite: 0,
			output: 20,
			reasoning: 8,
			total: 246,
		})
		expect.soft(summary.cost).toBe(0.002)
	}
	{
		// counts the gateway cost eve stamps on the step above its model call
		// eve on Vercel AI Gateway: the cost is on `agent.step`, the tokens on
		// its `chat` call.
		const summary = summarize([
			agentSpan({
				spanId: "turn",
				startMs: 0,
				durationMs: 3 * SECOND,
			}),
			makeSpan({
				spanId: "step",
				parentSpanId: "turn",
				spanName: "agent.step",
				startMs: 0,
				durationMs: 2 * SECOND,
				genAi: {
					operationName: "workflow",
					mapleLlmCall: 0,
					mapleCost: 0.0004263,
				},
			}),
			llmSpan({
				spanId: "chat",
				parentSpanId: "step",
				startMs: 0,
				durationMs: 2 * SECOND,
				genAi: { mapleInputTokens: 2700, mapleOutputTokens: 50 },
			}),
		])

		expect.soft(summary.cost).toBe(0.0004263)
		expect.soft(summary.tokens.total).toBe(2750)
		expect.soft(summary.work.llmCalls).toBe(1)
	}
	{
		// keeps what an outer model call reported above the children that reported
		const openrouter = { vendorId: "openrouter" } as const
		const summary = summarize([
			// OpenRouter Broadcast's `LLM Generation` over the model spans beneath
			// it, the middle one carrying no usage at all — its tokens survive as
			// the generation's excess.
			llmSpan({
				...openrouter,
				spanId: "llm-generation",
				spanName: "LLM Generation",
				startMs: 0,
				durationMs: 10 * SECOND,
				genAi: { mapleInputTokens: 300, mapleOutputTokens: 30 },
			}),
			llmSpan({
				...openrouter,
				spanId: "a",
				parentSpanId: "llm-generation",
				spanName: "generation",
				startMs: 0,
				durationMs: SECOND,
				genAi: { mapleInputTokens: 100, mapleOutputTokens: 10 },
			}),
			llmSpan({
				...openrouter,
				spanId: "b",
				parentSpanId: "llm-generation",
				spanName: "generation",
				startMs: 2 * SECOND,
				durationMs: SECOND,
			}),
			llmSpan({
				...openrouter,
				spanId: "c",
				parentSpanId: "llm-generation",
				spanName: "generation",
				startMs: 4 * SECOND,
				durationMs: SECOND,
				genAi: { mapleInputTokens: 100, mapleOutputTokens: 10 },
			}),
		])

		expect.soft(summary.tokens.input).toBe(300)
		expect.soft(summary.tokens.output).toBe(30)
	}
	{
		// gives no model row to usage that names no model, and still counts its tokens
		const summary = summarize([
			agentSpan({ spanId: "agent", startMs: 0, durationMs: 5 * SECOND }),
			llmSpan({
				spanId: "llm-1",
				parentSpanId: "agent",
				startMs: SECOND,
				durationMs: SECOND,
				genAi: { mapleInputTokens: 1000, mapleOutputTokens: 100 },
			}),
		])

		expect.soft(summary.models).toEqual([])
		expect.soft(summary.tokens.input).toBe(1000)
	}
})

it("buildSessionSummary — one call, several observations", () => {
	{
		// counts a call observed by the app and by a gateway once, at the larger claim
		// OpenRouter Broadcast forwards its own trace of the call into the same
		// session: same response id, the gateway pricing what the app could not.
		const summary = summarize([
			llmSpan({
				spanId: "app",
				startMs: 0,
				durationMs: SECOND,
				vendorId: "maple",
				genAi: {
					requestModel: "z-ai/glm-5.3-flash:nitro",
					responseId: "gen-1",
					mapleInputTokens: 100,
					mapleOutputTokens: 10,
				},
			}),
			llmSpan({
				spanId: "gateway",
				traceId: "trace-gateway",
				startMs: 500,
				durationMs: SECOND,
				vendorId: "openrouter",
				genAi: {
					requestModel: "z-ai/glm-5.3-flash",
					responseId: "gen-1",
					mapleInputTokens: 100,
					mapleOutputTokens: 10,
					mapleCost: 0.01,
				},
			}),
			// The gateway's provider attempt under its own span: a model span that
			// reports nothing while its parent does — the same call, not another.
			llmSpan({
				spanId: "attempt",
				traceId: "trace-gateway",
				parentSpanId: "gateway",
				startMs: 600,
				durationMs: 100,
				vendorId: "openrouter",
				genAi: { responseId: "gen-1:attempt-0" },
			}),
		])

		expect.soft(summary.tokens.total).toBe(110)
		expect.soft(summary.cost).toBe(0.01)
		expect.soft(summary.work.llmCalls).toBe(1)
		// The app's span represents the call and carries the gateway's price, so
		// the per-model row adds up to the session's cost.
		expect
			.soft(
				Arr.map(summary.models, (model) => [
					model.model,
					model.llmCalls,
					model.tokens.total,
					model.cost,
				]),
			)
			.toEqual([["z-ai/glm-5.3-flash:nitro", 1, 110, 0.01]])
	}
	{
		// counts a failed call that reported no usage, and not an outer call its children account for
		const openrouter = { vendorId: "openrouter" } as const
		const summary = summarize([
			// OpenRouter Broadcast's `LLM Generation` restating the two model
			// spans beneath it.
			llmSpan({
				...openrouter,
				spanId: "llm-generation",
				spanName: "LLM Generation",
				startMs: 0,
				durationMs: 3 * SECOND,
				genAi: { requestModel: "gpt-5", mapleInputTokens: 20, mapleOutputTokens: 2 },
			}),
			llmSpan({
				...openrouter,
				spanId: "generation-1",
				parentSpanId: "llm-generation",
				spanName: "generation",
				startMs: 0,
				durationMs: SECOND,
				genAi: { requestModel: "gpt-5", mapleInputTokens: 10, mapleOutputTokens: 1 },
			}),
			llmSpan({
				...openrouter,
				spanId: "generation-2",
				parentSpanId: "llm-generation",
				spanName: "generation",
				startMs: SECOND,
				durationMs: SECOND,
				genAi: { requestModel: "gpt-5", mapleInputTokens: 10, mapleOutputTokens: 1 },
			}),
			// A call that died before usage came back.
			llmSpan({
				spanId: "failed",
				startMs: 5 * SECOND,
				durationMs: SECOND,
				statusCode: "Error",
				genAi: { requestModel: "gpt-5" },
			}),
		])

		expect.soft(summary.work.llmCalls).toBe(3)
		expect.soft(summary.tokens.total).toBe(22)
	}
})

/** Two turns, each with its own model call reporting its own usage. */
const perCall = [
	agentSpan({ spanId: "a1", startMs: 0, durationMs: 10 * SECOND }),
	llmSpan({
		spanId: "l1",
		parentSpanId: "a1",
		startMs: SECOND,
		durationMs: SECOND,
		genAi: { mapleInputTokens: 100, mapleOutputTokens: 10 },
	}),
	agentSpan({ spanId: "a2", startMs: 5 * MINUTE, durationMs: 10 * SECOND }),
	llmSpan({
		spanId: "l2",
		parentSpanId: "a2",
		startMs: 5 * MINUTE + SECOND,
		durationMs: SECOND,
		genAi: { mapleInputTokens: 200, mapleOutputTokens: 20 },
	}),
]

/**
 * Aggregate-only: one long-lived span reports the whole session's usage while
 * the model calls beneath it report none, and it outlives the turn it started
 * in. Turns come from the conversation ids on the calls.
 */
const aggregateOnly = [
	llmSpan({
		spanId: "root",
		startMs: 0,
		durationMs: 5 * MINUTE + 10 * SECOND,
		genAi: { mapleInputTokens: 5000, mapleOutputTokens: 500 },
	}),
	llmSpan({
		spanId: "l1",
		parentSpanId: "root",
		startMs: SECOND,
		durationMs: SECOND,
		genAi: { conversationId: "turn-1" },
	}),
	llmSpan({
		spanId: "l2",
		parentSpanId: "root",
		startMs: 5 * MINUTE,
		durationMs: 2 * SECOND,
		genAi: { conversationId: "turn-2" },
	}),
]

it("buildSessionSummary — token reporting", () => {
	{
		// is none when nothing reported usage
		const summary = summarize([
			agentSpan({ spanId: "agent", startMs: 0, durationMs: SECOND }),
			llmSpan({ spanId: "llm", parentSpanId: "agent", startMs: 0, durationMs: SECOND }),
		])

		expect.soft(summary.tokenReporting).toBe("none")
	}

	// is per-call when each model call reported its own
	expect.soft(summarize(perCall).tokenReporting).toBe("per-call")

	{
		// is roll-up when a model call restates what the calls beneath it reported
		const summary = summarize([
			llmSpan({
				spanId: "agent",
				startMs: 0,
				durationMs: 10 * SECOND,
				genAi: { mapleInputTokens: 300, mapleOutputTokens: 30 },
			}),
			llmSpan({
				spanId: "a",
				parentSpanId: "agent",
				startMs: 0,
				durationMs: SECOND,
				genAi: { mapleInputTokens: 100, mapleOutputTokens: 10 },
			}),
			llmSpan({
				spanId: "b",
				parentSpanId: "agent",
				startMs: 2 * SECOND,
				durationMs: SECOND,
				genAi: { mapleInputTokens: 200, mapleOutputTokens: 20 },
			}),
		])

		expect.soft(summary.tokenReporting).toBe("roll-up")
	}
	{
		// is session-level when the only reporter covers more than one turn
		const summary = summarize(aggregateOnly)

		expect.soft(summary.tokenReporting).toBe("session-level")
		// The session total is still right — it is the turns that cannot have it.
		expect.soft(summary.tokens.total).toBe(5500)
	}
})

it("countTurnTokens", () => {
	{
		// adds up to the session total when every call reported its own usage
		const turns = buildSessionTurns(perCall)

		expect.soft(Arr.map(turns, (turn) => countTurnTokens(turn, turns).total)).toEqual([110, 220])
		expect.soft(summarize(perCall).tokens.total).toBe(330)
	}
	{
		// counts a duplicated span row once, as the session total does
		// A page-overlapping read repeats a row (`session-transcript.ts` dedupes by
		// id for the same reason); both totals are keyed by span id.
		const duplicated = [...perCall, { ...Arr.getUnsafe(perCall, 1) }]
		const turns = buildSessionTurns(duplicated)
		const total = Arr.reduce(turns, 0, (sum, turn) => sum + countTurnTokens(turn, turns).total)

		expect.soft(total).toBe(summarize(duplicated).tokens.total)
		expect.soft(total).toBe(330)
	}
	{
		// credits no turn with a reporter that spans several of them
		// Regression: time-partitioned assignment put the whole session's 5,500
		// tokens on turn 1 and left turn 2 reading zero.
		const turns = buildSessionTurns(aggregateOnly)

		expect.soft(turns).toHaveLength(2)
		expect.soft(Arr.map(turns, (turn) => countTurnTokens(turn, turns).total)).toEqual([0, 0])
	}
})

describe("buildSessionSummary — cost", () => {
	it("is undefined when no span reported a cost, whatever the tokens say", () => {
		const summary = summarize([
			agentSpan({ spanId: "agent", startMs: 0, durationMs: SECOND }),
			llmSpan({
				spanId: "llm",
				parentSpanId: "agent",
				startMs: 0,
				durationMs: SECOND,
				genAi: { mapleInputTokens: 1000, mapleOutputTokens: 100 },
			}),
		])
		expect(summary.cost).toBeUndefined()
	})
})

it("buildSessionSummary — work and failures", () => {
	// The error-tag chain is not the message: an integrations error tag on an
	// upstream 500 is the tool failing, not an integration that is missing.
	{
		// classifies a tool failure on its words, not on its error tags
		const summary = summarize([
			toolSpan({
				spanId: "t-500",
				startMs: 0,
				durationMs: SECOND,
				toolName: "sandbox_grep",
				statusCode: "Error",
				statusMessage:
					"Tool failed: @maple/http/errors/IntegrationsUpstreamError: GitHub returned 500 Internal Server Error",
			}),
			toolSpan({
				spanId: "t-required",
				startMs: 2 * SECOND,
				durationMs: SECOND,
				toolName: "read_source_file",
				statusCode: "Error",
				statusMessage: "Tool failed: The GitHub integration is required for this tool",
			}),
			toolSpan({
				spanId: "t-schema",
				startMs: 4 * SECOND,
				durationMs: SECOND,
				toolName: "query_data",
				statusCode: "Error",
				statusMessage:
					'Tool failed: Invalid parameters: SchemaError(Missing key\n  at ["integration"])',
			}),
		])

		expect
			.soft(Arr.map(summary.failureGroups, (group) => group.label).sort())
			.toEqual([
				"error · sandbox_grep",
				"tool_arguments · query_data",
				"tool_unavailable · read_source_file",
			])
	}
	{
		// counts a refusal seen by the app and by a gateway mirror once
		const summary = summarize([
			llmSpan({
				spanId: "app",
				startMs: 0,
				durationMs: SECOND,
				genAi: { responseId: "gen-1", responseFinishReasons: ["content_filter"] },
			}),
			llmSpan({
				spanId: "mirror",
				traceId: "mirror",
				vendorId: "openrouter",
				spanName: "LLM Generation",
				startMs: 0,
				durationMs: SECOND,
				genAi: { responseId: "gen-1", responseFinishReasons: ["content_filter"] },
			}),
		])

		expect.soft(summary.failures).toEqual({ errors: 0, rateLimited: 0, contextExceeded: 0, refusals: 1 })
	}
})
