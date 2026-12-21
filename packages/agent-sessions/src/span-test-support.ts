// Span builders for the colocated tests in this directory.
//
// The real shape has a dozen required fields and a sixty-five-key `genAi` bag,
// so a test that spelled one out per span would be unreadable and would say
// nothing about the rule under test. Everything here defaults to "an ordinary
// AI span", stamped as the ingest gateway would; each test overrides only the
// attribute its rule reads.

import type { AiSessionGenAiValues, AiSessionSpan } from "@maple/domain/http/ai-sessions"
import { formatWarehouseDateTimeMs } from "@maple/query-engine"
import { Number as Num, Array as Arr, Option } from "effect"

/** Session start, fixed so offsets in the tests read as seconds into the session. */
export const T0 = Date.UTC(2026, 7, 19, 10, 0, 0)

const at = (offsetMs: number): string => formatWarehouseDateTimeMs(Num.sum(T0, offsetMs))

/** Builder input: a field left undefined takes the default below, as tests pass maybe-values through. */
interface SpanInput {
	readonly spanId: string
	readonly parentSpanId?: string | undefined
	readonly traceId?: string | undefined
	/** Milliseconds after `T0`. */
	readonly startMs: number
	readonly durationMs: number
	readonly spanName?: string | undefined
	readonly spanKind?: string | undefined
	readonly serviceName?: string | undefined
	readonly statusCode?: string | undefined
	readonly statusMessage?: string | undefined
	readonly isAiSpan?: boolean | undefined
	readonly vendorId?: string | undefined
	readonly sessionId?: string | undefined
	readonly genAi?: AiSessionGenAiValues | undefined
}

export function makeSpan(input: SpanInput): AiSessionSpan {
	return {
		traceId: input.traceId ?? "trace-1",
		spanId: input.spanId,
		parentSpanId: input.parentSpanId ?? "",
		spanName: input.spanName ?? "gen_ai.chat",
		spanKind: input.spanKind ?? "Internal",
		serviceName: input.serviceName ?? "agent-runner",
		timestamp: at(input.startMs),
		durationMs: input.durationMs,
		statusCode: input.statusCode ?? "Unset",
		statusMessage: input.statusMessage ?? "",
		// The server derives this rather than accepting it, so the default follows
		// the same evidence: a vendor stamp or decoded gen_ai attributes.
		isAiSpan: input.isAiSpan ?? (input.vendorId !== undefined || input.genAi !== undefined),
		...Option.match(Option.fromUndefinedOr(input.vendorId), {
			onNone: () => undefined,
			onSome: (vendorId) => ({ vendorId }),
		}),
		...Option.match(Option.fromUndefinedOr(input.sessionId), {
			onNone: () => undefined,
			onSome: (sessionId) => ({ sessionId }),
		}),
		genAi: input.genAi ?? {},
	}
}

/** A span the gateway classified, with its error verdict where the span failed
 *  by its status or `error.type` (`apps/ingest/src/ai_session/facts.rs`). */
function stamped(input: SpanInput, spanName: string, genAi: AiSessionGenAiValues): AiSessionSpan {
	const failed = input.statusCode === "Error" || (genAi.errorType ?? "") !== ""
	return makeSpan({
		...input,
		spanName: input.spanName ?? spanName,
		genAi: { ...(failed && { mapleError: 1 }), ...genAi },
	})
}

/** A model call. Usage goes in `genAi` as the gateway's `maple*` buckets. */
export function llmSpan({
	model,
	ttftSeconds,
	...input
}: SpanInput & {
	readonly model?: string | undefined
	readonly ttftSeconds?: number | undefined
}): AiSessionSpan {
	return stamped(input, "chat", {
		operationName: "chat",
		mapleLlmCall: 1,
		...Option.match(Option.fromUndefinedOr(model), {
			onNone: () => undefined,
			onSome: (model) => ({ responseModel: model }),
		}),
		...Option.match(Option.fromUndefinedOr(ttftSeconds), {
			onNone: () => undefined,
			onSome: (ttftSeconds) => ({ responseTimeToFirstChunk: ttftSeconds }),
		}),
		...input.genAi,
	})
}

export function toolSpan({ toolName, ...input }: SpanInput & { readonly toolName?: string }): AiSessionSpan {
	return stamped(input, "execute_tool", {
		operationName: "execute_tool",
		mapleLlmCall: 0,
		mapleToolCall: 1,
		toolName: toolName ?? "read_file",
		...input.genAi,
	})
}

export function agentSpan({
	agentName,
	...input
}: SpanInput & { readonly agentName?: string }): AiSessionSpan {
	return stamped(input, "invoke_agent", {
		operationName: "invoke_agent",
		mapleLlmCall: 0,
		agentName: agentName ?? "billing-agent",
		...input.genAi,
	})
}

interface OtelTextPart {
	readonly type: "text"
	readonly content: string
}

interface OtelMessage {
	readonly role: string
	readonly parts: readonly OtelTextPart[]
}

/** An OTel `gen_ai.input.messages` value: a system message and the user turns. */
export function userMessages(...texts: readonly string[]): readonly OtelMessage[] {
	return [
		{ role: "system", parts: [{ type: "text", content: "you are a helpful agent" }] },
		...Arr.map(texts, (text): OtelMessage => ({
			role: "user",
			parts: [{ type: "text", content: text }],
		})),
	]
}

/**
 * A LangGraph ReAct thread through the OpenInference LangChain instrumentor,
 * one trace per invoke, each invoke passing the whole conversation so far (as
 * captured from blind-py-langchain). The agent root records only the first
 * message of its input — nothing on turn 1, the thread's opening prompt on every
 * later turn — while each `ChatOpenAI` call carries the full history ending on
 * the turn's prompt.
 */
export function langGraphThreadSpans(prompts: readonly string[]): readonly AiSessionSpan[] {
	const user = (content: string): OtelMessage => ({ role: "user", parts: [{ type: "text", content }] })
	const reply = (turn: number): OtelMessage => ({
		role: "assistant",
		parts: [{ type: "text", content: `answer ${Num.increment(turn)}` }],
	})
	return Arr.flatMap(prompts, (prompt, turn) => {
		const traceId = `trace-${Num.increment(turn)}`
		const startMs = Num.multiply(turn, 10_000)
		const history = Arr.flatMap(prompts.slice(0, turn), (earlier, i) => [user(earlier), reply(i)])
		return [
			agentSpan({
				spanId: `agent-${Num.increment(turn)}`,
				traceId,
				spanName: "ReAct Agent",
				startMs,
				durationMs: 3_000,
				vendorId: "langchain",
				agentName: "ReAct Agent",
				genAi: turn === 0 ? {} : { inputMessages: [user(Arr.getUnsafe(prompts, 0))] },
			}),
			makeSpan({
				spanId: `call-model-${Num.increment(turn)}`,
				parentSpanId: `agent-${Num.increment(turn)}`,
				traceId,
				spanName: "call_model",
				startMs: Num.increment(startMs),
				durationMs: 2_000,
				vendorId: "langchain",
				genAi: { operationName: "invoke_workflow", mapleLlmCall: 0 },
			}),
			llmSpan({
				spanId: `chat-${Num.increment(turn)}`,
				parentSpanId: `call-model-${Num.increment(turn)}`,
				traceId,
				spanName: "ChatOpenAI",
				startMs: Num.sum(startMs, 200),
				durationMs: 1_500,
				vendorId: "langchain",
				model: "openai/gpt-5-mini",
				genAi: {
					inputMessages: [...userMessages(), ...history, user(prompt)],
					outputMessages: [reply(turn)],
				},
			}),
		]
	})
}
