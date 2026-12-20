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
	withContentEvents,
	type AiContentEvent,
} from "./ai-content-events"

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

it("contentAttributesOf", () => {
	// reads a span event's message from its attributes, packed as JSON or plain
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
	expect.soft(JSON.parse(content["gen_ai.input.messages"] ?? "null")).toEqual([
		{ role: "user", content: "Packed." },
		{ role: "user", content: "Plain." },
	])
	expect
		.soft(JSON.parse(content["gen_ai.output.messages"] ?? "null"))
		.toEqual([{ role: "assistant", content: "Reply.", finish_reason: "stop" }])

	// answers nothing when capture is off: the events name a call and hold no message
	expect
		.soft(
			contentAttributesOf([
				event(DETAILS, { "gen_ai.request.model": "gpt-4.1-mini" }),
				event("gen_ai.user.message", { "gen_ai.system": "openai" }),
				event("gen_ai.choice", { "gen_ai.system": "openai" }, '{"index":0,"finish_reason":"stop"}'),
				event("gen_ai.evaluation.result", { "gen_ai.evaluation.name": "Relevance" }),
			]),
		)
		.toEqual({})
})

describe("withContentEvents", () => {
	const details = [
		event(DETAILS, {
			"gen_ai.input.messages": INPUT,
			"gen_ai.output.messages": OUTPUT,
		}),
	]

	it("names the details event as the convention does", () => {
		expect.soft(AI_INFERENCE_DETAILS_EVENT).toBe(DETAILS)

		// never replaces what the span's own attributes hold
		const own = '[{"role":"user","content":"From the span."}]'
		const kept = withContentEvents(row({ "gen_ai.input.messages": own }), details)
		expect.soft(kept.spanAttributes["gen_ai.input.messages"]).toBe(own)
		expect.soft(kept.spanAttributes["gen_ai.output.messages"]).toBe(OUTPUT)

		// does not take system instructions alone for the conversation
		const system = [
			event(DETAILS, { "gen_ai.system_instructions": '[{"type":"text","content":"Be brief."}]' }),
		]
		expect.soft(holdsConversation(system)).toBe(false)
		expect.soft(holdsConversation(details)).toBe(true)
		expect.soft(holdsConversation([])).toBe(false)
		// The older events keep their text under other keys, and are the conversation all the same.
		expect
			.soft(
				holdsConversation([
					event("gen_ai.content.prompt", { "gen_ai.prompt": '[{"role":"user","content":"Hi"}]' }),
				]),
			)
			.toBe(true)
		expect
			.soft(holdsConversation([event("gen_ai.content.completion", { "gen_ai.completion": "Hello." })]))
			.toBe(true)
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
		{
			const { sql } = compileUnsafe(aiSpanContentEventsQuery(ids), params)
			expect.soft(sql).toContain("FROM traces")
			expect.soft(sql).toContain("OrgId = 'org_1'")
			expect.soft(sql).toContain("Timestamp >= ")
			expect.soft(sql).toContain("Timestamp <= ")
			expect.soft(sql).toContain("FROM trace_index")
			expect.soft(sql).toContain("'7f3a4b5c6d7e8f901234567890abcdef'")
			expect.soft(sql).toContain("SpanId IN ('b7ad6b7169203331')")
			expect.soft(sql).toContain("arrayExists(n -> startsWith(n, 'gen_ai.'), EventsName)")
			expect.soft(sql).toContain("LIMIT 1")
		}
		{
			// takes the listed spans only, never another span that shares a trace id and a span id with two of them
			const pairs = {
				spans: [
					{ traceId: "aaaa", spanId: "x1" },
					{ traceId: "bbbb", spanId: "y1" },
				],
			}
			const listed = "IN ('aaaa:x1', 'bbbb:y1')"
			const events = compileUnsafe(aiSpanContentEventsQuery(pairs), params).sql
			expect.soft(events).toContain(`concat(traces.TraceId, ':', traces.SpanId) ${listed}`)
			expect.soft(events).toContain("LIMIT 2")
			expect
				.soft(compileUnsafe(aiLogContentEventsQuery(pairs), params).sql)
				.toContain(`concat(logs.TraceId, ':', logs.SpanId) ${listed}`)
		}
		{
			// never scans logs open: org, window, trace ids, span ids, event name and a row cap
			const { sql } = compileUnsafe(aiLogContentEventsQuery(ids), params)
			expect.soft(sql).toContain("FROM logs")
			expect.soft(sql).toContain("OrgId = 'org_1'")
			expect.soft(sql).toContain("Timestamp >= ")
			expect.soft(sql).toContain("Timestamp <= ")
			expect.soft(sql).toContain("TraceId IN ('7f3a4b5c6d7e8f901234567890abcdef')")
			expect.soft(sql).toContain("SpanId IN ('b7ad6b7169203331')")
			expect.soft(sql).toContain("LIKE 'gen_ai.%'")
			expect.soft(sql).toContain(`LIMIT ${AI_CONTENT_LOG_MAX_ROWS}`)
			// The event name comes from the attribute, which every schema version stores.
			expect.soft(sql).not.toContain("logs.EventName")
		}
		{
			// windows the reads on the spans themselves: their starts, and a minute past the last end
			const later = { ...row(), timestamp: "2026-08-18 10:00:30.000000000", durationMs: 2000 }
			expect.soft(Option.getOrThrow(contentEventWindows([row(), later]))).toEqual({
				spans: { startTime: "2026-08-18 09:59:59", endTime: "2026-08-18 10:00:31" },
				logs: { startTime: "2026-08-18 09:59:59", endTime: "2026-08-18 10:01:32" },
			})
			expect.soft(Option.isNone(contentEventWindows([]))).toBe(true)
		}
	})
})
