import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Schema } from "effect"
import { telemetryWorkload, timeTelemetryRead } from "@maple/backend/testing/telemetry-workload"
import { QueryDataOutput, SearchLogsOutput } from "@maple/domain/mcp-outputs"
import { markdown, runToolDirect } from "../../mcp/__evals__/eval-runtime"
import { FIXTURES } from "../../mcp/__evals__/utils"
import type { McpToolResult } from "../../mcp/tools/types"
import { chdbAvailable, chdbRequired } from "./chdb-warehouse"
import { startSeededRuntime } from "./runtime"

describe.skipIf(!chdbRequired() && !chdbAvailable())("MCP telemetry on chDB", () => {
	const fixture = telemetryWorkload(FIXTURES.orgId)
	let live: Awaited<ReturnType<typeof startSeededRuntime>>
	beforeAll(async () => {
		live = await startSeededRuntime(fixture.inserts)
	}, 120_000)
	afterAll(async () => live?.dispose())

	const call = async (tool: string, args: Record<string, unknown>) => {
		const before = live.readCount()
		const response: McpToolResult = await timeTelemetryRead(tool, () =>
			runToolDirect(live.rt, tool, {
				start_time: fixture.start,
				end_time: fixture.end,
				...args,
			}),
		)
		expect(response.isError, markdown(response)).not.toBe(true)
		// Log search fetches the page and its exact total concurrently; a metrics query also
		// reads the unit its metric declares.
		const twoReads = tool === "search_logs" || args.source === "metrics"
		expect(live.readCount() - before).toBe(twoReads ? 2 : 1)
		return response.structuredContent
	}

	const query = async (args: Record<string, unknown>) =>
		Schema.decodeUnknownSync(QueryDataOutput)(await call("query_data", args)).result

	it("pages through a body search in descending time order", async () => {
		const page = async (offset = 0) =>
			Schema.decodeUnknownSync(SearchLogsOutput)(
				await call("search_logs", { service: "api", search: "checkout", limit: 1, offset }),
			)
		const first = await page()
		expect(first.totalCount).toBe(2)
		expect(first.logs).toMatchObject([{ body: "checkout retry" }])
		expect(first.pagination).toMatchObject({ hasMore: true, nextOffset: 1 })
		const second = await page(first.pagination?.nextOffset)
		expect(second.logs).toMatchObject([{ body: "checkout timeout" }])
		expect(second.pagination?.hasMore).toBe(false)
		expect(second.pagination?.nextOffset).toBeUndefined()
	})

	it("counts logs per service within the tenant and time window", async () => {
		const result = await query({
			source: "logs",
			kind: "breakdown",
			metric: "count",
			group_by: "service",
		})
		expect(result.data).toEqual([
			{ name: "api", value: 2 },
			{ name: "worker", value: 1 },
		])
	})

	it("resolves an error_count alias and a dotted span attribute together", async () => {
		const result = await query({
			source: "traces",
			kind: "breakdown",
			metric: "error_count",
			group_by: "http.route",
			attribute_scope: "span",
		})
		expect(result.data).toEqual([{ name: "/orders", value: 1 }])
	})

	it("returns the exponential histogram p95 for each minute", async () => {
		const result = await query({
			source: "metrics",
			kind: "timeseries",
			metric: "p95",
			group_by: "service",
			metric_type: "exponential_histogram",
			metric_name: fixture.metric,
			bucket_seconds: 60,
		})
		expect(result.data).toEqual([
			{ bucket: fixture.iso(0), series: { api: 16 } },
			{ bucket: fixture.iso(1), series: { api: 64 } },
			{ bucket: fixture.iso(2), series: {} },
			{ bucket: fixture.iso(3), series: {} },
			{ bucket: fixture.iso(4), series: {} },
		])
	})
})
