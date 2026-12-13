import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest"
import { Schema, String as Str } from "effect"
import { GetMetricDistributionOutput } from "@maple/domain/mcp-outputs"
import type { McpToolResult } from "../types"
import { installFakeWarehouse, restoreWarehouse, type FixtureRule } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"

// The tool runs through the registry against a fake warehouse: the catalog read names the
// metric's type and unit, the distribution read answers with one row per time bucket and range.

const issued: Array<string> = []

const cell = (minute: string, lowerBound: number | null, upperBound: number | null, count: number) => ({
	bucket: `2026-11-20 10:${minute}:00`,
	lowerBound,
	upperBound,
	count,
})

const catalogRow = (metricName: string, metricType: string, metricUnit = "s") => ({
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

const isCatalogRead = (sql: string): boolean => /\bmetric_catalog\b/i.test(sql)
const isDistributionRead = (sql: string): boolean => Str.includes("hist_samples")(sql)
// The units of the datapoints a distribution read: one row per unit, newest first.
const isUnitsRead = (sql: string): boolean => /MetricUnit AS unit/i.test(sql)
const unitRow = (unit: string) => ({ unit, lastSeen: "2026-11-20 10:00:00" })
const names =
	(name: string) =>
	(sql: string): boolean =>
		Str.includes(name)(sql)

const fixtures: FixtureRule[] = [
	{
		match: (sql) => {
			issued.push(sql)
			return false
		},
		rows: [],
	},
	{
		match: (sql) => isCatalogRead(sql) && names("system.cpu.utilization")(sql),
		rows: [catalogRow("system.cpu.utilization", "gauge", "1")],
	},
	// A name one environment still sends as an explicit histogram and another moved to exponential.
	{
		match: (sql) => isCatalogRead(sql) && names("moved.metric")(sql),
		rows: [catalogRow("moved.metric", "histogram"), catalogRow("moved.metric", "exponential_histogram")],
	},
	{
		match: (sql) =>
			isDistributionRead(sql) &&
			names("moved.metric")(sql) &&
			names("metrics_exponential_histogram")(sql),
		rows: [cell("00", -2, -1, 1), cell("00", 0, 0, 2), cell("00", 1, 2, 5), cell("00", 2, 4, 2)],
	},
	{ match: (sql) => isDistributionRead(sql) && names("moved.metric")(sql), rows: [] },
	{
		match: (sql) => isCatalogRead(sql) && names("exp.only")(sql),
		rows: [catalogRow("exp.only", "exponential_histogram")],
	},
	{
		match: (sql) => isCatalogRead(sql) && names("quiet.metric")(sql),
		rows: [catalogRow("quiet.metric", "histogram", "")],
	},
	{ match: (sql) => isDistributionRead(sql) && names("quiet.metric")(sql), rows: [] },
	{ match: (sql) => isUnitsRead(sql) && names("quiet.metric")(sql), rows: [] },
	// Datapoints in the window that counted nothing: no buckets to show, but they declare seconds.
	{
		match: (sql) => isCatalogRead(sql) && names("idle.metric")(sql),
		rows: [catalogRow("idle.metric", "histogram")],
	},
	{ match: (sql) => isDistributionRead(sql) && names("idle.metric")(sql), rows: [] },
	{ match: (sql) => isUnitsRead(sql) && names("idle.metric")(sql), rows: [unitRow("s")] },
	// One service records the name in seconds in one environment and milliseconds in another:
	// the catalog keeps a single unit for it, the datapoints carry both.
	{
		match: (sql) => isCatalogRead(sql) && names("two.units")(sql),
		rows: [catalogRow("two.units", "histogram", "s")],
	},
	{ match: (sql) => isUnitsRead(sql) && names("two.units")(sql), rows: [unitRow("ms"), unitRow("s")] },
	{ match: (sql) => isUnitsRead(sql) && names("mixed.metric")(sql), rows: [unitRow("ms")] },
	// Some series declare seconds, others declare nothing.
	{
		match: (sql) => isCatalogRead(sql) && names("half.declared")(sql),
		rows: [catalogRow("half.declared", "histogram", "s")],
	},
	{ match: (sql) => isUnitsRead(sql) && names("half.declared")(sql), rows: [unitRow("s"), unitRow("")] },
	{ match: isUnitsRead, rows: [unitRow("s")] },
	{
		match: (sql) => isCatalogRead(sql) && names("wide.metric")(sql),
		rows: [catalogRow("wide.metric", "histogram")],
	},
	// More ranges than the cap, and the fullest of them is the last, which the cap cuts.
	{
		match: (sql) => isDistributionRead(sql) && names("wide.metric")(sql),
		rows: Array.from({ length: 201 }, (_, index) => cell("00", index, index + 1, index === 200 ? 50 : 1)),
	},
	// Two services with different bounds ([10, 20] and [15]): their ranges overlap.
	{
		match: (sql) => isCatalogRead(sql) && names("mixed.metric")(sql),
		rows: [catalogRow("mixed.metric", "histogram", "ms")],
	},
	{
		match: (sql) => isDistributionRead(sql) && names("mixed.metric")(sql),
		rows: [
			cell("00", null, 10, 1),
			cell("00", null, 15, 2),
			cell("00", 10, 20, 2),
			cell("00", 15, null, 1),
		],
	},
	{
		match: (sql) => isCatalogRead(sql),
		rows: [catalogRow("http.server.request.duration", "histogram")],
	},
	{
		match: isDistributionRead,
		rows: [
			cell("00", null, 0.1, 40),
			cell("00", 0.1, 0.25, 30),
			cell("00", 0.25, 0.5, 10),
			cell("30", null, 0.1, 20),
			cell("30", 0.1, 0.25, 50),
			cell("30", 0.25, 0.5, 20),
			cell("30", 0.5, 1, 20),
			cell("30", 2.5, null, 10),
		],
	},
]

let rt: EvalRuntime

beforeAll(() => {
	installFakeWarehouse(fixtures)
	rt = makeEvalRuntime()
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const call = (params: Record<string, unknown>) =>
	runToolDirect(rt, "get_metric_distribution", params) as Promise<McpToolResult>

const window = { start_time: "2026-11-20 10:00:00", end_time: "2026-11-20 11:00:00" }
const decode = Schema.decodeUnknownSync(GetMetricDistributionOutput)

describe("get_metric_distribution", () => {
	it("sums each bucket range over the window, with its share and the metric's unit", async () => {
		const result = await call({ metric_name: "http.server.request.duration", ...window })
		const output = decode(result.structuredContent)
		expect(output.metricType).toBe("histogram")
		expect(output.unit).toBe("s")
		expect(output.total).toBe(200)
		expect(output.buckets.map((b) => [b.lowerBound, b.upperBound, b.count])).toEqual([
			[null, 0.1, 60],
			[0.1, 0.25, 80],
			[0.25, 0.5, 30],
			[0.5, 1, 20],
			[2.5, null, 10],
		])
		expect(output.buckets.map((b) => b.share)).toEqual([0.3, 0.4, 0.15, 0.1, 0.05])
		expect(output.buckets.map((b) => b.cumulativeShare)).toEqual([0.3, 0.7, 0.85, 0.95, 1])
		expect(output.truncated).toBe(false)
		expect(output.mixedLayouts).toBe(false)
		expect(output.timeBuckets).toBeUndefined()
	})

	it("says in text where the mass sits, in the unit, and names the open and unbounded buckets", async () => {
		const text = markdown(await call({ metric_name: "http.server.request.duration", ...window }))
		expect(text).toContain("**200 observations.**")
		expect(text).toContain(
			"The running share reaches 50% at or below 0.25 s, 95% at or below 1 s, 99% only in the unbounded last bucket (> 2.5 s).",
		)
		expect(text).toContain("Fullest bucket: (0.1, 0.25] s with 40.00%")
		expect(text).toContain("| Range (s) | Count | Share | Running share |")
		expect(text).toContain("| <= 0.1 | 60 | 30.00% | 30.00% |")
		expect(text).toContain("| > 2.5 | 10 | 5.00% | 100.00% |")
	})

	it("adds the buckets per time bucket with over_time, aligned with the window's ranges", async () => {
		const result = await call({ metric_name: "http.server.request.duration", over_time: true, ...window })
		const output = decode(result.structuredContent)
		expect(output.timeBuckets).toEqual([
			{ bucket: "2026-11-20 10:00:00.000", total: 80, counts: [40, 30, 10, 0, 0] },
			{ bucket: "2026-11-20 10:30:00.000", total: 120, counts: [20, 50, 20, 20, 10] },
		])
		const text = markdown(result)
		expect(text).toContain(`Per ${output.bucketSeconds}s time bucket`)
		expect(text).toContain(
			"| Time | Observations | 50% reached (s) | 95% reached (s) | Fullest range (s) |",
		)
		expect(text).toContain("| 2026-11-20 10:00:00 | 80 | <= 0.1 | <= 0.5 | <= 0.1 |")
		expect(text).toContain("| 2026-11-20 10:30:00 | 120 | <= 0.25 | > 2.5 (unbounded) | (0.1, 0.25] |")
	})

	it("refuses a metric that is not a histogram, and says what it is", async () => {
		const result = await call({ metric_name: "system.cpu.utilization", ...window })
		expect(result.isError).toBe(true)
		const text = markdown(result)
		expect(text).toContain('"system.cpu.utilization" is a gauge metric, not a histogram')
		expect(text).toContain("it has no buckets")
		expect(text).toContain('query_data source="metrics"')
	})

	it("refuses metric_type sum or gauge without reading anything", async () => {
		const before = issued.length
		const result = await call({ metric_name: "requests", metric_type: "sum", ...window })
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("metric_type=sum has no buckets")
		expect(issued.slice(before)).toEqual([])
	})

	it("names similar metrics when the name is not in the catalog", async () => {
		const result = await call({ metric_name: "http.server.duration", ...window })
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("Similar names: http.server.request.duration")
	})

	it("reads an exponential histogram, and says its buckets are coarsened", async () => {
		const result = await call({ metric_name: "moved.metric", ...window })
		const output = decode(result.structuredContent)
		expect(output.metricType).toBe("exponential_histogram")
		expect(output.buckets.map((b) => [b.lowerBound, b.upperBound, b.count])).toEqual([
			[-2, -1, 1],
			[0, 0, 2],
			[1, 2, 5],
			[2, 4, 2],
		])
		const text = markdown(result)
		expect(text).toContain("merged into power-of-two ranges")
		// A negative exponential range is closed below, and the zero bucket is one value.
		expect(text).toContain("| [-2, -1) | 1 |")
		expect(text).toContain("| 0 | 2 |")
		expect(text).toContain("| (1, 2] | 5 |")
	})

	it("says which histogram type is on record when metric_type names the other", async () => {
		const result = await call({ metric_name: "exp.only", metric_type: "histogram", ...window })
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain('"exp.only" is recorded as exponential_histogram')
		expect(markdown(result)).toContain("not as histogram. Drop metric_type to read it.")
	})

	it("flags merged series whose bucket bounds differ", async () => {
		const result = await call({ metric_name: "mixed.metric", ...window })
		const output = decode(result.structuredContent)
		expect(output.mixedLayouts).toBe(true)
		expect(output.unit).toBe("ms")
		expect(markdown(result)).toContain("Series with different bucket bounds were merged")
	})

	it("reports a histogram with no bucketed observations as empty, with no unit declared", async () => {
		const result = await call({ metric_name: "quiet.metric", ...window })
		const output = decode(result.structuredContent)
		expect(output.buckets).toEqual([])
		expect(output.total).toBe(0)
		const text = markdown(result)
		expect(text).toContain("No bucketed observations on quiet.metric")
		expect(text).toContain("none declared")
	})

	it("names the unit of datapoints that counted nothing in the window", async () => {
		const result = await call({ metric_name: "idle.metric", ...window })
		const output = decode(result.structuredContent)
		expect(output.buckets).toEqual([])
		expect(output.unit).toBe("s")
		expect(markdown(result)).not.toContain("none declared")
	})

	it("leaves the bounds unlabelled when the datapoints read carry more than one unit", async () => {
		const result = await call({ metric_name: "two.units", ...window })
		const output = decode(result.structuredContent)
		expect(output.unit).toBe("")
		expect(output.conflictingUnits).toEqual(["ms", "s"])
		const text = markdown(result)
		expect(text).toContain('not labelled: recorded as "ms" and "s"')
		expect(text).toContain("recorded in more than one unit")
		expect(text).toContain("| Range | Count | Share | Running share |")
		expect(
			decode((await call({ metric_name: "mixed.metric", ...window })).structuredContent),
		).not.toHaveProperty("conflictingUnits")
	})

	it("leaves the bounds unlabelled when some of the datapoints read declare no unit", async () => {
		const result = await call({ metric_name: "half.declared", ...window })
		const output = decode(result.structuredContent)
		expect(output.unit).toBe("")
		expect(output.conflictingUnits).toEqual(["s", ""])
		expect(markdown(result)).toContain('not labelled: recorded as "s" and no unit')
	})

	it("only calls a bucket the fullest listed one when the cap cut higher ranges", async () => {
		const result = await call({ metric_name: "wide.metric", ...window })
		const output = decode(result.structuredContent)
		expect(output.truncated).toBe(true)
		expect(output.buckets).toHaveLength(200)
		expect(output.total).toBe(250)
		const text = markdown(result)
		expect(text).toContain("Fullest listed bucket: (0, 1] s")
		expect(text).not.toContain(" Fullest bucket:")
	})

	it("scopes the read to the service, environment and attribute filter", async () => {
		const before = issued.length
		const result = await call({
			metric_name: "http.server.request.duration",
			metric_type: "histogram",
			service: "checkout",
			environment: "production",
			attribute_key: "http.route",
			attribute_value: "/pay",
			...window,
		})
		const read = issued.slice(before).find(isDistributionRead) ?? ""
		expect(read).toContain("checkout")
		expect(read).toContain("production")
		expect(read).toContain("/pay")

		// Every follow-up reads the same series: the label and the environment go with it.
		const output = decode(result.structuredContent)
		expect(output.filters).toEqual({
			service: "checkout",
			environment: "production",
			attributeKey: "http.route",
			attributeValue: "/pay",
		})
		const text = markdown(result)
		expect(text).toContain('Label: "http.route" = "/pay"')
		const label = 'environment="production" attribute_key="http.route" attribute_value="/pay"'
		expect(text).toContain(`${label} over_time=true`)
		expect(text).toMatch(new RegExp(`get_metric_exemplars .*${label.replaceAll("/", "\\/")}`))
		expect(text).toMatch(/query_data .*environments=\["production"\] attribute_key="http.route"/)
		// The label is a datapoint attribute here, so the chart must not resolve it to a resource one.
		expect(text).toMatch(/query_data .*attribute_value="\/pay" attribute_scope="span"/)
	})
})
