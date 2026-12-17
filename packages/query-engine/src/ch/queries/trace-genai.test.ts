import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import { String as Str } from "effect"
import { paddedGenAiWindow, toTraceGenAiMeasures, traceGenAiMeasuresQuery } from "./trace-genai"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-08-18 09:00:00",
	endTime: "2026-08-18 12:00:00",
}

describe("traceGenAiMeasuresQuery", () => {
	const { sql } = compileUnsafe(traceGenAiMeasuresQuery({ traceIds: ["trace-a", "trace-b"] }), params)

	it("reads the GenAI span index only, for the page's ids inside the window", () => {
		expect(sql).toContain("FROM ai_trace_index")
		expect(sql).not.toMatch(/FROM (traces|trace_index|trace_list_mv)\b/)
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("Timestamp >= ")
		expect(sql).toContain("Timestamp <= ")
		expect(sql).toContain("TraceId IN ('trace-a', 'trace-b')")
		expect(sql).toContain("LIMIT 2")
	})

	it("names no column newer than the index's usage buckets, so a store below 0086 answers it", () => {
		expect(sql).not.toMatch(/\bProvider\b/)
		expect(sql).not.toMatch(/\bOperation\b/)
	})

	it("nets usage the way the session list does: one level up, summed two", () => {
		expect(Str.split("FROM (")(sql).length).toBe(3)
		expect(sql).toContain("genai_traces")
		expect(sql).toContain("netted_traces")
	})
})

describe("paddedGenAiWindow", () => {
	it("pads a page's extent an hour each side", () => {
		expect(
			paddedGenAiWindow({ startTime: "2026-08-18 09:00:00", endTime: "2026-08-18 12:00:00" }),
		).toEqual({
			startTime: "2026-08-18 08:00:00",
			endTime: "2026-08-18 13:00:00",
		})
	})
})

describe("toTraceGenAiMeasures", () => {
	it("keys the rows by trace id, numbers as numbers", () => {
		expect(
			toTraceGenAiMeasures([
				{
					traceId: "trace-a",
					models: ["gpt-4.1-mini"],
					llmCalls: 2,
					inputTokens: 1200,
					outputTokens: 300,
					totalTokens: 6500,
					cost: 0.0123,
				},
			]),
		).toEqual({
			"trace-a": {
				models: ["gpt-4.1-mini"],
				llmCalls: 2,
				inputTokens: 1200,
				outputTokens: 300,
				totalTokens: 6500,
				cost: 0.0123,
			},
		})
		expect(toTraceGenAiMeasures([])).toEqual({})
	})
})
