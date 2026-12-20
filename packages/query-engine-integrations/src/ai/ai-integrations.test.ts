import { describe, expect, it } from "vitest"
import { mapAiSpan, mapAiSpans } from "./ai-integrations"
import type { AiGenAiField } from "@maple/domain/gen-ai"
import type { AiSessionSpansOutput } from "./ai-sessions"
import { Array as Arr } from "effect"

const row = (
	spanAttributes: Record<string, string>,
	overrides: Partial<AiSessionSpansOutput> = {},
): AiSessionSpansOutput => ({
	traceId: "d31eaf1d98a9b26028dfe521f8dbc75c",
	spanId: "00233d43ea0d1598",
	parentSpanId: "68fc42c0c9f2cf15",
	spanName: "invoke_agent openai/gpt-5.6-luna",
	spanKind: "Internal",
	serviceName: "maple-slack-agent",
	durationMs: 2995.573199,
	statusCode: "Unset",
	statusMessage: "",
	timestamp: "2026-08-12 15:18:42.207000000",
	spanAttributes,
	...overrides,
})

/** A real `invoke_agent` span from this org, canonical `gen_ai.*` throughout. */
const INVOKE_AGENT_ATTRS = {
	"ai.settings.context.eve.session.id": "wrun_01KZAAFFZRHHRYC8MY9MDANASQ",
	"ai.settings.context.eve.turn.id": "turn_0",
	"gen_ai.agent.name": "slack-agent",
	"gen_ai.input.messages": '[{"role":"user","parts":[{"type":"text","content":"hello"}]}]',
	"gen_ai.operation.name": "invoke_agent",
	"gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"hi"}]}]',
	"gen_ai.provider.name": "openrouter",
	"gen_ai.request.model": "openai/gpt-5.6-luna",
	"gen_ai.response.finish_reasons": '["stop"]',
	"gen_ai.system_instructions": '[{"type":"text","content":"You are Maple AI"}]',
	"gen_ai.usage.cache_creation.input_tokens": "106",
	"gen_ai.usage.cache_read.input_tokens": "4924",
	"gen_ai.usage.input_tokens": "5033",
	"gen_ai.usage.output_tokens": "38",
	"maple_ai.session.id": "wrun_01KZAAFFZRHHRYC8MY9MDANASQ",
	"maple_ai.vendor.id": "vercel_ai_sdk",
	"maple_ai.vendor.version": "0",
}

/**
 * A real `workflow.stream.flush` span. Every key is present with an empty value
 * because ClickHouse returns `''` for a missing `Map` key — the exact shape that
 * would look like "present" to a naive reader.
 */
const NON_AI_ATTRS = {
	"cache.name": "",
	"db.system": "",
	"http.request.method": "",
	"http.response.status_code": "",
	"server.address": "",
	"url.full": "",
}

it("value decoding", () => {
	{
		// decodes numbers out of the Map(String, String) wire format
		const mapped = mapAiSpan(row(INVOKE_AGENT_ATTRS))

		expect.soft(mapped.genAi.usageCacheReadInputTokens).toBe(4924)
	}
	{
		// keeps malformed JSON as its raw text rather than throwing
		// One truncated attribute must not cost the caller the rest of the span.
		const mapped = mapAiSpan(
			row({ "gen_ai.tool.call.arguments": '{"emoji":', "gen_ai.tool.name": "add_reaction" }),
		)

		expect.soft(mapped.genAi.toolCallArguments).toBe('{"emoji":')
		expect.soft(mapped.genAi.toolName).toBe("add_reaction")
	}
	{
		// falls through to the next alias when the first key does not decode
		const mapped = mapAiSpan(
			row({
				"gen_ai.usage.cache_read.input_tokens": "n/a",
				"gen_ai.usage.input_tokens.cached": "4924",
			}),
		)

		expect.soft(mapped.genAi.usageCacheReadInputTokens).toBe(4924)
	}
})

describe("legacy aliases", () => {
	// One case per row of the semconv deprecation table.
	const cases: ReadonlyArray<readonly [string, string, AiGenAiField, unknown]> = [
		["gen_ai.prompt", '[{"role":"user"}]', "inputMessages", [{ role: "user" }]],
		["gen_ai.completion", '[{"role":"assistant"}]', "outputMessages", [{ role: "assistant" }]],
		["gen_ai.system", "anthropic", "providerName", "anthropic"],
		["gen_ai.openai.request.seed", "7", "requestSeed", 7],
		["gen_ai.response.finish_reason", "stop", "responseFinishReasons", ["stop"]],
		// Not in the deprecation table: the sub-key spelling OpenRouter actually
		// emits.
		["gen_ai.usage.input_tokens.cached", "2048", "usageCacheReadInputTokens", 2048],
		// The registry spelling, not a deprecation: semconv says `cache_write`
		// where the catalog's primary keeps the Anthropic-era `cache_creation`.
		["gen_ai.usage.cache_write.input_tokens", "512", "usageCacheCreationInputTokens", 512],
	]

	it("reads deprecated keys into their canonical fields", () => {
		for (const [key, value, field, expected] of cases) {
			expect
				.soft(
					mapAiSpan(row({ [key]: value })).genAi[field],
					`reads the deprecated ${key} into ${field}`,
				)
				.toEqual(expected)
		}
	})

	it("prefers the canonical cache_creation key over the cache_write spelling", () => {
		// Pins the alias ordering that protects rows materialized under the
		// Anthropic-era key: reordering GENAI_LEGACY_ALIASES must fail here.
		const mapped = mapAiSpan(
			row({
				"gen_ai.usage.cache_creation.input_tokens": "106",
				"gen_ai.usage.cache_write.input_tokens": "512",
			}),
		)

		expect(mapped.genAi.usageCacheCreationInputTokens).toBe(106)
	})
})

describe("value normalisation", () => {
	// The `gen_ai.system` enum members that were renamed with the attribute.
	const renames: ReadonlyArray<readonly [string, string]> = [
		["vertex_ai", "gcp.vertex_ai"],
		["gemini", "gcp.gemini"],
		["az.ai.inference", "azure.ai.inference"],
		["az.ai.openai", "azure.ai.openai"],
		["xai", "x_ai"],
	]

	it("rewrites the legacy provider value", () => {
		for (const [legacy, canonical] of renames) {
			expect
				.soft(
					mapAiSpan(row({ "gen_ai.system": legacy })).genAi.providerName,
					`rewrites the legacy provider value ${legacy}`,
				)
				.toBe(canonical)
		}
	})
})

describe("span envelope", () => {
	it("maps a whole trace's worth of spans in order", () => {
		const mapped = mapAiSpans([
			row(INVOKE_AGENT_ATTRS),
			row(NON_AI_ATTRS, { spanName: "workflow.stream.flush" }),
		])

		expect(Arr.map(mapped, (span) => span.isAiSpan)).toEqual([true, false])
	})
})

describe("untrusted attribute keys", () => {
	it("keeps a prompt variable literally named __proto__ as AI signal", () => {
		expect(mapAiSpan(row({ "gen_ai.prompt.variable.__proto__": "kept" })).isAiSpan).toBe(true)
	})
})

describe("stringArray decoding rejects malformed arrays", () => {
	it("lets the next alias win when the canonical key is malformed", () => {
		const mapped = mapAiSpan(
			row({
				"gen_ai.response.finish_reasons": '{"reason":"stop"}',
				"gen_ai.response.finish_reason": "length",
			}),
		)

		expect(mapped.genAi.responseFinishReasons).toEqual(["length"])
	})
})

describe("MCP tool calls", () => {
	const TOOL_CALL = {
		"mcp.method.name": "tools/call",
		"gen_ai.operation.name": "execute_tool",
		"gen_ai.tool.name": "run_sql",
	}

	it("leave the server side of a shared trace as the app's own work", () => {
		const [client, server] = mapAiSpans([
			row({ ...TOOL_CALL, "maple_ai.vendor.id": "unknown:genai" }, { spanKind: "Client" }),
			row(TOOL_CALL, { spanKind: "Server" }),
		])
		expect({ isAiSpan: client?.isAiSpan, operation: client?.genAi.operationName }).toEqual({
			isAiSpan: true,
			operation: "execute_tool",
		})
		expect({ isAiSpan: server?.isAiSpan, operation: server?.genAi.operationName }).toEqual({
			isAiSpan: false,
			operation: undefined,
		})
	})
})
