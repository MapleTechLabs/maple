// A metric page's pure pieces: the widget it adds, the range a new dashboard opens on, the heatmap's
// rows and columns, and the exemplar dots (the Foldkit `add-to-dashboard.scene` and
// `exemplars.scene` tests' helper cases).
import type { MetricExemplarRow } from "@maple/domain/http"
import { buildBreakdownQuerySpec, buildTimeseriesQuerySpec } from "@maple/query-client/query-builder"
import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { explorerTimeRangeOf, widgetOf } from "./add-to-dashboard"
import {
	breakdownAggregation,
	breakdownGroupBy,
	buildBreakdownDraft,
	buildMetricExplorerDraft,
	type CatalogSummary,
	chartComparison,
	chartQuery,
	currentSeriesRows,
	pairedSeries,
	uncomparedSeries,
	groupByFields,
	seriesLabels,
	summarizeCatalogRows,
} from "./detail-derive"
import { comparedRead } from "../../queries/metric-detail"
import { distributionCells, exemplarDots, lineValuesByMs, timeGrid, valueFormat } from "./exemplars"
import { DISTRIBUTION, EXEMPLARS } from "./fixture-data"

const cpu = { id: "q1", name: "A", dataSource: "metrics" as const, aggregation: "avg", metricName: "cpu" }

const MINUTE_A = "2026-10-01T11:00:00.000Z"
const MINUTE_B = "2026-10-01T11:01:00.000Z"

const cell = (bucket: string, lowerBound: number | null, upperBound: number | null, count: number) => ({
	bucket,
	lowerBound,
	upperBound,
	count,
})

const exemplar = (bucket: string, value: number, traceId: string): MetricExemplarRow => ({
	bucket,
	timestamp: bucket,
	value,
	traceId,
	spanId: `${traceId}-span`,
	serviceName: "checkout-api",
})

describe("add to dashboard helpers", () => {
	test("a new dashboard opens on the explorer's window, an absolute one included", () => {
		expect(explorerTimeRangeOf({ timePreset: "7d" }, "24h")).toEqual({ type: "relative", value: "7d" })
		expect(explorerTimeRangeOf({}, "24h")).toEqual({ type: "relative", value: "24h" })
		expect(explorerTimeRangeOf({ timePreset: "bogus" }, "24h")).toEqual({
			type: "relative",
			value: "24h",
		})
		expect(
			explorerTimeRangeOf(
				{ startTime: "2026-10-01T00:00:00.000Z", endTime: "2026-10-02T00:00:00.000Z" },
				"24h",
			).type,
		).toBe("absolute")
	})

	test("the widget carries the unit inferred from the metric", () => {
		const latency = { ...cpu, metricName: "http.server.duration" }
		expect(widgetOf(latency, "", "q").display).toMatchObject({ unit: "duration_ms" })
	})

	test("the widget takes the metric's declared unit when the aggregation keeps it", () => {
		const lag = { ...cpu, metricName: "process.runtime.nodejs.eventloop.lag" }
		expect(widgetOf(lag, "ms", "q").display).toMatchObject({ unit: "duration_ms" })
		expect(widgetOf({ ...lag, aggregation: "max" }, "By", "q").display).toMatchObject({ unit: "bytes" })
	})

	// The name says bytes, but 512 MiBy read as bytes would be "512 B": a declared unit is never guessed over.
	test("a declared unit the widget catalogue lacks is saved as a plain number, not as the name's guess", () => {
		const heap = { ...cpu, metricName: "jvm.memory.used" }
		expect(widgetOf(heap, "By", "q").display).toMatchObject({ unit: "bytes" })
		expect(widgetOf(heap, "", "q").display).toMatchObject({ unit: "bytes" })
		expect(widgetOf(heap, "MiBy", "q").display).toMatchObject({ unit: "number" })
		expect(widgetOf(heap, "By/s", "q").display).toMatchObject({ unit: "number" })
	})

	test("a compared chart is saved compared, an uncompared one with no comparison key", () => {
		const comparison = chartComparison("previous_period")
		expect(widgetOf(cpu, "", "q", comparison).dataSource.comparison).toEqual(comparison)
		expect(widgetOf(cpu, "", "q").dataSource).not.toHaveProperty("comparison")
	})

	test("a percentile is in the metric's declared unit; a count falls back to the inferred unit", () => {
		const latency = { ...cpu, metricName: "http.server.duration", aggregation: "p95" }
		expect(widgetOf(latency, "s", "q").display).toMatchObject({ unit: "duration_s" })
		const lag = { ...cpu, metricName: "process.runtime.nodejs.eventloop.lag", aggregation: "count" }
		expect(widgetOf(lag, "ms", "q").display).toMatchObject({ unit: "number" })
	})
})

describe("heatmap and exemplar helpers", () => {
	test("heatmap rows are keyed by their exact edges, lowest first, and labelled for reading", () => {
		const { cells, labels } = distributionCells(DISTRIBUTION.rows, valueFormat("duration_s"))
		const keys = Arr.dedupe(Arr.map(cells, (c) => c.y))
		expect(keys).toEqual(["-inf|0.1", "0.1|1", "1|inf"])
		expect(Arr.map(keys, (key) => labels[key])).toEqual(["≤ 100ms", "≤ 1.00s", "> 1.00s"])
	})

	test("two layouts sharing an upper edge, or edges that format alike, stay separate rows", () => {
		const { cells, labels } = distributionCells(
			[
				cell(MINUTE_A, 0.01, 0.02, 3),
				cell(MINUTE_A, 0.015, 0.02, 1),
				cell(MINUTE_A, 1.001, 1.002, 2),
				cell(MINUTE_A, 1.002, 1.003, 5),
			],
			valueFormat("duration_s"),
		)
		expect(cells.length).toBe(4)
		expect(labels["0.01|0.02"]).toBe("10.0ms – 20.0ms")
		expect(labels["0.015|0.02"]).toBe("15.0ms – 20.0ms")
	})

	test("the heatmap gets every minute of the window, so a quiet stretch keeps its width", () => {
		expect(timeGrid({ startTime: "2026-10-01 11:00:30", endTime: "2026-10-01 11:05:00" }, 60)).toEqual([
			"2026-10-01T11:00:00.000Z",
			"2026-10-01T11:01:00.000Z",
			"2026-10-01T11:02:00.000Z",
			"2026-10-01T11:03:00.000Z",
			"2026-10-01T11:04:00.000Z",
			"2026-10-01T11:05:00.000Z",
		])
	})

	test("each dot carries the line's value at its bucket, whichever way the bucket is written", () => {
		const line = lineValuesByMs([
			{ bucket: "2026-10-01 11:00:00", A: 0.12 },
			{ bucket: MINUTE_B, A: 0.25 },
		])
		const dots = exemplarDots(EXEMPLARS, valueFormat("duration_s"), "UTC", line)
		expect(Arr.map(dots, (dot) => [dot.value, dot.baseline])).toEqual([
			[2.5, 0.12],
			[0.04, 0.12],
			[0.3, 0.25],
		])
		// A bucket the line has no point for has no baseline, so its dot shows at rest.
		expect(
			exemplarDots(
				[exemplar("2026-10-01T11:05:00.000Z", 1, "t")],
				valueFormat("duration_s"),
				"UTC",
				line,
			)[0]?.baseline,
		).toBeUndefined()
	})
})

const summaryOf = (metricType: "sum" | "gauge" | "histogram", isMonotonic: boolean): CatalogSummary => ({
	metricName: "http.server.request.count",
	metricType,
	services: ["checkout-api"],
	description: "",
	unit: "{request}",
	dataPointCount: 10,
	firstSeen: MINUTE_A,
	lastSeen: MINUTE_B,
	isMonotonic,
	temporalities: [],
})

describe("catalog summary", () => {
	const row = (
		metricType: string,
		serviceName: string,
		temporalities: ReadonlyArray<"delta" | "cumulative">,
	) => ({
		metricName: "jobs.processed",
		metricType,
		serviceName,
		metricDescription: "",
		metricUnit: "",
		dataPointCount: 5,
		firstSeen: MINUTE_A,
		lastSeen: MINUTE_B,
		isMonotonic: metricType === "sum",
		temporalities,
	})

	test("with no type asked for, another type of the same name adds nothing to the summary", () => {
		const rows = [
			row("sum", "api", ["cumulative"]),
			row("histogram", "legacy", ["delta"]),
			row("sum", "worker", ["cumulative"]),
		]
		const summary = summarizeCatalogRows(rows, "jobs.processed", undefined)
		expect(summary?.metricType).toBe("sum")
		// The histogram's deltas would hide that the counter reports running totals only.
		expect(summary?.temporalities).toEqual(["cumulative"])
		expect(summary?.services).toEqual(["api", "worker"])
		expect(summary?.dataPointCount).toBe(10)
	})
})

describe("top values", () => {
	test("a counter's top values rank by its rate, not by its datapoint count", () => {
		const draft = buildMetricExplorerDraft(summaryOf("sum", true), {})
		expect(draft.aggregation).toBe("rate")
		expect(buildBreakdownDraft(draft, "service.name").aggregation).toBe("rate")
	})

	test.each([
		["sum", true, "increase"],
		["gauge", false, "latest"],
		["gauge", false, "min"],
		["gauge", false, "max"],
		["histogram", false, "p95"],
		["gauge", false, "count"],
	] as const)("a %s (monotonic %j) charted as %s breaks down by it too", (type, monotonic, agg) => {
		const draft = buildMetricExplorerDraft(summaryOf(type, monotonic), { agg })
		expect(buildBreakdownDraft(draft, "attr.http.route").aggregation).toBe(agg)
	})

	test("an aggregation the engine cannot break down by falls back to count", () => {
		expect(breakdownAggregation("bogus")).toBe("count")
	})
})

describe("resource group-by", () => {
	const gauge = summaryOf("gauge", false)

	test("the chart groups by the metric's resource keys after its datapoint keys, the service once", () => {
		expect(groupByFields(["http.route"], ["service.name", "host.name", "k8s.pod.name"])).toEqual([
			"service.name",
			"attr.http.route",
			"resource.host.name",
			"resource.k8s.pod.name",
		])
	})

	test("a resource field lowers to the engine's resource attribute group-by", () => {
		const draft = buildMetricExplorerDraft(gauge, { groupBy: "resource.host.name" })
		const spec = buildTimeseriesQuerySpec(chartQuery(draft)).query
		expect(spec).toMatchObject({
			source: "metrics",
			groupBy: ["resource_attribute"],
			filters: { groupByResourceAttributeKey: "host.name" },
		})
	})

	test("top values break down by a qualified field as it is, and by a bare key as a datapoint attribute", () => {
		expect(breakdownGroupBy("resource.host.name")).toBe("resource.host.name")
		expect(breakdownGroupBy("attr.http.route")).toBe("attr.http.route")
		expect(breakdownGroupBy("http.route")).toBe("attr.http.route")
		expect(breakdownGroupBy("service.name")).toBe("service.name")
		// A datapoint attribute named like a resource field keeps its own option and its own column.
		const fields = groupByFields(["resource.host.name"], ["host.name"])
		expect(fields).toEqual(["service.name", "attr.resource.host.name", "resource.host.name"])
		expect(Arr.map(fields, breakdownGroupBy)).toEqual(fields)
		expect(
			buildBreakdownQuerySpec(
				buildBreakdownDraft(buildMetricExplorerDraft(gauge, {}), "attr.resource.host.name"),
			).query,
		).toMatchObject({ kind: "breakdown", groupBy: "attribute" })
		const draft = buildBreakdownDraft(buildMetricExplorerDraft(gauge, {}), "resource.host.name")
		expect(buildBreakdownQuerySpec(draft).query).toMatchObject({
			kind: "breakdown",
			groupBy: "resource_attribute",
			filters: { groupByResourceAttributeKey: "host.name" },
		})
	})
})

describe("previous period compare", () => {
	const rows = [
		{ bucket: MINUTE_A, A: 4, "A (prev)": 9 },
		{ bucket: MINUTE_B, A: 6, "A (prev)": 2 },
	]
	const previous = ["A (prev)"]

	test("the URL's compare asks the chart for the window before, with no percent series", () => {
		expect(chartComparison("previous_period")).toEqual({
			mode: "previous_period",
			includePercentChange: false,
		})
		expect(chartComparison(undefined)).toBeUndefined()
	})

	// The previous window is never widened, so a widened current one would sit beside the wrong hour.
	test("a compared read turns the empty-window fallback off, and a plain read leaves it alone", () => {
		const comparison = chartComparison("previous_period")
		expect(comparedRead(comparison)).toEqual({
			comparison,
			strategy: { enableEmptyRangeFallback: false },
		})
		expect(comparedRead(undefined)).toEqual({})
	})

	test("the previous window's series are named after the aggregation", () => {
		const ungrouped = buildMetricExplorerDraft(summaryOf("gauge", false), {})
		expect(seriesLabels(rows, ungrouped, previous)).toEqual({
			A: "avg",
			"A (prev)": "avg, previous period",
		})
		const grouped = buildMetricExplorerDraft(summaryOf("gauge", false), { groupBy: "service.name" })
		expect(seriesLabels(rows, grouped, previous)).toBeUndefined()
	})

	test("an exemplar is measured against this window's line, never the previous one's", () => {
		expect(currentSeriesRows(rows, previous)).toEqual([
			{ bucket: MINUTE_A, A: 4 },
			{ bucket: MINUTE_B, A: 6 },
		])
		expect([...lineValuesByMs(currentSeriesRows(rows, previous)).values()]).toEqual([4, 6])
	})

	test("a value that ends like a previous series is this window's, compared or not", () => {
		const named = [{ bucket: MINUTE_A, "canary (prev)": 4, "canary (prev) (2)": 3 }]
		expect(currentSeriesRows(named, [])).toEqual(named)
		expect(currentSeriesRows(named, ["canary (prev) (2)"])).toEqual([
			{ bucket: MINUTE_A, "canary (prev)": 4 },
		])
		expect(uncomparedSeries(named)).toEqual({ rows: named, previousSeries: [], comparisonError: null })
	})

	test("a previous series whose current one fell outside the series cap is dropped", () => {
		const capped = [{ bucket: MINUTE_A, "web-1": 4, "web-1 (prev)": 3, "web-9 (prev)": 8 }]
		expect(
			pairedSeries(capped, {
				previousSeries: [
					{ name: "web-1 (prev)", current: "web-1" },
					{ name: "web-9 (prev)", current: null },
				],
				previousError: null,
			}),
		).toEqual({
			rows: [{ bucket: MINUTE_A, "web-1": 4, "web-1 (prev)": 3 }],
			previousSeries: ["web-1 (prev)"],
			comparisonError: null,
		})
	})

	// The merger renames a previous series that would collide; only its origin says whose it is.
	test("a current series named like a previous one is kept, and the renamed previous one is paired", () => {
		const collided = [{ bucket: MINUTE_A, web: 4, "web (prev)": 7, "web (prev) (2)": 3 }]
		expect(
			pairedSeries(collided, {
				previousSeries: [{ name: "web (prev) (2)", current: "web" }],
				previousError: null,
			}),
		).toEqual({ rows: collided, previousSeries: ["web (prev) (2)"], comparisonError: null })
	})

	test("a previous window that failed leaves this window's rows and says why", () => {
		const alone = [{ bucket: MINUTE_A, A: 4 }]
		expect(pairedSeries(alone, { previousSeries: [], previousError: "Query timed out" })).toEqual({
			rows: alone,
			previousSeries: [],
			comparisonError: "Query timed out",
		})
	})
})
