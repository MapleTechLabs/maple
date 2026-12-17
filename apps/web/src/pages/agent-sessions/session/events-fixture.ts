/**
 * A short support session from an SDK that captures prompts and replies as events, not as span
 * attributes. Its messages are in the shape the server builds from one event per message (chat
 * messages with `content` and `tool_calls`), which `ai-content-events.test.ts` pins.
 */
import type { AiSessionGenAiValues, AiSessionSpan } from "@maple/domain/http"
import { agentSpan, llmSpan, toolSpan } from "@maple/agent-sessions/testing"
import { Array as Arr } from "effect"

const SYSTEM = { role: "system", content: "You are a support agent for an online shop. Be brief." }
const ASK = { role: "user", content: "Where is order 4812? It was due yesterday." }
const LOOKUP = {
	role: "assistant",
	tool_calls: [
		{
			id: "call_lookup_1",
			type: "function",
			function: { name: "lookup_order", arguments: '{"order_id":"4812"}' },
		},
	],
}
const LOOKUP_RESULT = {
	role: "tool",
	tool_call_id: "call_lookup_1",
	content: '{"status":"in_transit","carrier":"DHL","eta":"2026-08-20"}',
}
const ANSWER = {
	role: "assistant",
	content:
		"Order 4812 is in transit with DHL and is now due on 20 August, one day late. I can refund the shipping fee if you like.",
	finish_reason: "stop",
}
const FOLLOW_UP = { role: "user", content: "Yes, refund the shipping please." }
const REFUND = {
	role: "assistant",
	content: "Done. The 4.90 shipping fee goes back to your card within three days.",
	finish_reason: "stop",
}

const usage = (input: number, output: number, cost: number): AiSessionGenAiValues => ({
	mapleInputTokens: input,
	mapleOutputTokens: output,
	mapleCost: cost,
})

const MODEL = "gpt-4.1-mini"
const VENDOR = "otel_genai"

const spans = (): ReadonlyArray<AiSessionSpan> => [
	agentSpan({
		spanId: "ev-agent-1",
		traceId: "trace-events-1",
		startMs: 0,
		durationMs: 6_200,
		agentName: "support-agent",
		serviceName: "support",
		vendorId: VENDOR,
	}),
	llmSpan({
		spanId: "ev-llm-1",
		parentSpanId: "ev-agent-1",
		traceId: "trace-events-1",
		startMs: 100,
		durationMs: 1_400,
		spanName: `chat ${MODEL}`,
		model: MODEL,
		serviceName: "support",
		vendorId: VENDOR,
		genAi: {
			...usage(412, 28, 0.0002),
			inputMessages: [SYSTEM, ASK],
			outputMessages: [{ ...LOOKUP, finish_reason: "tool_calls" }],
		},
	}),
	toolSpan({
		spanId: "ev-tool-1",
		parentSpanId: "ev-agent-1",
		traceId: "trace-events-1",
		startMs: 1_600,
		durationMs: 900,
		toolName: "lookup_order",
		serviceName: "support",
		vendorId: VENDOR,
	}),
	llmSpan({
		spanId: "ev-llm-2",
		parentSpanId: "ev-agent-1",
		traceId: "trace-events-1",
		startMs: 2_600,
		durationMs: 3_400,
		spanName: `chat ${MODEL}`,
		model: MODEL,
		serviceName: "support",
		vendorId: VENDOR,
		genAi: {
			...usage(498, 61, 0.0003),
			inputMessages: [SYSTEM, ASK, LOOKUP, LOOKUP_RESULT],
			outputMessages: [ANSWER],
		},
	}),
	agentSpan({
		spanId: "ev-agent-2",
		traceId: "trace-events-2",
		startMs: 48_000,
		durationMs: 2_300,
		agentName: "support-agent",
		serviceName: "support",
		vendorId: VENDOR,
	}),
	llmSpan({
		spanId: "ev-llm-3",
		parentSpanId: "ev-agent-2",
		traceId: "trace-events-2",
		startMs: 48_100,
		durationMs: 2_100,
		spanName: `chat ${MODEL}`,
		model: MODEL,
		serviceName: "support",
		vendorId: VENDOR,
		genAi: {
			...usage(590, 24, 0.0003),
			inputMessages: [SYSTEM, ASK, LOOKUP, LOOKUP_RESULT, ANSWER, FOLLOW_UP],
			outputMessages: [REFUND],
		},
	}),
]

/** The session as it reads now: each call's messages come from its events. */
export const buildEventContentFixture = (): ReadonlyArray<AiSessionSpan> => spans()

/** The same session as it read before: the span attributes hold no message, so nothing was shown. */
export const buildEventContentUnreadFixture = (): ReadonlyArray<AiSessionSpan> =>
	Arr.map(spans(), (span) => {
		const { inputMessages: _input, outputMessages: _output, ...genAi } = span.genAi
		return { ...span, genAi }
	})
