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

export const FIXTURE_HISTOGRAM: MetricEntry = {
	...FIXTURE_GAUGE,
	metricName: "http.server.duration",
	metricType: "histogram",
	metricUnit: "ms",
	metricDescription: "",
}
