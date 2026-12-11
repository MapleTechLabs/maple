import { describe, expect, it } from "vitest"
import { renderQueryData } from "../tools/query-data"
import { bucketLabels, formatMetricValue, inferQueryDataUnit } from "./format-query-result"
import { renderToolDoc } from "./tool-doc"
import { Array as Arr, String as Str } from "effect"

describe("bucketLabels", () => {
	it("prints only the time within one day", () => {
		const { labels, lastIsPartial } = bucketLabels(
			["2026-09-01 10:00:00", "2026-09-01 11:00:00"],
			"2026-09-01 12:00:00",
		)
		expect(labels).toEqual(["10:00:00", "11:00:00"])
		expect(lastIsPartial).toBe(false)
	})

	it("prints the date once the series spans more than one day", () => {
		const { labels } = bucketLabels(
			["2026-09-01T00:00:00Z", "2026-09-02T00:00:00Z", "2026-09-03T00:00:00Z"],
			"2026-09-04 00:00:00",
		)
		expect(labels).toEqual(["2026-09-01 00:00:00", "2026-09-02 00:00:00", "2026-09-03 00:00:00"])
	})

	it("marks a trailing bucket that runs past the window end", () => {
		const { labels, lastIsPartial } = bucketLabels(
			["2026-09-01 10:00:00", "2026-09-01 10:05:00"],
			"2026-09-01 10:07:30",
		)
		expect(lastIsPartial).toBe(true)
		expect(labels[1]).toBe("10:05:00 (partial)")
	})
})

describe("query_data timeseries rendering", () => {
	const output = (series: ReadonlyArray<Record<string, number>>) => ({
		timeRange: { start: "2026-09-01 10:00:00", end: "2026-09-01 10:12:00" },
		kind: "timeseries" as const,
		metric: "error_rate",
		queryContext: { source: "traces" as const },
		unit: "percent" as const,
		result: {
			kind: "timeseries" as const,
			data: Arr.map(series, (s, i) => ({
				bucket: `2026-09-01 10:${Str.padStart(2, "0")(String(i * 5))}:00`,
				series: s,
			})),
		},
	})

	it("renders a bucket with no rows as no data, never as 0", () => {
		const text = renderToolDoc(renderQueryData(output([{ value: 0.5 }, {}, {}])))
		expect(text).toContain("| 10:05:00 | - |")
		expect(text).not.toContain("| 0.00% |")
		expect(text).toContain("no rows in that bucket")
		expect(text).toContain("10:10:00 (partial)")
	})
})

describe("formatMetricValue", () => {
	it("rounds a sample-weighted trace count and keeps the fraction of an averaged metric count", () => {
		expect(formatMetricValue("count", 1.5)).toBe("2")
		expect(formatMetricValue("count", 1.5, { fractionalCounts: true })).toBe("1.5")
	})
})

describe("inferQueryDataUnit", () => {
	const metricUnit = (
		declaredUnit: string | undefined,
		metric = "avg",
		name = "http.server.request.duration",
	) => inferQueryDataUnit("metrics", metric, name, declaredUnit)

	it("reads the metric's declared unit before its name", () => {
		// The OTel HTTP duration is in seconds; the name alone reads as milliseconds.
		expect(metricUnit("s")).toBe("duration_s")
		expect(metricUnit("ms")).toBe("duration_ms")
		expect(metricUnit("us")).toBe("duration_us")
		expect(metricUnit("ns")).toBe("duration_ns")
		expect(metricUnit("By", "avg", "process.runtime.heap")).toBe("bytes")
		expect(metricUnit("%", "avg", "system.cpu.load")).toBe("percent_100")
		expect(metricUnit("1", "avg", "queue.memory.size")).toBe("number")
	})

	it("reads a unit it has no name for as a plain number, not as the name's guess", () => {
		expect(metricUnit("KiBy", "avg", "jvm.memory.used")).toBe("number")
		expect(metricUnit("{request}", "avg", "http.server.duration")).toBe("number")
		// A sender's unit text is never read off the table's prototype.
		expect(metricUnit("constructor", "avg", "jvm.memory.used")).toBe("number")
		expect(metricUnit("__proto__", "avg", "jvm.memory.used")).toBe("number")
	})

	it("guesses from the name only when no unit was declared", () => {
		expect(metricUnit(undefined)).toBe("duration_ms")
		expect(metricUnit("")).toBe("duration_ms")
		expect(metricUnit(" ", "avg", "process.memory.usage")).toBe("bytes")
	})

	it("counts datapoints as a number whatever the metric measures", () => {
		expect(metricUnit("s", "count")).toBe("number")
		expect(metricUnit(undefined, "count")).toBe("number")
	})

	it("reads a rate of a dimensionless counter as per second", () => {
		expect(metricUnit("1", "rate", "http.server.requests")).toBe("requests_per_sec")
		expect(metricUnit("{request}", "rate", "http.server.requests")).toBe("requests_per_sec")
		expect(metricUnit("By", "rate", "network.io")).toBe("bytes")
		// A declared unit with no name here is not a request rate.
		expect(metricUnit("KiBy", "rate", "network.io")).toBe("number")
		expect(metricUnit("Cel", "rate", "cpu.temperature")).toBe("number")
	})

	it("reads a rate of seconds as a plain number: seconds per second is a ratio, not a duration", () => {
		expect(metricUnit("s", "rate", "process.cpu.time")).toBe("number")
	})

	it("reads a name that says percent as 0 to 100, and an error rate as a 0 to 1 ratio", () => {
		expect(metricUnit(undefined, "avg", "disk.used_percent")).toBe("percent_100")
		expect(metricUnit(undefined, "avg", "http.error_rate")).toBe("percent")
	})

	it("counts series as a number when that is how they are combined", () => {
		expect(inferQueryDataUnit("metrics", "avg", "process.memory.usage", "By", "count")).toBe("number")
		expect(inferQueryDataUnit("metrics", "rate", "http.server.requests", "1", "count")).toBe("number")
	})

	it("leaves traces and logs on their own vocabulary", () => {
		expect(inferQueryDataUnit("traces", "p95_duration", undefined, "s")).toBe("duration_ms")
		expect(inferQueryDataUnit("logs", "count")).toBe("number")
	})
})
