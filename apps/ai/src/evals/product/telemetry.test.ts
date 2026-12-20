import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Schema } from "effect"
import { telemetryWorkload, timeTelemetryRead } from "@maple/backend/testing/telemetry-workload"
import { QueryDataOutput } from "@maple/domain/mcp-outputs"
import { markdown, runToolDirect } from "../../mcp/__evals__/eval-runtime"
import { FIXTURES } from "../../mcp/__evals__/utils"
import type { McpToolResult } from "../../mcp/tools/types"
import { chdbAvailable, chdbRequired } from "./chdb-warehouse"
import { startSeededRuntime } from "./runtime"

describe.skipIf(!chdbRequired() && !chdbAvailable())("MCP telemetry on chDB", () => {
	const fixture = telemetryWorkload(FIXTURES.orgId)
	let live: Awaited<ReturnType<typeof startSeededRuntime>>
	beforeAll(async () => {
		const { orgId } = FIXTURES
		// "mixed" briefly loses its revision. "short" first appears on the retention
		// boundary before a longer policy takes effect. "durable" changes the other way.
		live = await startSeededRuntime([
			...fixture.inserts,
			`INSERT INTO traces (OrgId, Timestamp, ServiceName, SpanKind, RetentionDays, ResourceAttributes) VALUES
				('${orgId}', '${fixture.start}', 'mixed', 'Server', 30, map('vcs.ref.head.revision','abc','service.version','1.2.3')),
				('${orgId}', toDateTime('${fixture.start}') + INTERVAL 1 MINUTE, 'mixed', 'Server', 30, map('service.version','1.2.3')),
				('${orgId}', toDateTime('${fixture.start}') + INTERVAL 3 MINUTE, 'mixed', 'Server', 30, map('vcs.ref.head.revision','abc','service.version','1.2.3')),
				('${orgId}', toDateTime(today() - 2), 'short', 'Server', 3, map('service.version','1.0')),
				('${orgId}', toDateTime(today() - 2) + INTERVAL 2 MINUTE, 'short', 'Server', 3, map('service.version','2.0')),
				('${orgId}', toDateTime(today() - 1), 'short', 'Server', 30, map('service.version','2.0')),
				('${orgId}', toDateTime(today() - 5), 'durable', 'Server', 30, map('service.version','1.0')),
				('${orgId}', toDateTime(today() - 4), 'durable', 'Server', 30, map('service.version','2.0')),
				('${orgId}', toDateTime(today() - 1), 'durable', 'Server', 3, map('service.version','2.0'))`,
		])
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

	it("keeps a deploy first seen under long retention when later spans expire sooner", async () => {
		const result = await runToolDirect(live.rt, "compare_operations", {
			service: "durable",
			since_deploy: true,
		})
		expect(result.isError, markdown(result)).not.toBe(true)
		expect(result.structuredContent).toMatchObject({ deploy: { serviceVersion: "2.0" } })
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
