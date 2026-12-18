import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Schema } from "effect"
import { telemetryWorkload, timeTelemetryRead } from "@maple/backend/testing/telemetry-workload"
import { QueryDataOutput, SearchLogsOutput, ServiceDeploymentsOutput } from "@maple/domain/mcp-outputs"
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

	it("keeps live status across limits without inferring a rollout from a missing revision", async () => {
		for (const limit of [1, 2]) {
			const result = Schema.decodeUnknownSync(ServiceDeploymentsOutput)(
				await call("service_deployments", { service: "mixed", limit }),
			)
			expect(result.versions).toHaveLength(limit)
			expect(result.versions[0]).toMatchObject({
				serviceVersion: "1.2.3",
				live: false,
				comparisonIssue: "mixed_identifiers",
			})
			if (limit === 2) expect(result.versions[1]).toMatchObject({ commitSha: "abc", live: true })
		}
	})

	it("keeps a deploy first seen under long retention when later spans expire sooner", async () => {
		const result = await runToolDirect(live.rt, "compare_operations", {
			service: "durable",
			since_deploy: true,
		})
		expect(result.isError, markdown(result)).not.toBe(true)
		expect(result.structuredContent).toMatchObject({ deploy: { serviceVersion: "2.0" } })
	})

	it("rejects ambiguous deploys and retention boundaries before reading operations", async () => {
		for (const [service, reason] of [
			["mixed", "same release"],
			["short", "trace retention"],
		] as const) {
			const before = live.readCount()
			const result = await runToolDirect(live.rt, "compare_operations", { service, since_deploy: true })
			expect(result.isError).toBe(true)
			expect(markdown(result)).toContain(reason)
			expect(markdown(result)).toContain("around_time")
			expect(live.readCount() - before).toBe(1)
		}
	})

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
