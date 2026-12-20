import { describe, expect, it } from "vitest"

import { agentSpan, llmSpan, makeSpan, toolSpan } from "@maple/agent-sessions/testing"
import { filterSpans } from "./span-filters"
import type { AiSessionSpan } from "@maple/domain/http"
import { Array as Arr } from "effect"

const SECOND = 1000

const spans = [
	llmSpan({ spanId: "llm", startMs: 0, durationMs: SECOND, model: "openai/gpt-4o-mini" }),
	toolSpan({ spanId: "tool", startMs: SECOND, durationMs: SECOND, toolName: "read_file" }),
	agentSpan({ spanId: "agent", startMs: 2 * SECOND, durationMs: SECOND, agentName: "billing-agent" }),
	// The app's own work, sharing the agent's trace.
	makeSpan({
		spanId: "http",
		startMs: 3 * SECOND,
		durationMs: SECOND,
		spanName: "GET /invoices",
		isAiSpan: false,
	}),
]

const ids = (result: readonly AiSessionSpan[]) => Arr.map(result, (span) => span.spanId)

describe("filterSpans", () => {
	it("matches the span name, model, tool name and agent name, case-insensitively", () => {
		expect(ids(filterSpans(spans, "GPT-4O", false))).toEqual(["llm"])
		expect(ids(filterSpans(spans, "read_file", false))).toEqual(["tool"])
		expect(ids(filterSpans(spans, "billing", false))).toEqual(["agent"])
		expect(ids(filterSpans(spans, "/invoices", false))).toEqual(["http"])
	})
})
