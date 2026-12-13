/** Operator Overview warehouse reads and two expensive widget paths. Use a populated snapshot. */
import * as Bench from "@maple-dev/effect-orm/benchmark"
import { OrgId } from "@maple/domain"
import * as CH from "@maple/query-engine/ch"
import {
	computeBucketSeconds,
	formatWarehouseDateTime,
	parseWarehouseDateTime,
} from "@maple/query-engine/datetime"

const end = process.env.BENCH_END ? parseWarehouseDateTime(process.env.BENCH_END) : Date.now()
const hoursAgo = (hours: number) => formatWarehouseDateTime(end - hours * 3_600_000)
const window = {
	orgId: OrgId.make(process.env.BENCH_ORG ?? "org_sql_catalog"),
	startTime: hoursAgo(24),
	endTime: hoursAgo(0),
}
const chart = { ...window, bucketSeconds: computeBucketSeconds(end - 86_400_000, end) }
const environments = [process.env.BENCH_ENVIRONMENT ?? "production"]

export default Bench.defineSuite({
	name: "dashboard",
	dataset: "dashboard-snapshot",
	cases: [
		Bench.query({
			results: "unordered",
			id: "overview/facets",
			inputs: window,
			compile: (i) => CH.compileUnion(CH.servicesFacetsQuery(), i),
		}),
		Bench.query({
			results: "unordered",
			id: "overview/presence",
			inputs: { ...window, startTime: hoursAgo(30 * 24) },
			compile: (i) => CH.compileUnion(CH.signalPresenceQuery(), i),
		}),
		Bench.query({
			results: "unordered",
			id: "overview/usage",
			inputs: { ...window, previousStartTime: hoursAgo(48), previousEndTime: window.startTime },
			compile: (i) => CH.compile(CH.serviceUsageWithPreviousQuery({}), i),
		}),
		Bench.query({
			results: "unordered",
			id: "overview/health",
			inputs: { ...window, environments },
			compile: (i) => CH.compile(CH.serviceHealthSnapshotQuery({ environments: i.environments }), i),
		}),
		Bench.query({
			results: "unordered",
			id: "overview/series",
			inputs: { ...chart, environments },
			compile: (i) =>
				CH.compile(
					CH.tracesTimeseriesQuery({
						metric: "count",
						allMetrics: true,
						rootOnly: true,
						needsSampling: true,
						bucketSeconds: i.bucketSeconds,
						environments: i.environments,
					}),
					i,
				),
		}),
		Bench.query({
			results: "unordered",
			id: "overview/log-volume",
			inputs: { ...chart, environments },
			compile: (i) =>
				CH.compile(
					CH.logsTimeseriesQuery({
						bucketSeconds: i.bucketSeconds,
						environments: i.environments,
					}),
					i,
				),
		}),
		Bench.query({
			results: "unordered",
			id: "overview/sampling-refinement",
			inputs: chart,
			compile: (i) =>
				CH.compile(
					CH.metricsTimeseriesRateQuery({
						metric: "increase",
						metricType: "sum",
						groupBy: ["service"],
						metricNames: ["span.metrics.calls", "calls"],
						bucketSeconds: i.bucketSeconds,
						attributeFilters: [{ key: "span.kind", value: "SPAN_KIND_SERVER", mode: "equals" }],
					}),
					i,
				),
		}),
		Bench.query({
			results: "unordered",
			id: "widgets/trace-facets",
			inputs: { ...window, host: process.env.BENCH_HOST ?? "web" },
			compile: (i) =>
				CH.compileUnion(
					CH.tracesFacetsQuery({
						attributeFilterKey: "http.method",
						attributeFilterValue: "GE",
						attributeFilterValueMatchMode: "contains",
						resourceFilterKey: "host.name",
						resourceFilterValue: i.host,
					}),
					i,
				),
		}),
		Bench.query({
			results: "unordered",
			id: "widgets/exponential-p95",
			inputs: { ...chart, metricName: process.env.BENCH_METRIC ?? "db.client.operation.duration" },
			compile: (i) =>
				CH.compile(
					CH.metricsTimeseriesQuery({
						metric: "p95",
						metricType: "exponential_histogram",
						groupBy: ["service"],
					}),
					i,
				),
		}),
	],
})
