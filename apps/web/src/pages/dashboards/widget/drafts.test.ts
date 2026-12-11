import { describe, expect, test } from "vitest"
import { createQueryDraft, resetQueryForDataSource } from "@maple/query-client/query-builder"
import { inferDefaultUnitForQueries, inferDisplayUnitForQuery } from "./drafts"

describe("inferDisplayUnitForQuery", () => {
	// `requests_per_sec` divides by the bucket width: right for per-bucket counts,
	// 60x low on a 60 s bucket for a metrics rate, which is already per second.
	test("a metrics rate is not rescaled as requests per second", () => {
		const unit = inferDisplayUnitForQuery({
			dataSource: "metrics",
			aggregation: "rate",
			metricName: "http.server.request.count",
		})
		expect(unit).not.toBe("requests_per_sec")
	})
})

const metric = (metricName: string, aggregation: string, metricType = "gauge") => ({
	dataSource: "metrics",
	aggregation,
	metricName,
	metricType,
})

describe("a metrics query's unit", () => {
	// The OTel HTTP duration histogram is in seconds; its name alone reads as milliseconds.
	test("is the unit the metric reports, not the one its name suggests", () => {
		const query = metric("http.server.request.duration", "p95", "histogram")
		expect(inferDisplayUnitForQuery(query)).toBe("duration_ms")
		expect(inferDisplayUnitForQuery(query, { "http.server.request.duration::histogram": "s" })).toBe(
			"duration_s",
		)
	})

	test("reads a declared unit whose name says nothing", () => {
		expect(inferDisplayUnitForQuery(metric("jvm.gc.pause", "avg"), { "jvm.gc.pause::gauge": "ms" })).toBe(
			"duration_ms",
		)
		expect(
			inferDisplayUnitForQuery(metric("queue.backlog", "max"), { "queue.backlog::gauge": "By" }),
		).toBe("bytes")
	})

	test("a declared unit overrules a name that suggests another", () => {
		// `{request}` is a count: "size" in the name must not make it bytes.
		expect(
			inferDisplayUnitForQuery(metric("http.request.size", "avg"), {
				"http.request.size::gauge": "{request}",
			}),
		).toBe("number")
	})

	test("a count or a rate of the metric is no longer in its unit", () => {
		const units = { "http.server.request.duration::histogram": "s" }
		const of = (aggregation: string) =>
			inferDisplayUnitForQuery(metric("http.server.request.duration", aggregation, "histogram"), units)
		expect(of("count")).toBe("number")
		expect(of("rate")).toBe("number")
		expect(of("avg")).toBe("duration_s")
	})

	test("a unit the picker has no token for stays a plain number", () => {
		expect(
			inferDisplayUnitForQuery(metric("process.memory.usage", "avg"), {
				"process.memory.usage::gauge": "MiBy",
			}),
		).toBe("number")
	})

	test("falls back to the name only when the metric reports no unit", () => {
		expect(inferDisplayUnitForQuery(metric("process.memory.usage", "avg"), {})).toBe("bytes")
		expect(
			inferDisplayUnitForQuery(metric("process.memory.usage", "avg"), {
				"process.memory.usage::gauge": " ",
			}),
		).toBe("bytes")
	})

	test("the unit belongs to the metric of that type", () => {
		expect(
			inferDisplayUnitForQuery(metric("app.latency", "avg", "gauge"), {
				"app.latency::histogram": "s",
			}),
		).toBe("duration_ms")
	})

	test("the widget's unit is the one every visible query agrees on", () => {
		const base = resetQueryForDataSource(createQueryDraft(0), "metrics")
		const query = (metricName: string, id: string) =>
			base.dataSource === "metrics"
				? [{ ...base, id, metricName, metricType: "gauge" as const, aggregation: "avg" }]
				: []
		const units = { "a.wait::gauge": "s", "b.wait::gauge": "s", "c.wait::gauge": "ms" }
		expect(inferDefaultUnitForQueries([...query("a.wait", "a"), ...query("b.wait", "b")], units)).toBe(
			"duration_s",
		)
		expect(
			inferDefaultUnitForQueries([...query("a.wait", "a"), ...query("c.wait", "c")], units),
		).toBeUndefined()
	})
})
