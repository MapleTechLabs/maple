import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Schema, Array as Arr, String as Str } from "effect"
import { ComparePeriodsOutput } from "@maple/domain/mcp-outputs"
import { installFakeWarehouse, restoreWarehouse } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"
import type { McpToolResult } from "../types"

// Overall totals used to come from a different table than the per-service rows, so the two
// tables contradicted each other. Both now sum the same rows, scoped to `service` when given.

const row = (
	period: string,
	serviceName: string,
	spans: number,
	errorCount: number,
	httpRequests: number,
) => ({
	period,
	serviceName,
	errorCount: String(errorCount),
	spanCount: String(spans),
	p95LatencyMs: 50,
	estimatedSpanCount: spans,
	httpRequests,
})

let rt: EvalRuntime
let issuedSql = ""

beforeAll(() => {
	installFakeWarehouse([
		{
			match: (sql) => Str.includes("AS httpRequests")(sql),
			rows: (sql) => {
				issuedSql = sql
				if (Str.includes("'quiet'")(sql)) return [row("current", "quiet", 1, 0, 1)]
				if (Str.includes("'frontend'")(sql))
					return [
						row("current", "frontend", 22924, 0, 11388),
						row("previous", "frontend", 68772, 0, 34164),
					]
				return [
					row("current", "maple-api", 1000, 10, 180),
					row("current", "worker", 100, 0, 0),
					row("previous", "maple-api", 1000, 5, 900),
					row("previous", "worker", 19000, 0, 0),
				]
			},
		},
	])
	rt = makeEvalRuntime()
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const WINDOW = { current_start: "2026-09-24 05:00:00", current_end: "2026-09-24 06:00:00" }
const call = (params: Record<string, unknown>) =>
	runToolDirect(rt, "compare_periods", params) as Promise<McpToolResult>

describe("compare_periods", () => {
	it("sums the overall totals from the per-service rows", async () => {
		const output = Schema.decodeUnknownSync(ComparePeriodsOutput)((await call(WINDOW)).structuredContent)
		expect(output.overall.current).toEqual({
			totalSpans: 1100,
			totalErrors: 10,
			errorRate: 10 / 1100,
			httpRequests: 180,
			httpRequestsPerSecond: 0.05,
			entrySpansPerSecond: 1100 / 3600,
		})
		expect(output.services[0]?.flags).toContain("throughput_drop")
		expect(output.services[1]?.flags).toContain("throughput_drop")
		expect(output.overall.previous.totalSpans).toBe(20000)
	})

	it("scopes the overall totals to the requested service and labels the scope", async () => {
		const result = await call({ ...WINDOW, service: "maple-api" })
		const output = Schema.decodeUnknownSync(ComparePeriodsOutput)(result.structuredContent)
		expect(Arr.map(output.services, (s) => s.name)).toEqual(["maple-api"])
		expect(output.overall.current.totalSpans).toBe(1000)
		expect(output.overall.previous.totalSpans).toBe(1000)
		expect(markdown(result)).toContain("entry spans")
	})

	it("compares HTTP rates across unequal windows and separates entry spans", async () => {
		const result = await call({
			...WINDOW,
			service: "frontend",
			environment: "production",
			current_start: "2026-09-24 05:50:00",
			previous_start: "2026-09-24 05:20:00",
		})
		const output = Schema.decodeUnknownSync(ComparePeriodsOutput)(result.structuredContent)
		expect(output.overall.current.httpRequestsPerSecond).toBe(18.98)
		expect(output.overall.previous.httpRequestsPerSecond).toBe(18.98)
		expect(output.services[0]?.current.entrySpansPerSecond).toBeCloseTo(38.207)
		expect(output.services[0]?.flags).not.toContain("throughput_drop")
		expect(markdown(result)).toContain("HTTP requests/s")
		expect(markdown(result)).toContain("18.98")
		expect(issuedSql).toContain("SpanKind = 'Server'")
		expect(issuedSql).toContain("['http.request.method']")
		expect(issuedSql).toContain("['http.method']")
		expect(issuedSql).toContain("sumIf(traces.SampleRate")
		expect(issuedSql).toContain("Timestamp < '2026-09-24 05:50:00'")
		expect(issuedSql).toContain("'production'")
	})

	it("shows a single request per hour distinctly from no traffic in both tables", async () => {
		const result = await call({ ...WINDOW, service: "quiet" })
		const output = Schema.decodeUnknownSync(ComparePeriodsOutput)(result.structuredContent)
		expect(output.overall.current.httpRequestsPerSecond).toBe(1 / 3600)
		const text = markdown(result)
		expect(text).toContain("| HTTP requests/s | 0 | 0.000278 |")
		expect(text).toContain("| Entry spans/s | 0 | 0.000278 |")
		expect(text).toContain("| Entry spans (observed) | 0 | 1 |")
		expect(text).toContain("| quiet | 0 | 0.000278 | 0 | 0.000278 |")
	})

	it("rejects empty windows before computing a rate", async () => {
		for (const params of [
			{ current_start: WINDOW.current_end },
			{ previous_start: WINDOW.current_start },
		]) {
			const result = await call({ ...WINDOW, ...params })
			expect(result.isError).toBe(true)
			expect(markdown(result)).toContain("positive duration")
		}
	})
})
