/** Metric catalog, type summary and sparklines for the Local metrics pages' tests and baselines. */
import { Number as Num, Array as Arr } from "effect"
import type { MetricsListData } from "./catalog"
import type { MetricSparkline, SummaryRow } from "./fetch"

const entry = (
	metricName: string,
	metricType: string,
	serviceNames: ReadonlyArray<string>,
	extra: Readonly<{ metricUnit?: string; isMonotonic?: boolean; dataPointCount?: number }> = {},
) => ({
	metricName,
	metricType,
	metricUnit: extra.metricUnit ?? "",
	metricDescription: "",
	serviceNames,
	dataPointCount: extra.dataPointCount ?? 120,
	firstSeen: "2026-10-01T11:20:00.000Z",
	lastSeen: "2026-10-01T12:00:00.000Z",
	isMonotonic: extra.isMonotonic ?? false,
})

export const FIXTURE_METRICS_LIST: MetricsListData = {
	entries: [
		entry("http.server.request.count", "sum", ["checkout", "web"], {
			metricUnit: "{request}",
			isMonotonic: true,
		}),
		entry("process.memory.usage", "gauge", ["checkout"], { metricUnit: "By" }),
		entry("http.server.duration", "histogram", ["web"], { metricUnit: "ms", dataPointCount: 1 }),
	],
	serviceFacets: [
		{ name: "checkout", count: 2 },
		{ name: "web", count: 2 },
	],
}

export const FIXTURE_METRICS_SUMMARY: ReadonlyArray<SummaryRow> = [
	{ metricType: "sum", metricCount: 1, dataPointCount: 120 },
	{ metricType: "gauge", metricCount: 1, dataPointCount: 120 },
	{ metricType: "histogram", metricCount: 1, dataPointCount: 1 },
]

const points = (values: ReadonlyArray<number>) =>
	Arr.map(values, (avgValue, index) => ({
		bucket: `2026-10-01T11:${Num.sum(20, Num.multiply(index, 10))}:00.000Z`,
		avgValue,
		sumValue: avgValue,
		dataPointCount: 10,
	}))

export const FIXTURE_SPARKLINES: ReadonlyArray<MetricSparkline> = [
	{ metricName: "http.server.request.count", points: points([10, 25, 40, 42, 60]) },
	{ metricName: "process.memory.usage", points: points([512, 530, 498, 540, 560]) },
	{ metricName: "http.server.duration", points: points([12]) },
]

/** The chart colours a test reads: none, so each token draws with its fallback. */
export const FIXTURE_THEME: Readonly<Record<string, string>> = {}
