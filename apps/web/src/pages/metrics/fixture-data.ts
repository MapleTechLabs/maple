/** The metrics pages' fixture rows: the catalog, a long catalog, the type counts and sparklines. */
import { Number as Num, Array as Arr, String as Str } from "effect"
import type { MetricRow } from "./shared"
import type { MetricsSummaryRow, SparklineSeries } from "../../queries/metrics"
import type { MetricDistribution } from "../../queries/metric-detail"
import type { MetricExemplarRow } from "@maple/domain/http"

export const metricRow = (
	metricName: string,
	metricType: string,
	overrides: Partial<MetricRow> = {},
): MetricRow => ({
	metricName,
	metricType,
	serviceName: "checkout-api",
	metricDescription: "",
	metricUnit: "",
	dataPointCount: 1200,
	firstSeen: "2026-09-30 12:05:00",
	lastSeen: "2026-10-01 11:58:00",
	isMonotonic: false,
	temporalities: [],
	...overrides,
})

/** Six rows over five metrics: every type, a metric on two services, one with no service. */
export const CATALOG: ReadonlyArray<MetricRow> = [
	metricRow("http.server.request.duration", "histogram", {
		metricUnit: "s",
		metricDescription: "Duration of HTTP server requests.",
		temporalities: ["cumulative"],
	}),
	// The second service exports deltas: the metric's card names both.
	metricRow("http.server.request.duration", "histogram", {
		serviceName: "payment-svc",
		metricUnit: "s",
		temporalities: ["delta"],
	}),
	metricRow("process.cpu.time", "sum", {
		metricUnit: "s",
		isMonotonic: true,
		temporalities: ["cumulative"],
	}),
	metricRow("process.memory.usage", "gauge", { metricUnit: "By", serviceName: "" }),
	metricRow("queue.depth", "gauge"),
	metricRow("rpc.latency", "exponential_histogram", { metricUnit: "ms", temporalities: ["delta"] }),
]

/** Thirty metrics: more than one grid page. */
export const MANY: ReadonlyArray<MetricRow> = Arr.map(Arr.range(1, 30), (index) =>
	metricRow(
		`app.metric.${Str.padStart(2, "0")(String(index))}`,
		Num.remainder(index, 2) === 0 ? "sum" : "gauge",
	),
)

export const SUMMARY: ReadonlyArray<MetricsSummaryRow> = [
	{ metricType: "histogram", metricCount: 1, dataPointCount: 2400 },
	{ metricType: "sum", metricCount: 1, dataPointCount: 1200 },
	{ metricType: "gauge", metricCount: 2, dataPointCount: 2400 },
]

const sparkPoints = (base: number) =>
	Arr.map(Arr.range(0, 5), (index) => ({
		bucket: `2026-10-01 0${index}:00:00`,
		avgValue: Num.sum(base, index),
		sumValue: Num.multiply(base, index),
		dataPointCount: Num.sum(10, index),
	}))

/** A sparkline answer for `metricNames`: six rising points each, offset by the name's place. */
export const fixtureSparklines = (metricNames: ReadonlyArray<string>): SparklineSeries =>
	Arr.map(metricNames, (metricName, index) => ({ metricName, points: sparkPoints(Num.increment(index)) }))

// A metric's page: `http.server.request.duration` and its reads.

export const DETAIL_NAME = "http.server.request.duration"

export const detailRow = (metricType: string, overrides: Partial<MetricRow> = {}) =>
	metricRow(DETAIL_NAME, metricType, {
		metricUnit: "s",
		metricDescription: "Duration of HTTP server requests.",
		dataPointCount: 2000,
		...overrides,
	})

/** The histogram on two services. */
export const HISTOGRAM_ROWS: ReadonlyArray<MetricRow> = [
	detailRow("histogram"),
	detailRow("histogram", { serviceName: "payment-svc" }),
]

export const ATTRIBUTE_KEYS = [
	{ attributeKey: "http.route", usageCount: 4100 },
	{ attributeKey: "http.method", usageCount: 3900 },
]

export const RESOURCE_KEYS = [
	{ attributeKey: "service.name", usageCount: 4100 },
	{ attributeKey: "host.name", usageCount: 4100 },
	{ attributeKey: "k8s.pod.name", usageCount: 2600 },
]

/** Two libraries record the metric; datapoints sent without a scope come back with an empty name. */
export const SCOPES = [
	{ name: "@opentelemetry/instrumentation-http", version: "0.57.1", count: 3600 },
	{ name: "io.opentelemetry.ktor-3.0", version: "", count: 480 },
	{ name: "", version: "", count: 20 },
]

export const BREAKDOWN = [
	{ name: "payment-svc", value: 0.171 },
	{ name: "checkout-api", value: 0.092 },
]

const MINUTE_A = "2026-10-01T11:00:00.000Z"
const MINUTE_B = "2026-10-01T11:01:00.000Z"

const exemplar = (bucket: string, value: number, traceId: string): MetricExemplarRow => ({
	bucket,
	timestamp: bucket,
	value,
	traceId,
	spanId: `${traceId}-span`,
	serviceName: "checkout-api",
})

export const EXEMPLARS: ReadonlyArray<MetricExemplarRow> = [
	exemplar(MINUTE_A, 2.5, "trace-slow"),
	exemplar(MINUTE_A, 0.04, "trace-fast"),
	exemplar(MINUTE_B, 0.3, "trace-mid"),
]

const cell = (bucket: string, lowerBound: number | null, upperBound: number | null, count: number) => ({
	bucket,
	lowerBound,
	upperBound,
	count,
})

export const DISTRIBUTION: MetricDistribution = {
	rows: [cell(MINUTE_A, null, 0.1, 40), cell(MINUTE_A, 1, null, 3), cell(MINUTE_B, 0.1, 1, 12)],
	bucketSeconds: 60,
}
