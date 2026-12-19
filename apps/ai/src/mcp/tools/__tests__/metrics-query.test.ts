import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { Schema, Array as Arr, String as Str } from "effect"
import { QueryDataOutput } from "@maple/domain/mcp-outputs"
import type { McpToolResult } from "../types"
import { installFakeWarehouse, restoreWarehouse, type FixtureRule } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"

// query_data on a custom metric, through the registry as a client reaches it. The fake
// warehouse records each SQL statement, so a test can read what was asked.
const issued: Array<string> = []
const isCatalogRead = (sql: string): boolean => /\bmetric_catalog\b/i.test(sql)

const catalogRow = (metricName: string, metricType: string, metricUnit: string) => ({
	metricName,
	metricType,
	serviceName: "checkout",
	metricDescription: "",
	metricUnit,
	dataPointCount: 120,
	firstSeen: "2026-11-20 09:00:00",
	lastSeen: "2026-11-20 10:00:00",
	isMonotonic: 0,
})

const fixtures: FixtureRule[] = [
	{
		match: (sql) => {
			issued.push(sql)
			return false
		},
		rows: [],
	},
	{
		match: (sql) => isCatalogRead(sql) && Str.includes("http.server.request.duration")(sql),
		rows: [catalogRow("http.server.request.duration", "histogram", "s")],
	},
	{
		match: (sql) => isCatalogRead(sql) && Str.includes("system.cpu.time")(sql),
		rows: [catalogRow("system.cpu.time", "sum", "s")],
	},
	{
		match: (sql) => isCatalogRead(sql) && Str.includes("db.pool.wait")(sql),
		rows: [catalogRow("db.pool.wait", "sum", "ms")],
	},
	{
		match: (sql) => isCatalogRead(sql) && Str.includes("queue.depth")(sql),
		rows: [catalogRow("queue.depth", "gauge", "{message}")],
	},
	{
		// Two services declare the same metric in different units; the newer one is first.
		match: (sql) => isCatalogRead(sql) && Str.includes("job.run.time")(sql),
		rows: [catalogRow("job.run.time", "gauge", "ms"), catalogRow("job.run.time", "gauge", "s")],
	},
	{
		// The newest declaration is dimensionless; an older service reports seconds.
		match: (sql) => isCatalogRead(sql) && Str.includes("cache.fill.share")(sql),
		rows: [catalogRow("cache.fill.share", "gauge", "1"), catalogRow("cache.fill.share", "gauge", "s")],
	},
	{ match: isCatalogRead, rows: [] },
	{
		match: (sql) => /\bFROM metrics_/.test(sql) && Str.includes("AS bucket")(sql),
		rows: [
			{ bucket: "2026-11-20 10:00:00", groupName: "", value: 0.42, dataPointCount: 9, seriesCount: 3 },
		],
	},
	{ match: () => true, rows: [] },
]

let rt: EvalRuntime

beforeAll(() => {
	installFakeWarehouse(fixtures, (sql) => isCatalogRead(sql) && Str.includes("cart.sync.")(sql))
	rt = makeEvalRuntime()
})

beforeEach(() => {
	issued.length = 0
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const window = { start_time: "2026-11-20 10:00:00", end_time: "2026-11-20 11:00:00" }
const call = (params: Record<string, unknown>) =>
	runToolDirect(rt, "query_data", {
		source: "metrics",
		kind: "timeseries",
		...window,
		...params,
	}) as Promise<McpToolResult>
const decode = (result: McpToolResult) => Schema.decodeUnknownSync(QueryDataOutput)(result.structuredContent)

const duration = { metric_name: "http.server.request.duration", metric_type: "histogram" }

describe("query_data units on a metric", () => {
	it("says the unit could not be read for a name that suggests none", async () => {
		const unread = { metric_name: "cart.sync.items", metric_type: "gauge" }
		const [avg, rate] = await Promise.all([call(unread), call({ ...unread, metric: "rate" })])
		expect(markdown(avg)).toContain("Unit: unknown (its declared unit could not be read)")
		expect(markdown(rate)).toContain("Unit: per second (its declared unit could not be read)")
	})

	it("says a unit read with an environments filter is not scoped to them", async () => {
		const scoped = await call({ ...duration, metric: "p95", environments: ["production"] })
		expect(markdown(scoped)).toContain("Unit: seconds (declared somewhere in the org")
		const byService = await call({
			...duration,
			metric: "p95",
			environments: ["production"],
			service: "api",
		})
		// One service can still declare another unit, or none, in another environment.
		expect(markdown(byService)).toContain("Unit: seconds (declared by this service in some environment")
		const unscoped = await call({ ...duration, metric: "p95" })
		expect(markdown(unscoped)).not.toContain("cannot tell environments apart")
		expect(
			Arr.map(
				[scoped, byService, unscoped],
				(r) => decode(r).queryContext.metricUnitAcrossEnvironments,
			),
		).toEqual([true, true, undefined])
	})

	it("keeps the other units when the newest declaration is dimensionless", async () => {
		const share = { metric_name: "cache.fill.share", metric_type: "gauge" }
		const [avg, rate] = await Promise.all([call(share), call({ ...share, metric: "rate" })])
		expect(markdown(avg)).toContain('Unit: no unit (also declared for this metric in range: "s"')
		expect(markdown(rate)).toContain('Unit: per second (also declared for this metric in range: "s"')
	})
})
