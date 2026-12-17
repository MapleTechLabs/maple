import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import { Option } from "effect"
import {
	AI_CONTENT_LOG_MAX_ROWS,
	AI_INFERENCE_DETAILS_EVENT,
	aiLogContentEventsQuery,
	aiSpanContentEventsQuery,
	contentAttributesOf,
	contentEventWindows,
	holdsConversation,
	lacksCapturedContent,
	withContentEvents,
	type AiContentEvent,
} from "./ai-content-events"
import { mapAiSpan } from "./ai-integrations"
import type { AiSessionSpansOutput } from "./ai-sessions"

const row = (attributes: Record<string, string> = {}): AiSessionSpansOutput => ({
	traceId: "7f3a4b5c6d7e8f901234567890abcdef",
	spanId: "b7ad6b7169203331",
	parentSpanId: "",
	spanName: "chat gpt-4.1-mini",
	spanKind: "Client",
	serviceName: "support-agent",
	durationMs: 1500,
	statusCode: "Ok",
	statusMessage: "",
	timestamp: "2026-08-18 10:00:00.250000000",
	spanAttributes: { "maple_ai.vendor.id": "otel_genai", "maple_ai.llm_call": "1", ...attributes },
})

const event = (name: string, attributes: Record<string, string> = {}, body?: string): AiContentEvent => ({
	name,
	attributes,
	body,
})

// Spelled out, not the module's constant: the name is the convention's and the test pins it.
const DETAILS = "gen_ai.client.inference.operation.details"

const INPUT = '[{"role":"user","parts":[{"type":"text","content":"Where is my order?"}]}]'
const OUTPUT = '[{"role":"assistant","parts":[{"type":"text","content":"It ships today."}]}]'

describe("contentAttributesOf", () => {
	it("reads the convention's details event: one event holds the whole call", () => {
		expect(
			contentAttributesOf([
				event("exception", { "exception.message": "boom" }),
				event(DETAILS, {
					"gen_ai.input.messages": INPUT,
					"gen_ai.output.messages": OUTPUT,
					"gen_ai.system_instructions": '[{"type":"text","content":"Be brief."}]',
					"gen_ai.request.model": "gpt-4.1-mini",
				}),
			]),
		).toEqual({
			"gen_ai.input.messages": INPUT,
			"gen_ai.output.messages": OUTPUT,
			"gen_ai.system_instructions": '[{"type":"text","content":"Be brief."}]',
		})
	})

	it("builds the messages from one log record per message, in the order they were written", () => {
		const content = contentAttributesOf([
			event("gen_ai.system.message", {}, '{"content":"Be brief."}'),
			event("gen_ai.user.message", {}, '{"content":"Weather in Paris?"}'),
			event(
				"gen_ai.assistant.message",
				{},
				'{"tool_calls":[{"id":"call_1","type":"function","function":{"name":"weather","arguments":"{}"}}]}',
			),
			event("gen_ai.tool.message", {}, '{"id":"call_1","content":"rainy, 57F"}'),
			event(
				"gen_ai.choice",
				{},
				'{"index":0,"finish_reason":"stop","message":{"content":"Rainy and 57F."}}',
			),
		])
		expect(JSON.parse(content["gen_ai.input.messages"] ?? "null")).toEqual([
			{ role: "system", content: "Be brief." },
			{ role: "user", content: "Weather in Paris?" },
			{
				role: "assistant",
				tool_calls: [
					{ id: "call_1", type: "function", function: { name: "weather", arguments: "{}" } },
				],
			},
			{ role: "tool", id: "call_1", tool_call_id: "call_1", content: "rainy, 57F" },
		])
		expect(JSON.parse(content["gen_ai.output.messages"] ?? "null")).toEqual([
			{ role: "assistant", content: "Rainy and 57F.", finish_reason: "stop" },
		])
	})

	it("reads a span event's message from its attributes, packed as JSON or plain", () => {
		const content = contentAttributesOf([
			event("gen_ai.user.message", {
				"gen_ai.system": "openai",
				"gen_ai.event.content": '{"role":"user","content":"Packed."}',
			}),
			event("gen_ai.user.message", { "gen_ai.system": "openai", content: "Plain." }),
			event("gen_ai.choice", {
				"gen_ai.system": "openai",
				finish_reason: "stop",
				message: '{"role":"assistant","content":"Reply."}',
			}),
		])
		expect(JSON.parse(content["gen_ai.input.messages"] ?? "null")).toEqual([
			{ role: "user", content: "Packed." },
			{ role: "user", content: "Plain." },
		])
		expect(JSON.parse(content["gen_ai.output.messages"] ?? "null")).toEqual([
			{ role: "assistant", content: "Reply.", finish_reason: "stop" },
		])
	})

	it("reads the oldest prompt and completion events under the keys the span once used", () => {
		expect(
			contentAttributesOf([
				event("gen_ai.content.prompt", { "gen_ai.prompt": '[{"role":"user","content":"Hi"}]' }),
				event("gen_ai.content.completion", {
					"gen_ai.completion": '[{"role":"assistant","content":"Hello"}]',
				}),
			]),
		).toEqual({
			"gen_ai.prompt": '[{"role":"user","content":"Hi"}]',
			"gen_ai.completion": '[{"role":"assistant","content":"Hello"}]',
		})
	})

	it("answers nothing when capture is off: the events name a call and hold no message", () => {
		expect(
			contentAttributesOf([
				event(DETAILS, { "gen_ai.request.model": "gpt-4.1-mini" }),
				event("gen_ai.user.message", { "gen_ai.system": "openai" }),
				event("gen_ai.choice", { "gen_ai.system": "openai" }, '{"index":0,"finish_reason":"stop"}'),
				event("gen_ai.evaluation.result", { "gen_ai.evaluation.name": "Relevance" }),
			]),
		).toEqual({})
	})
})

describe("withContentEvents", () => {
	const details = [
		event(DETAILS, {
			"gen_ai.input.messages": INPUT,
			"gen_ai.output.messages": OUTPUT,
		}),
	]

	it("gives a call with no content in its attributes the transcript its events hold", () => {
		const before = mapAiSpan(row())
		expect(lacksCapturedContent(before)).toBe(true)
		const after = mapAiSpan(withContentEvents(row(), details))
		expect(after.genAi.inputMessages).toEqual(JSON.parse(INPUT))
		expect(after.genAi.outputMessages).toEqual(JSON.parse(OUTPUT))
		expect(lacksCapturedContent(after)).toBe(false)
	})

	it("names the details event as the convention does", () => {
		expect(AI_INFERENCE_DETAILS_EVENT).toBe(DETAILS)
	})

	it("never replaces what the span's own attributes hold", () => {
		const own = '[{"role":"user","content":"From the span."}]'
		const kept = withContentEvents(row({ "gen_ai.input.messages": own }), details)
		expect(kept.spanAttributes["gen_ai.input.messages"]).toBe(own)
		expect(kept.spanAttributes["gen_ai.output.messages"]).toBe(OUTPUT)
	})

	it("fills a key the span holds blank, which the mapper reads as absent", () => {
		const blank = row({ "gen_ai.input.messages": "", "gen_ai.output.messages": " " })
		expect(lacksCapturedContent(mapAiSpan(blank))).toBe(true)
		const after = mapAiSpan(withContentEvents(blank, details))
		expect(after.genAi.inputMessages).toEqual(JSON.parse(INPUT))
		expect(after.genAi.outputMessages).toEqual(JSON.parse(OUTPUT))
	})

	it("fills a key the span holds as JSON null, which the mapper also reads as absent", () => {
		const nulled = row({ "gen_ai.input.messages": "null", "gen_ai.output.messages": "[]" })
		const after = withContentEvents(nulled, details)
		expect(after.spanAttributes["gen_ai.input.messages"]).toBe(INPUT)
		// An empty list is a value the span holds.
		expect(after.spanAttributes["gen_ai.output.messages"]).toBe("[]")
	})

	it("does not take system instructions alone for the conversation", () => {
		const system = [
			event(DETAILS, { "gen_ai.system_instructions": '[{"type":"text","content":"Be brief."}]' }),
		]
		expect(holdsConversation(system)).toBe(false)
		expect(holdsConversation(details)).toBe(true)
		expect(holdsConversation([])).toBe(false)
		// The older events keep their text under other keys, and are the conversation all the same.
		expect(
			holdsConversation([
				event("gen_ai.content.prompt", { "gen_ai.prompt": '[{"role":"user","content":"Hi"}]' }),
			]),
		).toBe(true)
		expect(
			holdsConversation([event("gen_ai.content.completion", { "gen_ai.completion": "Hello." })]),
		).toBe(true)
	})

	it("leaves a row whose events hold nothing exactly as it was", () => {
		const untouched = row()
		expect(withContentEvents(untouched, [event("exception")])).toBe(untouched)
	})

	it("does not look up events for a tool call, or for a span the gateway did not classify", () => {
		expect(lacksCapturedContent(mapAiSpan(row({ "maple_ai.tool_call": "1" })))).toBe(false)
		const plain = mapAiSpan({ ...row(), spanAttributes: {} })
		expect(lacksCapturedContent(plain)).toBe(false)
	})
})

describe("the content event reads", () => {
	const params = {
		orgId: OrgId.make("org_1"),
		startTime: "2026-08-18 09:59:59",
		endTime: "2026-08-18 10:01:02",
	}
	const ids = { spans: [{ traceId: "7f3a4b5c6d7e8f901234567890abcdef", spanId: "b7ad6b7169203331" }] }

	it("bounds the span events read by org, window, trace and span ids", () => {
		const { sql } = compileUnsafe(aiSpanContentEventsQuery(ids), params)
		expect(sql).toContain("FROM traces")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("Timestamp >= ")
		expect(sql).toContain("Timestamp <= ")
		expect(sql).toContain("FROM trace_index")
		expect(sql).toContain("'7f3a4b5c6d7e8f901234567890abcdef'")
		expect(sql).toContain("SpanId IN ('b7ad6b7169203331')")
		expect(sql).toContain("arrayExists(n -> startsWith(n, 'gen_ai.'), EventsName)")
		expect(sql).toContain("LIMIT 1")
	})

	it("takes the listed spans only, never another span that shares a trace id and a span id with two of them", () => {
		const pairs = {
			spans: [
				{ traceId: "aaaa", spanId: "x1" },
				{ traceId: "bbbb", spanId: "y1" },
			],
		}
		const listed = "IN ('aaaa:x1', 'bbbb:y1')"
		const events = compileUnsafe(aiSpanContentEventsQuery(pairs), params).sql
		expect(events).toContain(`concat(traces.TraceId, ':', traces.SpanId) ${listed}`)
		expect(events).toContain("LIMIT 2")
		expect(compileUnsafe(aiLogContentEventsQuery(pairs), params).sql).toContain(
			`concat(logs.TraceId, ':', logs.SpanId) ${listed}`,
		)
	})

	it("never scans logs open: org, window, trace ids, span ids, event name and a row cap", () => {
		const { sql } = compileUnsafe(aiLogContentEventsQuery(ids), params)
		expect(sql).toContain("FROM logs")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("Timestamp >= ")
		expect(sql).toContain("Timestamp <= ")
		expect(sql).toContain("TraceId IN ('7f3a4b5c6d7e8f901234567890abcdef')")
		expect(sql).toContain("SpanId IN ('b7ad6b7169203331')")
		expect(sql).toContain("LIKE 'gen_ai.%'")
		expect(sql).toContain(`LIMIT ${AI_CONTENT_LOG_MAX_ROWS}`)
		// The event name comes from the attribute, which every schema version stores.
		expect(sql).not.toContain("logs.EventName")
	})

	it("windows the reads on the spans themselves: their starts, and a minute past the last end", () => {
		const later = { ...row(), timestamp: "2026-08-18 10:00:30.000000000", durationMs: 2000 }
		expect(Option.getOrThrow(contentEventWindows([row(), later]))).toEqual({
			spans: { startTime: "2026-08-18 09:59:59", endTime: "2026-08-18 10:00:31" },
			logs: { startTime: "2026-08-18 09:59:59", endTime: "2026-08-18 10:01:32" },
		})
		expect(Option.isNone(contentEventWindows([]))).toBe(true)
	})
})
