/** One metric's entry, series and breakdown for the Local metric detail page's tests and baselines. */
import { Number as Num, Array as Arr } from "effect"
import type { MetricEntry } from "../metrics/catalog"

export const FIXTURE_GAUGE: MetricEntry = {
	metricName: "process.memory.usage",
	metricType: "gauge",
	metricUnit: "By",
	metricDescription: "Resident memory of the process.",
	serviceNames: ["checkout", "web"],
	dataPointCount: 1240,
	firstSeen: "2026-10-01T11:20:00.000Z",
	lastSeen: "2026-10-01T11:59:00.000Z",
	isMonotonic: false,
}

export const FIXTURE_COUNTER: MetricEntry = {
	...FIXTURE_GAUGE,
	metricName: "http.server.request.count",
	metricType: "sum",
	metricUnit: "{request}",
	metricDescription: "",
	isMonotonic: true,
}

export const FIXTURE_HISTOGRAM: MetricEntry = {
	...FIXTURE_GAUGE,
	metricName: "http.server.duration",
	metricType: "histogram",
	metricUnit: "ms",
	metricDescription: "",
}

const MINUTES = [20, 25, 30, 35, 40, 45, 50, 55]

export const FIXTURE_SERIES = Arr.flatMap(MINUTES, (minute, index) => [
	{
		bucket: `2026-10-01T11:${minute}:00.000Z`,
		series: "checkout",
		value: Num.sum(500, Num.multiply(index, 10)),
	},
	{
		bucket: `2026-10-01T11:${minute}:00.000Z`,
		series: "web",
		value: Num.subtract(300, Num.multiply(index, 5)),
	},
])

export const FIXTURE_BREAKDOWN = [
	{ name: "checkout", avgValue: 534.5, sumValue: 9021, count: 840 },
	{ name: "", avgValue: 12, sumValue: 40, count: 3 },
	{ name: "web", avgValue: 281, sumValue: 3400, count: 397 },
]
