import { describe, expect, it } from "vitest"
import { mapAiSpan, resolveAiIntegration } from "./ai-integrations"

import type { AiSessionSpansOutput } from "./ai-sessions"

const row = (vendorId: string, spanAttributes: Record<string, string>): AiSessionSpansOutput => ({
	traceId: "a1e33a5cc671a33952cc0e1117701290",
	spanId: "a2d0b69ed027b25b",
	parentSpanId: "2bafd07bbfb0eeb3",
	spanName: "ai.eve.turn",
	spanKind: "Internal",
	serviceName: "maple-slack-agent",
	durationMs: 3632.565327,
	statusCode: "Unset",
	statusMessage: "",
	timestamp: "2026-08-12 15:19:41.626000000",
	spanAttributes: { ...spanAttributes, "maple_ai.vendor.id": vendorId, "maple_ai.vendor.version": "0" },
})

describe("vercel_ai_sdk", () => {
	it("reads the older ai.* keys the default integration knows nothing about", () => {
		const mapped = mapAiSpan(
			row("vercel_ai_sdk", {
				"ai.usage.cachedInputTokens": "4924",
				"ai.model.id": "openai/gpt-5.6-luna",
				"ai.model.provider": "openrouter",
				"ai.response.finishReason": "stop",
			}),
		)

		expect(mapped.genAi.usageCacheReadInputTokens).toBe(4924)
		expect(mapped.genAi.requestModel).toBe("openai/gpt-5.6-luna")
		expect(mapped.genAi.providerName).toBe("openrouter")
		expect(mapped.genAi.responseFinishReasons).toEqual(["stop"])
		expect(resolveAiIntegration("vercel_ai_sdk").id).toBe("vercel_ai_sdk")
	})
})

describe("openinference", () => {
	it("is registered under every vendor id the gateway stamps from an OpenInference scope", () => {
		// Same dialect, several detection paths: the OpenAI instrumentor by name,
		// the framework instrumentors by their scope, and the generic bucket for
		// any other `openinference.instrumentation.*` scope.
		for (const vendorId of [
			"openinference-openai",
			"unknown:openinference",
			"agno",
			"crewai",
			"dspy",
			"google_adk",
			"haystack",
			"langchain",
			"llamaindex",
			"openai_agents_sdk",
			"pydantic_ai",
			"smolagents",
		] as const) {
			expect.soft(resolveAiIntegration(vendorId).id).toBe("openinference")
		}
		{
			// rebuilds the flattened llm.*_messages keys every Python instrumentor writes
			// Trimmed from a smolagents `OpenAIModel.generate` span, whose `input.value`
			// is a Python repr. The flattened keys win over it.
			const mapped = mapAiSpan(
				row("smolagents", {
					"openinference.span.kind": "LLM",
					"input.value": "{'messages': [ChatMessage(role=<MessageRole.USER: 'user'>, ...)]}",
					"llm.input_messages.0.message.role": "system",
					"llm.input_messages.0.message.contents.0.message_content.type": "text",
					"llm.input_messages.0.message.contents.0.message_content.text":
						"You are an expert assistant.",
					"llm.input_messages.1.message.role": "user",
					"llm.input_messages.1.message.contents.0.message_content.type": "text",
					"llm.input_messages.1.message.contents.0.message_content.text":
						"New task:\nWhat is 17 * 23?",
					"llm.input_messages.2.message.role": "tool",
					"llm.input_messages.2.message.tool_call_id": "call_d16tV0btWCxROGExXHu2d1nl",
					"llm.input_messages.2.message.content": "391",
					"llm.input_messages.10.message.role": "user",
					"llm.input_messages.10.message.content": "the eleventh message sorts last",
					"llm.output_messages.0.message.role": "assistant",
					"llm.output_messages.0.message.tool_calls.0.tool_call.id":
						"call_Mx0pfPCI8tppc9j4qopqc08x",
					"llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "final_answer",
					"llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments":
						'{"answer":"391"}',
				}),
			)

			expect.soft(mapped.genAi.inputMessages).toEqual([
				{ role: "system", content: [{ type: "text", text: "You are an expert assistant." }] },
				{ role: "user", content: [{ type: "text", text: "New task:\nWhat is 17 * 23?" }] },
				{ role: "tool", tool_call_id: "call_d16tV0btWCxROGExXHu2d1nl", content: "391" },
				{ role: "user", content: "the eleventh message sorts last" },
			])
			expect.soft(mapped.genAi.outputMessages).toEqual([
				{
					role: "assistant",
					tool_calls: [
						{
							id: "call_Mx0pfPCI8tppc9j4qopqc08x",
							function: { name: "final_answer", arguments: '{"answer":"391"}' },
						},
					],
				},
			])

			// llamaindex writes an empty text part beside its tool calls; it is no part.
			const empty = mapAiSpan(
				row("llamaindex", {
					"openinference.span.kind": "LLM",
					"llm.output_messages.0.message.role": "assistant",
					"llm.output_messages.0.message.contents.0.message_content.type": "text",
					"llm.output_messages.0.message.contents.0.message_content.text": "",
					"llm.output_messages.0.message.tool_calls.0.tool_call.id": "call_1",
					"llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "get_weather",
				}),
			)
			expect
				.soft(empty.genAi.outputMessages)
				.toEqual([
					{ role: "assistant", tool_calls: [{ id: "call_1", function: { name: "get_weather" } }] },
				])

			// The GenAI dual-write, where present, still wins.
			const dual = mapAiSpan(
				row("smolagents", {
					"gen_ai.input.messages":
						'[{"role":"user","parts":[{"type":"text","content":"canonical"}]}]',
					"llm.input_messages.0.message.role": "user",
					"llm.input_messages.0.message.content": "dialect",
				}),
			)
			expect
				.soft(dual.genAi.inputMessages)
				.toEqual([{ role: "user", parts: [{ type: "text", content: "canonical" }] }])
		}
		{
			// still reads the default's legacy aliases it did not supersede
			const mapped = mapAiSpan(
				row("openinference-openai", {
					"gen_ai.usage.input_tokens.cached": "120",
					"gen_ai.completion": '[{"role":"assistant"}]',
				}),
			)

			expect.soft(mapped.genAi.usageCacheReadInputTokens).toBe(120)
			expect.soft(mapped.genAi.outputMessages).toEqual([{ role: "assistant" }])
		}
	})

	it("decodes the chat.completion array OpenInference TS writes to output.value", () => {
		// Trimmed from an OpenInference TS `generation` span that asked for a tool.
		const mapped = mapAiSpan(
			row("unknown:openinference", {
				"openinference.span.kind": "LLM",
				"output.value":
					'[{"id":"gen-1790615485-YqcVFoU6RoZ0rxtOIcgJ","object":"chat.completion","model":"openai/gpt-4o-mini","choices":[{"index":0,"finish_reason":"tool_calls","message":{"role":"assistant","content":null,"refusal":null,"tool_calls":[{"type":"function","index":0,"id":"call_S2ZCSLmFSJRp7QxaBw8DoCgT","function":{"name":"get_weather","arguments":"{\\"city\\":\\"Berlin\\"}"}}]}}]}]',
				"llm.finish_reason": "tool_calls",
			}),
		)

		expect(mapped.genAi.outputMessages).toEqual([
			{
				role: "assistant",
				content: null,
				refusal: null,
				tool_calls: [
					{
						type: "function",
						index: 0,
						id: "call_S2ZCSLmFSJRp7QxaBw8DoCgT",
						function: { name: "get_weather", arguments: '{"city":"Berlin"}' },
					},
				],
				finish_reason: "tool_calls",
			},
		])
		expect(mapped.genAi.responseFinishReasons).toEqual(["tool_call"])

		// A lone object too: OpenRouter's test generation sends one as `gen_ai.completion`.
		const lone = mapAiSpan(
			row("openrouter", {
				"gen_ai.completion":
					'{"id":"chatcmpl-test123","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"The capital of France is Paris."},"finish_reason":"stop"}]}',
			}),
		)
		expect(lone.genAi.outputMessages).toEqual([
			{ role: "assistant", content: "The capital of France is Paris.", finish_reason: "stop" },
		])

		// Choices with no message (a streamed chunk's delta) keep the capture whole.
		const chunk = mapAiSpan(
			row("openrouter", {
				"gen_ai.completion":
					'{"object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Par"},"finish_reason":null}]}',
			}),
		)
		expect(chunk.genAi.outputMessages).toEqual({
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: { content: "Par" }, finish_reason: null }],
		})
	})
})
