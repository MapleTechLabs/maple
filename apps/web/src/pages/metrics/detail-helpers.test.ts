// A metric page's pure pieces: the widget it adds, the range a new dashboard opens on, the heatmap's
// rows and columns, and the exemplar dots (the Foldkit `add-to-dashboard.scene` and
// `exemplars.scene` tests' helper cases).
import type { MetricExemplarRow } from "@maple/domain/http"
import { buildBreakdownQuerySpec } from "@maple/query-client/query-builder"
import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { widgetOf } from "./add-to-dashboard"
import {
	appendWhereFilter,
	breakdownGroupBy,
	buildBreakdownDraft,
	buildMetricExplorerDraft,
	type CatalogSummary,
	currentSeriesRows,
	pairedSeries,
	uncomparedSeries,
	groupByFields,
	summarizeCatalogRows,
} from "./detail-derive"

import { distributionCells, exemplarDots, lineValuesByMs, valueFormat } from "./exemplars"
import { EXEMPLARS } from "./fixture-data"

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
	// The name says bytes, but 512 MiBy read as bytes would be "512 B": a declared unit is never guessed over.
	test("a declared unit the widget catalogue lacks is saved as a plain number, not as the name's guess", () => {
		const heap = { ...cpu, metricName: "jvm.memory.used" }
		expect(widgetOf(heap, "By", "q").display).toMatchObject({ unit: "bytes" })
		expect(widgetOf(heap, "", "q").display).toMatchObject({ unit: "bytes" })
		expect(widgetOf(heap, "MiBy", "q").display).toMatchObject({ unit: "number" })
		expect(widgetOf(heap, "By/s", "q").display).toMatchObject({ unit: "number" })
	})
})

test("heatmap and exemplar helpers", () => {
	// two layouts sharing an upper edge, or edges that format alike, stay separate rows
	const { cells, labels } = distributionCells(
		[
			cell(MINUTE_A, 0.01, 0.02, 3),
			cell(MINUTE_A, 0.015, 0.02, 1),
			cell(MINUTE_A, 1.001, 1.002, 2),
			cell(MINUTE_A, 1.002, 1.003, 5),
		],
		valueFormat("duration_s"),
	)
	expect.soft(cells.length).toBe(4)
	expect.soft(labels["0.01|0.02"]).toBe("10.0ms – 20.0ms")
	expect.soft(labels["0.015|0.02"]).toBe("15.0ms – 20.0ms")

	// each dot carries the line's value at its bucket, whichever way the bucket is written
	const line = lineValuesByMs([
		{ bucket: "2026-10-01 11:00:00", A: 0.12 },
		{ bucket: MINUTE_B, A: 0.25 },
	])
	const dots = exemplarDots(EXEMPLARS, valueFormat("duration_s"), "UTC", line)
	expect.soft(Arr.map(dots, (dot) => [dot.value, dot.baseline])).toEqual([
		[2.5, 0.12],
		[0.04, 0.12],
		[0.3, 0.25],
	])
	// A bucket the line has no point for has no baseline, so its dot shows at rest.
	expect
		.soft(
			exemplarDots(
				[exemplar("2026-10-01T11:05:00.000Z", 1, "t")],
				valueFormat("duration_s"),
				"UTC",
				line,
			)[0]?.baseline,
		)
		.toBeUndefined()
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

describe("resource group-by", () => {
	const gauge = summaryOf("gauge", false)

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

test("previous period compare", () => {
	// a value that ends like a previous series is this window's, compared or not
	const named = [{ bucket: MINUTE_A, "canary (prev)": 4, "canary (prev) (2)": 3 }]
	expect.soft(currentSeriesRows(named, [])).toEqual(named)
	expect
		.soft(currentSeriesRows(named, ["canary (prev) (2)"]))
		.toEqual([{ bucket: MINUTE_A, "canary (prev)": 4 }])
	expect.soft(uncomparedSeries(named)).toEqual({ rows: named, previousSeries: [], comparisonError: null })

	// a previous series whose current one fell outside the series cap is dropped
	const capped = [{ bucket: MINUTE_A, "web-1": 4, "web-1 (prev)": 3, "web-9 (prev)": 8 }]
	expect
		.soft(
			pairedSeries(capped, {
				previousSeries: [
					{ name: "web-1 (prev)", current: "web-1" },
					{ name: "web-9 (prev)", current: null },
				],
				previousError: null,
			}),
		)
		.toEqual({
			rows: [{ bucket: MINUTE_A, "web-1": 4, "web-1 (prev)": 3 }],
			previousSeries: ["web-1 (prev)"],
			comparisonError: null,
		})
})

test.each([
	["", "service.name", "web", 'service.name = "web"'],
	[
		"service.name = api AND attr.region = eu",
		"service.name",
		"web",
		'service.name = "web" AND attr.region = eu',
	],
	// another attribute whose name only ends the same way is left alone
	['attr.service.name = "a"', "service.name", "web", 'attr.service.name = "a" AND service.name = "web"'],
	['service.name != "a"', "service.name", "web", 'service.name != "a" AND service.name = "web"'],
	['attr.Host = "a"', "attr.host", "b", 'attr.Host = "a" AND attr.host = "b"'],
	["service = api", "service.name", "web", 'service.name = "web"'],
	['attr.a = "1" AND attr.b = "2" AND attr.a = "3"', "attr.a", "x", 'attr.a = "x" AND attr.b = "2"'],
	// the bar counted the rows the group lets through, so the pick narrows them
	['(attr.a = "1" OR attr.b = "2")', "attr.a", "x", '(attr.a = "1" OR attr.b = "2") AND attr.a = "x"'],
	["", "attr.job", 'say "hi"', `attr.job = 'say "hi"'`],
])("a breakdown value picked under %j", (where, key, value, expected) => {
	expect(appendWhereFilter(where, key, value)).toBe(expected)
})
