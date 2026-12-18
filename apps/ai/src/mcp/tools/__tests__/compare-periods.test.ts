import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { DateTime, Effect, Schema, Array as Arr, String as Str } from "effect"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { RetentionPersistenceError, SourceId } from "@maple/domain/http"
import { RetentionService } from "@maple/backend/services/retention/RetentionService"
import { insertTestSource } from "@maple/backend/testing/test-pglite"
import { DEFAULT_RETENTION_DAYS } from "@maple/domain/retention"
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

const now = DateTime.nowUnsafe().epochMilliseconds
const minutesAgo = (minutes: number) => formatWarehouseDateTime(now - minutes * 60_000)
const WINDOW = { current_start: minutesAgo(60), current_end: minutesAgo(0) }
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
			current_start: minutesAgo(10),
			previous_start: minutesAgo(40),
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
		expect(issuedSql).toContain(`Timestamp < '${minutesAgo(10)}'`)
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

	it("bounds each raw scan before querying and allows longer windows only for a named service", async () => {
		const day = 24 * 60
		for (const [bounds, parameter, hours] of [
			[{ current_start: minutesAgo(day + 1), environment: "prod" }, "current_start", 24],
			[{ previous_start: minutesAgo(day + 61) }, "previous_start", 24],
			[{ service: "api", current_start: minutesAgo(7 * day + 1) }, "current_start", 168],
		] as const) {
			issuedSql = ""
			const result = await call({ ...WINDOW, ...bounds })
			expect(result.isError).toBe(true)
			expect(markdown(result)).toContain(parameter)
			expect(markdown(result)).toContain(`at most ${hours} hours`)
			expect(issuedSql).toBe("")
		}
		for (const params of [
			{ current_start: minutesAgo(day) },
			{ service: "api", current_start: minutesAgo(7 * day) },
		]) {
			issuedSql = ""
			const result = await call({ ...WINDOW, ...params })
			expect(result.isError).not.toBe(true)
			expect(issuedSql).not.toBe("")
		}
	})

	it("refuses expired or partially retained windows before reading traffic", async () => {
		const horizon = DEFAULT_RETENTION_DAYS.traces * 24 * 60
		for (const [bounds, message] of [
			[
				{
					...WINDOW,
					previous_start: minutesAgo(horizon + 60),
					previous_end: minutesAgo(horizon + 30),
				},
				"The previous period starts",
			],
			[
				{
					current_start: minutesAgo(horizon + 10),
					current_end: minutesAgo(horizon - 10),
					previous_start: minutesAgo(120),
					previous_end: minutesAgo(60),
				},
				"The current period starts",
			],
			[{ around_time: minutesAgo(horizon + 60) }, "Both periods start"],
			[
				{ current_start: minutesAgo(horizon - 10), current_end: minutesAgo(horizon - 30) },
				"The previous period starts",
			],
		] as const) {
			issuedSql = ""
			const result = await call(bounds)
			expect(result.isError).toBe(true)
			expect(markdown(result)).toContain(message)
			expect(markdown(result)).toContain("trace retention")
			expect(issuedSql).toBe("")
		}
	})

	it("fails closed on an unverified policy only when the comparison needs it", async () => {
		const retention = await rt.runtime.runPromise(Effect.service(RetentionService))
		const read = vi
			.spyOn(retention, "get")
			.mockReturnValue(Effect.fail(new RetentionPersistenceError({ message: "private detail" })))
		try {
			expect((await call(WINDOW)).isError).not.toBe(true)
			expect(read).not.toHaveBeenCalled()
			issuedSql = ""
			const result = await call({ around_time: minutesAgo(10 * 24 * 60) })
			expect(result.isError).toBe(true)
			expect(markdown(result)).toContain("Could not verify")
			expect(markdown(result)).not.toContain("private detail")
			expect(issuedSql).toBe("")
		} finally {
			read.mockRestore()
		}
	})

	it("keeps the organization limit when one source retains traces for longer", async () => {
		const { orgId, userId } = rt.tenant
		const sourceId = Schema.decodeSync(SourceId)(
			await insertTestSource(rt.testDb, { orgId, platform: "node" }),
		)
		const policy = await rt.runtime.runPromise(
			RetentionService.use((retention) =>
				retention.setSource(orgId, userId, sourceId, { traces: 365 }),
			),
		)
		expect(policy.readHorizonDays.traces).toBe(365)
		const result = await call({ around_time: minutesAgo(100 * 24 * 60) })
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain(`${policy.days.traces}-day trace retention`)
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
