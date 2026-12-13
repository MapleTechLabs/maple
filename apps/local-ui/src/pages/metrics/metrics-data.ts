import type { MetricsListData } from "./catalog"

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
