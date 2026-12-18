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
const valueReads = (): ReadonlyArray<string> => Arr.filter(issued, (sql) => /\bFROM metrics_/.test(sql))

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
const gauge = { metric_name: "queue.depth", metric_type: "gauge" }

describe("query_data units on a metric", () => {
	it("reads a metric in the unit it declares, not the one its name suggests", async () => {
		const result = await call({ ...duration, metric: "p95" })
		expect(result.isError).toBeUndefined()
		const output = decode(result)
		expect(output.unit).toBe("duration_s")
		expect(output.queryContext.metricUnit).toBe("s")
		expect(markdown(result)).toContain("Unit: seconds")
	})

	it("names a declared unit it has no word for, as the metric sent it", async () => {
		const result = await call({ ...gauge, metric: "avg" })
		expect(decode(result).unit).toBe("number")
		expect(markdown(result)).toContain('Unit: "{message}"')
	})

	it("guesses from the name when the catalog holds no unit", async () => {
		const result = await call({ metric_name: "app.checkout.latency", metric_type: "gauge" })
		const output = decode(result)
		expect(output.unit).toBe("duration_ms")
		expect(output.queryContext.metricUnit).toBeUndefined()
		expect(markdown(result)).toContain("Unit: milliseconds (guessed from the metric name")
	})

	it("says so when the declared unit could not be read, instead of calling it undeclared", async () => {
		const result = await call({ metric_name: "cart.sync.latency", metric_type: "gauge" })
		expect(result.isError).toBeUndefined()
		expect(decode(result).queryContext.metricUnitUnread).toBe(true)
		const text = markdown(result)
		expect(text).toContain("its declared unit could not be read")
		expect(text).not.toContain("it declares no unit")
	})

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

	it("names the other units services declare for the same metric", async () => {
		const result = await call({ metric_name: "job.run.time", metric_type: "gauge" })
		const context = decode(result).queryContext
		expect([context.metricUnit, context.metricUnitsAlsoDeclared]).toEqual(["ms", ["s"]])
		// The values may be in either unit, so the structured unit claims no scale.
		expect(decode(result).unit).toBe("number")
		expect(markdown(result)).toContain(
			'Unit: milliseconds (also declared for this metric in range: "s"; values may mix units, pass service',
		)
	})

	it("keeps the other units when the newest declaration is dimensionless", async () => {
		const share = { metric_name: "cache.fill.share", metric_type: "gauge" }
		const [avg, rate] = await Promise.all([call(share), call({ ...share, metric: "rate" })])
		expect(markdown(avg)).toContain('Unit: no unit (also declared for this metric in range: "s"')
		expect(markdown(rate)).toContain('Unit: per second (also declared for this metric in range: "s"')
	})

	it("asks the catalog only for rows that declare a unit", async () => {
		// Its own window: an earlier test sent this same call, and an identical call is answered
		// from the repeat cache without reading the warehouse.
		await call({ ...duration, metric: "p95", end_time: "2026-11-20 10:30:00" })
		const catalogReads = Arr.filter(issued, isCatalogRead)
		expect(catalogReads).toHaveLength(1)
		expect(catalogReads[0]).toContain("MetricUnit != ''")
		// One row per declared unit, so a service that changed its unit keeps both declarations.
		expect(catalogReads[0]).toContain("GROUP BY metricUnit")
	})

	it("keeps a declared unit it has no word for on a rate", async () => {
		const result = await call({ ...gauge, metric: "rate" })
		expect(markdown(result)).toContain('Unit: "{message}" per second')
	})

	it("calls a rate of time a ratio, as its unit field does", async () => {
		const [seconds, millis, sum] = await Promise.all([
			call({ metric_name: "system.cpu.time", metric_type: "sum", metric: "rate" }),
			call({ metric_name: "db.pool.wait", metric_type: "sum", metric: "rate" }),
			call({ metric_name: "system.cpu.time", metric_type: "sum", metric: "sum" }),
		])
		expect(decode(seconds).unit).toBe("number")
		expect(markdown(seconds)).toContain("Unit: ratio (seconds per second)")
		expect(markdown(millis)).toContain("Unit: milliseconds per second (1,000 is a ratio of 1)")
		expect(markdown(sum)).toContain("Unit: seconds")
		expect(markdown(sum)).not.toContain("per second")
	})

	it("gives a count of series no unit", async () => {
		const result = await call({ ...duration, metric_type: "gauge", space_aggregation: "count" })
		expect(decode(result).unit).toBe("number")
		expect(markdown(result)).not.toContain("Unit:")
	})

	it("refuses latest on a histogram, which has no last value", async () => {
		const result = await call({ ...duration, metric: "latest" })
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("metric=latest reads a series' last value")
	})

	it("gives a count no unit", async () => {
		const result = await call({ ...duration, metric: "count" })
		expect(decode(result).unit).toBe("number")
		expect(markdown(result)).not.toContain("Unit:")
	})
})

describe("query_data space_aggregation", () => {
	it("combines the series of a group the way it was asked", async () => {
		const result = await call({ ...gauge, metric: "avg", space_aggregation: "max" })
		expect(result.isError).toBeUndefined()
		expect(valueReads()[0]).toContain("max(per_series.seriesValue) AS value")
		expect(markdown(result)).toContain("Across series: max")
	})

	it("says which combination a metric defaulted to", async () => {
		const result = await call({ ...gauge, metric: "latest" })
		expect(valueReads()[0]).toContain("sum(per_series.seriesValue) AS value")
		expect(markdown(result)).toContain('space_aggregation: defaulted to "sum"')
	})

	it("warns that a histogram merges its series whatever was asked", async () => {
		const result = await call({ ...duration, metric: "p95", space_aggregation: "max" })
		expect(result.isError).toBeUndefined()
		expect(markdown(result)).toContain("space_aggregation does not apply to a histogram")
	})

	it("refuses it on a source that has no series to combine", async () => {
		const result = await call({ source: "traces", space_aggregation: "max" })
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("applies to source=metrics only")
	})
})
