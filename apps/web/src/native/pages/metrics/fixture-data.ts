/** The metrics pages' fixture rows: the catalog, a long catalog, the type counts and sparklines. */
import { Array as Arr, String as Str } from "effect"
import type { MetricRow } from "../../../page/metrics/shared"
import type { MetricsSummaryRow, SparklineSeries } from "../../queries/metrics"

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
	...overrides,
})

/** Six rows over five metrics: every type, a metric on two services, one with no service. */
export const CATALOG: ReadonlyArray<MetricRow> = [
	metricRow("http.server.request.duration", "histogram", {
		metricUnit: "s",
		metricDescription: "Duration of HTTP server requests.",
	}),
	metricRow("http.server.request.duration", "histogram", { serviceName: "payment-svc", metricUnit: "s" }),
	metricRow("process.cpu.time", "sum", { metricUnit: "s", isMonotonic: true }),
	metricRow("process.memory.usage", "gauge", { metricUnit: "By", serviceName: "" }),
	metricRow("queue.depth", "gauge"),
	metricRow("rpc.latency", "exponential_histogram", { metricUnit: "ms" }),
]

/** Thirty metrics: more than one grid page. */
export const MANY: ReadonlyArray<MetricRow> = Arr.map(Arr.range(1, 30), (index) =>
	metricRow(`app.metric.${Str.padStart(2, "0")(String(index))}`, index % 2 === 0 ? "sum" : "gauge"),
)

export const SUMMARY: ReadonlyArray<MetricsSummaryRow> = [
	{ metricType: "histogram", metricCount: 1, dataPointCount: 2400 },
	{ metricType: "sum", metricCount: 1, dataPointCount: 1200 },
	{ metricType: "gauge", metricCount: 2, dataPointCount: 2400 },
]

const sparkPoints = (base: number) =>
	Arr.map(Arr.range(0, 5), (index) => ({
		bucket: `2026-10-01 0${index}:00:00`,
		avgValue: base + index,
		sumValue: base * index,
		dataPointCount: 10 + index,
	}))

/** A sparkline answer for `metricNames`: six rising points each, offset by the name's place. */
export const fixtureSparklines = (metricNames: ReadonlyArray<string>): SparklineSeries =>
	Arr.map(metricNames, (metricName, index) => ({ metricName, points: sparkPoints(index + 1) }))
