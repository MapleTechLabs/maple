import { assert, describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Number as Num, Record as Rec, String as Str } from "effect"
import { compile, compileUnsafe, type CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import {
	metricsTimeseriesQuery,
	metricsTimeseriesRateQuery,
	metricsBreakdownQuery,
	metricsSparklinesQuery,
	listMetricsQuery,
	listMetricsWithTemporalityQuery,
	metricExemplarsQuery,
	metricTemporalityRawQuery,
	metricsSummaryQuery,
} from "./metrics"
import { MetricExemplarsRequest, MetricName, OrgId } from "@maple/domain"
import { baselineWarehouseCapabilities } from "../../capabilities"
import { metricExemplars } from "../../registry/queries"
import { tryInlineNestedCteReads } from "../../runtime/raw-sql-ctes"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
	bucketSeconds: 3600,
	metricName: "cpu.utilization",
}

describe("metricsTimeseriesQuery", () => {
	it("compiles value timeseries (sum)", () => {
		const q = metricsTimeseriesQuery({ metricType: "sum" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM metrics_sum")
		// Stage one reduces each series in the bucket, stage two combines them.
		expect(sql).toContain("ifNull(ifNotFinite(avg(metrics_sum.Value), 0), 0) AS seriesValue")
		expect(sql).toContain("GROUP BY bucket, groupName, series")
		expect(sql).toContain("ifNull(ifNotFinite(avg(per_series.seriesValue), 0), 0) AS value")
		expect(sql).toContain("INTERVAL 3600 SECOND")
		expect(sql).toContain("ORDER BY bucket ASC")
	})

	it("filters by deployment environment via ResourceAttributes", () => {
		// Metrics tables carry no pre-extracted DeploymentEnv column, so the env
		// scope reads the resource-attribute map directly.
		const q = metricsTimeseriesQuery({ metricType: "sum", environments: ["production"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain(
			"coalesce(nullIf(metrics_sum.ResourceAttributes['deployment.environment.name'], ''), metrics_sum.ResourceAttributes['deployment.environment']) IN ('production')",
		)
	})

	it("omits the environment predicate when no environments are selected", () => {
		const q = metricsTimeseriesQuery({ metricType: "sum", environments: [] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).not.toContain("deployment.environment")
	})

	it("compiles value timeseries (gauge)", () => {
		const q = metricsTimeseriesQuery({ metricType: "gauge" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM metrics_gauge")
	})

	it("compiles histogram timeseries", () => {
		const q = metricsTimeseriesQuery({ metricType: "histogram" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM metrics_histogram")
		// Observations merge across series: the exact distribution average of
		// what each sample added, so a cumulative series is not read as a total.
		expect(sql).toContain("merged.total / merged.observations")
		expect(sql).toContain("toUInt64(merged.observations) AS dataPointCount")
		expect(sql).not.toContain("per_series")
		// Nullable extrema fall back to 0 so an all-NULL bucket still decodes
		// through the non-null Float64 row contract.
		const max = compileUnsafe(
			metricsTimeseriesQuery({ metricType: "histogram", metric: "max" }),
			baseParams,
		)
		expect(max.sql).toContain("ifNull(merged.maxValue, 0) AS value")
	})

	it("compiles exponential_histogram timeseries", () => {
		const q = metricsTimeseriesQuery({ metricType: "exponential_histogram" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM metrics_exponential_histogram")
	})

	it("applies groupByAttributeKey", () => {
		const q = metricsTimeseriesQuery({
			metricType: "sum",
			groupBy: ["attribute"],
			groupByAttributeKey: "region",
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("metrics_sum.Attributes['region']")
	})

	it("joins several attribute and resource keys into one group label", () => {
		const q = metricsTimeseriesQuery({
			metricType: "gauge",
			groupBy: ["service", "attribute", "resource_attribute"],
			groupByAttributeKeys: ["namespace", "job"],
			groupByResourceAttributeKeys: ["host.name"],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain(
			"arrayStringConcat(arrayFilter(x -> x != '', [metrics_gauge.ServiceName, metrics_gauge.Attributes['namespace'], metrics_gauge.Attributes['job'], metrics_gauge.ResourceAttributes['host.name']]), ' · ') AS groupName",
		)
	})

	it("combines series with the requested space aggregation", () => {
		const q = metricsTimeseriesQuery({ metricType: "gauge", metric: "latest", spaceAggregation: "max" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("argMax(metrics_gauge.Value, metrics_gauge.TimeUnix) AS seriesValue")
		expect(sql).toContain("max(per_series.seriesValue) AS value")
	})

	it("caps grouped value timeseries before returning the long tail", () => {
		const q = metricsTimeseriesQuery({
			metricType: "sum",
			groupBy: ["service"],
			seriesLimit: 7,
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("max(value) OVER (PARTITION BY groupName)")
		expect(sql).toContain("__series_rank <= 7")
	})

	it("applies an attribute filter", () => {
		const q = metricsTimeseriesQuery({
			metricType: "sum",
			attributeFilters: [{ key: "region", mode: "equals", value: "us-east-1" }],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("Attributes['region'] = 'us-east-1'")
	})

	it("applies groupByResourceAttributeKey against ResourceAttributes", () => {
		const q = metricsTimeseriesQuery({
			metricType: "gauge",
			groupBy: ["resource_attribute"],
			groupByResourceAttributeKey: "host.name",
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("metrics_gauge.ResourceAttributes['host.name']")
	})

	it("applies resourceAttributeFilters", () => {
		const q = metricsTimeseriesQuery({
			metricType: "gauge",
			resourceAttributeFilters: [{ key: "k8s.cluster.name", mode: "equals", value: "prod-us-east" }],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ResourceAttributes['k8s.cluster.name'] = 'prod-us-east'")
	})
})

describe("metricsTimeseriesRateQuery", () => {
	it("caps grouped rate timeseries before returning the long tail", () => {
		const q = metricsTimeseriesRateQuery({ groupBy: ["service"], seriesLimit: 7 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("max(value) OVER (PARTITION BY groupName)")
		expect(sql).toContain("__series_rank <= 7")
	})

	it("compiles CTE-based rate query", () => {
		const q = metricsTimeseriesRateQuery({})
		const { sql } = compileUnsafe(q, baseParams)
		// Partition must isolate each pod/series (ResourceAttributes), otherwise
		// deltas are computed across interleaved replicas. StartTimeUnix stays out
		// of the key so a restart is visible to the reset branch.
		expect(sql).toContain(
			"PARTITION BY metrics_sum.ServiceName, metrics_sum.MetricName, " +
				"cityHash64(mapKeys(metrics_sum.Attributes), mapValues(metrics_sum.Attributes)), " +
				"cityHash64(mapKeys(metrics_sum.ResourceAttributes), mapValues(metrics_sum.ResourceAttributes)) " +
				"ORDER BY metrics_sum.TimeUnix ASC",
		)
		expect(sql).toContain("ROWS BETWEEN 1 PRECEDING AND CURRENT ROW")
	})

	// Verified against clickhouse-local on a fixture with a value-drop reset, a
	// StartTimeUnix restart, a StartTimeUnix == TimeUnix exporter and a delta
	// series: increase 35 + 1030 + 20 + 7 = 1092 over one 300s bucket.
	it("computes reset-aware per-series deltas", () => {
		const { sql } = compileUnsafe(metricsTimeseriesRateQuery({}), baseParams)
		const lag = (col: string) => `lagInFrame(metrics_sum.${col}, 1, metrics_sum.${col}) OVER (`
		// Delta temporality: the sample is the increment.
		expect(sql).toContain("multiIf(AggregationTemporality = 1, metrics_sum.Value, ")
		// Value dropped: a reset, count the new value.
		expect(sql).toContain(`metrics_sum.Value < ${lag("Value")}`)
		// StartTimeUnix moved past the previous sample (and is not stamped per point).
		expect(sql).toContain(`(metrics_sum.StartTimeUnix > ${lag("TimeUnix")}`)
		expect(sql).toContain("AND metrics_sum.StartTimeUnix < metrics_sum.TimeUnix)")
		// Otherwise the plain difference; a series' first sample diffs against itself (0).
		expect(sql).toContain(`metrics_sum.Value - ${lag("Value")}`)
	})

	it("does not depend on IsMonotonic", () => {
		const { sql } = compileUnsafe(metricsTimeseriesRateQuery({}), baseParams)
		expect(sql).not.toContain("IsMonotonic")
	})

	it("derives rate from the bucket increase, not a sum of per-sample rates", () => {
		const { sql } = compileUnsafe(metricsTimeseriesRateQuery({}), baseParams)
		// Divided by the seconds of the bucket inside the window, so a partial
		// first or last bucket is not understated.
		expect(sql).toContain("sum(with_deltas.delta) AS increase")
		expect(sql).toContain("sum(per_series.increase) / min(least(")
		expect(sql).toContain("greatest(toUnixTimestamp(per_series.bucket)")
		expect(sql).not.toContain("time_delta")
	})

	it("reads metrics_gauge for counters stored as gauges", () => {
		const { sql } = compileUnsafe(metricsTimeseriesRateQuery({ metricType: "gauge" }), baseParams)
		expect(sql).toContain("FROM metrics_gauge")
		expect(sql).not.toContain("AggregationTemporality")
		expect(sql).toContain("multiIf(metrics_gauge.Value < lagInFrame(metrics_gauge.Value")
	})

	it("uses a fixed previous-sample lookback when given", () => {
		const q = metricsTimeseriesRateQuery({ lookbackSeconds: 600 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("- INTERVAL 600 SECOND")
	})

	it("reads an exists filter as 'has a non-empty label'", () => {
		const q = metricsTimeseriesRateQuery({ attributeFilters: [{ key: "worker", mode: "exists" }] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("Attributes['worker'] != ''")
	})

	it("applies serviceName filter in CTE", () => {
		const q = metricsTimeseriesRateQuery({ serviceName: "api" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName = 'api'")
	})

	it("applies an attribute filter in the CTE", () => {
		const q = metricsTimeseriesRateQuery({
			attributeFilters: [{ key: "region", mode: "equals", value: "us-east-1" }],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("Attributes['region'] = 'us-east-1'")
	})

	it("applies groupByAttributeKey", () => {
		const q = metricsTimeseriesRateQuery({ groupBy: ["attribute"], groupByAttributeKey: "host" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("metrics_sum.Attributes['host']")
	})

	it("applies groupByResourceAttributeKey through the deltas CTE", () => {
		const q = metricsTimeseriesRateQuery({
			groupBy: ["resource_attribute"],
			groupByResourceAttributeKey: "k8s.pod.name",
		})
		const { sql } = compileUnsafe(q, baseParams)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the group key reads the requested attribute
		expect(sql).toContain("ResourceAttributes['k8s.pod.name'] AS groupName")
	})

	it("applies resourceAttributeFilters in the CTE", () => {
		const q = metricsTimeseriesRateQuery({
			resourceAttributeFilters: [{ key: "host.name", mode: "equals", value: "web-01" }],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ResourceAttributes['host.name'] = 'web-01'")
	})

	it("falls back to raw metrics_sum when resource opts are present (hourly rollup lacks the map)", () => {
		const withGroup = metricsTimeseriesRateQuery({
			metricName: "span.metrics.calls",
			bucketSeconds: 3600,
			groupByResourceAttributeKey: "host.name",
		})
		expect(compileUnsafe(withGroup, { ...baseParams, metricName: "span.metrics.calls" }).sql).toContain(
			"FROM metrics_sum",
		)

		const withFilter = metricsTimeseriesRateQuery({
			metricName: "span.metrics.calls",
			bucketSeconds: 3600,
			resourceAttributeFilters: [{ key: "host.name", mode: "equals", value: "web-01" }],
		})
		expect(compileUnsafe(withFilter, { ...baseParams, metricName: "span.metrics.calls" }).sql).toContain(
			"FROM metrics_sum",
		)
	})

	it("uses the hourly SpanMetrics calls rollup for hourly calls increases", () => {
		const q = metricsTimeseriesRateQuery({
			metricName: "span.metrics.calls",
			bucketSeconds: 3600,
		})
		const { sql } = compileUnsafe(q, { ...baseParams, metricName: "span.metrics.calls" })
		expect(sql).toContain("FROM span_metrics_calls_hourly")
		expect(sql).toContain("argMaxMerge(span_metrics_calls_hourly.LastValue) AS Value")
		expect(sql).toContain("FROM with_deltas")
		expect(sql).not.toContain("FROM metrics_sum")
	})

	it("reads no CTE from a nested level, which row-filtered warehouse tokens cannot resolve", () => {
		const q = metricsTimeseriesRateQuery({
			metricName: "span.metrics.calls",
			bucketSeconds: 3600,
			groupBy: ["service"],
		})
		const { sql } = compileUnsafe(q, { ...baseParams, metricName: "span.metrics.calls" })
		expect(tryInlineNestedCteReads(sql)).toBe(sql)
	})

	it("applies span.kind filters on the hourly SpanMetrics calls rollup", () => {
		const q = metricsTimeseriesRateQuery({
			metricName: "span.metrics.calls",
			bucketSeconds: 3600,
			attributeFilters: [{ key: "span.kind", mode: "equals", value: "SPAN_KIND_SERVER" }],
			groupBy: ["attribute"],
			groupByAttributeKey: "span.kind",
		})
		const { sql } = compileUnsafe(q, { ...baseParams, metricName: "span.metrics.calls" })
		expect(sql).toContain("span_metrics_calls_hourly")
		expect(sql).toContain("SpanKind = 'SPAN_KIND_SERVER'")
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the group key reads the requested attribute
		expect(sql).toContain("with_deltas.SpanKind AS groupName")
	})

	it("applies an environment filter in the CTE", () => {
		const q = metricsTimeseriesRateQuery({ environments: ["production", "staging"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain(
			"coalesce(nullIf(metrics_sum.ResourceAttributes['deployment.environment.name'], ''), metrics_sum.ResourceAttributes['deployment.environment']) IN ('production', 'staging')",
		)
	})

	it("falls back to raw metrics_sum when an environment filter is set", () => {
		// deployment.environment lives in ResourceAttributes, which the hourly
		// rollup folds into a fingerprint — it cannot serve the predicate.
		const q = metricsTimeseriesRateQuery({
			metricName: "span.metrics.calls",
			bucketSeconds: 3600,
			environments: ["production"],
		})
		const { sql } = compileUnsafe(q, { ...baseParams, metricName: "span.metrics.calls" })
		expect(sql).toContain("FROM metrics_sum")
		expect(sql).not.toContain("span_metrics_calls_hourly")
	})

	it("falls back to raw metrics_sum for a negated attribute filter", () => {
		const q = metricsTimeseriesRateQuery({
			metricName: "span.metrics.calls",
			bucketSeconds: 3600,
			attributeFilters: [
				{ key: "span.kind", mode: "equals", value: "SPAN_KIND_SERVER", negated: true },
			],
		})
		const { sql } = compileUnsafe(q, { ...baseParams, metricName: "span.metrics.calls" })
		expect(sql).toContain("FROM metrics_sum")
		expect(sql).toContain("NOT (Attributes['span.kind'] = 'SPAN_KIND_SERVER')")
	})

	it("falls back to raw metrics_sum for a label the rollup does not keep", () => {
		const q = metricsTimeseriesRateQuery({
			metricName: "span.metrics.calls",
			bucketSeconds: 3600,
			attributeFilters: [{ key: "http.route", mode: "equals", value: "/api" }],
		})
		const { sql } = compileUnsafe(q, { ...baseParams, metricName: "span.metrics.calls" })
		expect(sql).toContain("FROM metrics_sum")
		expect(sql).not.toContain("span_metrics_calls_hourly")
	})

	it("falls back to raw metrics_sum for non-hourly SpanMetrics calls buckets", () => {
		const q = metricsTimeseriesRateQuery({
			metricName: "span.metrics.calls",
			bucketSeconds: 60,
		})
		const { sql } = compileUnsafe(q, {
			...baseParams,
			metricName: "span.metrics.calls",
			bucketSeconds: 60,
		})
		expect(sql).toContain("FROM metrics_sum")
		expect(sql).not.toContain("span_metrics_calls_hourly")
	})

	it("matches a candidate metricNames set with MetricName IN (...)", () => {
		const q = metricsTimeseriesRateQuery({
			metricName: "span.metrics.calls",
			metricNames: ["span.metrics.calls", "calls"],
			bucketSeconds: 3600,
		})
		const { sql } = compileUnsafe(q, { ...baseParams, metricName: "span.metrics.calls" })
		// A multi-name IN(...) can't be served from the single-name hourly rollup,
		// so it stays on the raw path with an IN filter (no scalar equality).
		expect(sql).toContain("MetricName IN ('span.metrics.calls', 'calls')")
		expect(sql).toContain("FROM metrics_sum")
		expect(sql).not.toContain("span_metrics_calls_hourly")
		expect(sql).not.toContain("MetricName = {metricName")
	})
})

describe("metricsBreakdownQuery resource group-by", () => {
	it("groups by a resource attribute, not by service", () => {
		const q = metricsBreakdownQuery({
			metricType: "gauge",
			groupByResourceAttributeKey: "deployment.environment.name",
		})
		const { sql } = compileUnsafe(q, baseParams)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the group key reads the requested attribute
		expect(sql).toContain("ResourceAttributes['deployment.environment.name'] AS name")
		expect(sql).not.toContain("ServiceName AS name")
	})
})

describe("metricsSparklinesQuery", () => {
	it("compiles a batched IN query grouped per metric and bucket", () => {
		const q = metricsSparklinesQuery({
			metricType: "gauge",
			metricNames: ["cpu.utilization", "memory.usage"],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM metrics_gauge")
		expect(sql).toContain("MetricName IN ('cpu.utilization', 'memory.usage')")
		expect(sql).toContain("ifNull(ifNotFinite(avg(metrics_gauge.Value), 0), 0) AS avgValue")
		expect(sql).toContain("sum(metrics_gauge.Value) AS sumValue")
		expect(sql).toContain("count() AS dataPointCount")
		expect(sql).toContain("GROUP BY bucket, metricName")
		expect(sql).toContain("ORDER BY bucket ASC")
	})
})

// A point flagged NO_RECORDED_VALUE is stored with Value 0: read as a sample it is a false
// zero, and on a cumulative counter the next real sample reads as a reset.
describe("no-recorded-value points are skipped", () => {
	const STALE_SKIPPED = "bitAnd(Flags, 1) = 0"
	const occurrences = (sql: string) => Str.split(STALE_SKIPPED)(sql).length - 1

	it.each(["sum", "gauge", "histogram", "exponential_histogram"] as const)(
		"%s value timeseries",
		(metricType) => {
			const { sql } = compileUnsafe(metricsTimeseriesQuery({ metricType }), baseParams)
			expect(occurrences(sql)).toBe(1)
		},
	)

	it.each(["sum", "gauge"] as const)("%s rate timeseries", (metricType) => {
		const { sql } = compileUnsafe(metricsTimeseriesRateQuery({ metricType }), baseParams)
		expect(occurrences(sql)).toBe(1)
	})

	it.each(["sum", "gauge", "histogram"] as const)("%s sparklines", (metricType) => {
		const q = metricsSparklinesQuery({ metricType, metricNames: ["cpu.utilization"] })
		expect(occurrences(compileUnsafe(q, baseParams).sql)).toBe(1)
	})

	it.each(["sum", "gauge", "histogram"] as const)("%s breakdown", (metricType) => {
		const { sql } = compileUnsafe(metricsBreakdownQuery({ metricType }), baseParams)
		expect(occurrences(sql)).toBe(1)
	})
})

describe("metricsBreakdownQuery", () => {
	it("compiles value breakdown", () => {
		const q = metricsBreakdownQuery({ metricType: "sum" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM metrics_sum")
		expect(sql).toContain("ifNull(ifNotFinite(avg(metrics_sum.Value), 0), 0) AS avgValue")
		expect(sql).toContain("GROUP BY name")
		expect(sql).toContain("ORDER BY count DESC")
		expect(sql).toContain("LIMIT 10")
	})

	it("selects min and max for breakdowns", () => {
		const { sql } = compileUnsafe(metricsBreakdownQuery({ metricType: "gauge" }), baseParams)
		expect(sql).toContain("min(metrics_gauge.Value) AS minValue")
		expect(sql).toContain("max(metrics_gauge.Value) AS maxValue")
	})

	it("applies service, environment and attribute filters", () => {
		const q = metricsBreakdownQuery({
			metricType: "sum",
			serviceName: "api",
			environments: ["production"],
			attributeFilters: [{ key: "state", mode: "equals", value: "idle" }],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("metrics_sum.ServiceName = 'api'")
		expect(sql).toContain("'production'")
		// Every spelling of the state key: the receiver's, then current and deprecated semconv.
		expect(sql).toContain(
			"if(Attributes['state'] != '', Attributes['state'], if(Attributes['cpu.mode'] != '', Attributes['cpu.mode'], if(Attributes['system.cpu.state'] != ''",
		)
		expect(sql).toContain(") = 'idle'")
	})

	it("groups by every spelling of a host datapoint key", () => {
		const q = metricsBreakdownQuery({ metricType: "gauge", groupByAttributeKey: "state" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain(
			"if(metrics_gauge.Attributes['state'] != '', metrics_gauge.Attributes['state'], if(metrics_gauge.Attributes['cpu.mode'] != '', metrics_gauge.Attributes['cpu.mode'], if(metrics_gauge.Attributes['system.cpu.state'] != '', metrics_gauge.Attributes['system.cpu.state'], if(metrics_gauge.Attributes['system.memory.state'] != '', metrics_gauge.Attributes['system.memory.state'], metrics_gauge.Attributes['system.filesystem.state'])))) AS name",
		)
	})

	it("applies negated and IN attribute filters on the datapoint labels", () => {
		const q = metricsBreakdownQuery({
			metricType: "gauge",
			groupByResourceAttributeKey: "host.name",
			attributeFilters: [
				{ key: "state", mode: "equals", value: "idle", negated: true },
				{ key: "cpu", mode: "in", values: ["cpu0", "cpu1"] },
			],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("NOT ((if(Attributes['state'] != '', Attributes['state'],")
		expect(sql).toContain("Attributes['cpu'] IN ('cpu0', 'cpu1')")
	})

	it("excludes datapoints missing the label from numeric filters", () => {
		const q = metricsBreakdownQuery({
			metricType: "gauge",
			attributeFilters: [{ key: "cpu", mode: "lt", value: "4" }],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("Attributes['cpu'] != ''")
		expect(sql).toContain("toFloat64OrZero(Attributes['cpu']) < 4")
	})

	it("ranks groups by the requested aggregate before the limit", () => {
		const { sql } = compileUnsafe(metricsBreakdownQuery({ metricType: "sum", rankBy: "max" }), baseParams)
		expect(sql).toContain("ORDER BY maxValue DESC")
		const byCount = compileUnsafe(metricsBreakdownQuery({ metricType: "sum" }), baseParams).sql
		expect(byCount).toContain("ORDER BY count DESC")
	})

	it("applies custom limit", () => {
		const q = metricsBreakdownQuery({ metricType: "sum", limit: 25 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("LIMIT 25")
	})

	it("breaks down by resource attribute when groupByResourceAttributeKey is set", () => {
		const q = metricsBreakdownQuery({ metricType: "sum", groupByResourceAttributeKey: "host.name" })
		const { sql } = compileUnsafe(q, baseParams)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the group key reads the requested attribute
		expect(sql).toContain("ResourceAttributes['host.name'] AS name")
		// Drops datapoints missing the resource label.
		expect(sql).toContain("ResourceAttributes['host.name'] != ''")
	})

	it("applies resourceAttributeFilters", () => {
		const q = metricsBreakdownQuery({
			metricType: "sum",
			resourceAttributeFilters: [{ key: "k8s.namespace.name", mode: "equals", value: "default" }],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ResourceAttributes['k8s.namespace.name'] = 'default'")
	})

	it("breaks down by attribute label instead of service when groupByAttributeKey is set", () => {
		const q = metricsBreakdownQuery({ metricType: "sum", groupByAttributeKey: "region" })
		const { sql } = compileUnsafe(q, baseParams)
		// Groups by the label value, not ServiceName...
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the group key reads the requested attribute
		expect(sql).toContain("Attributes['region'] AS name")
		expect(sql).not.toContain("ServiceName AS name")
		// ...and drops datapoints missing the label so an empty bucket can't dominate.
		expect(sql).toContain("Attributes['region'] != ''")
		expect(sql).toContain("GROUP BY name")
	})
})

describe("a metric's temporalities", () => {
	it("leaves the plain catalog read clear of the column, so a cluster without it still lists", () => {
		expect(compileUnsafe(listMetricsQuery({}), baseParams).sql).not.toContain("Temporalities")
	})

	it("merges the catalog mask per metric, and flags rows that name none", () => {
		const { sql } = compileUnsafe(listMetricsWithTemporalityQuery({ exactName: "jobs" }), baseParams)
		expect(sql).toContain("groupBitOr(Temporalities) AS temporalities")
		expect(sql).toContain("toUInt8(countIf(Temporalities = 0) > 0) AS temporalityUnknown")
		expect(sql).toContain("toUnixTimestamp(minIf(Hour, Temporalities = 0)) AS unknownFromSec")
		expect(sql).toContain("toUnixTimestamp(maxIf(Hour, Temporalities = 0)) AS unknownToSec")
		// Otherwise the same read as listMetricsQuery.
		expect(Str.replace(/,\s+groupBitOr[\s\S]*?AS unknownToSec/, "")(sql)).toBe(
			compileUnsafe(listMetricsQuery({ exactName: "jobs" }), baseParams).sql,
		)
	})

	it("reads one metric's raw points as the same mask", () => {
		const { sql } = compileUnsafe(
			metricTemporalityRawQuery({ metricType: "histogram", serviceName: "api" }),
			baseParams,
		)
		expect(sql).toContain("FROM metrics_histogram")
		expect(sql).toContain(
			"groupBitOr(toUInt8(multiIf(AggregationTemporality = 1, 1, AggregationTemporality = 2, 2, 0)))",
		)
		expect(sql).toContain("MetricName = 'cpu.utilization'")
		expect(sql).toContain("ServiceName = 'api'")
		expect(sql).toContain("OrgId = 'org_1'")
		// No catalog answer to go by: the whole window.
		expect(sql).not.toContain("fromUnixTimestamp(")
	})

	it("reads raw points from the first unknown catalog hour through the last, inside the window", () => {
		const fromSec = 1_775_001_600
		const { sql } = compileUnsafe(
			metricTemporalityRawQuery({
				metricType: "sum",
				unknownHours: { fromSec, toSec: Num.sum(fromSec, 7200) },
			}),
			baseParams,
		)
		expect(sql).toContain(`metrics_sum.TimeUnix >= fromUnixTimestamp(${fromSec})`)
		// Through the end of the last unknown hour.
		expect(sql).toContain(`metrics_sum.TimeUnix < fromUnixTimestamp(${Num.sum(fromSec, 10_800)})`)
		// The window still bounds it: an unknown hour can start before the range does.
		expect(sql).toContain("metrics_sum.TimeUnix >= ")
		expect(sql).toContain("metrics_sum.TimeUnix <= ")
	})
})

describe("listMetricsQuery", () => {
	it("reads the metric_catalog rollup", () => {
		const q = listMetricsQuery({})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).not.toContain("UNION ALL")
		expect(sql).toContain("GROUP BY metricName, metricType, serviceName")
		expect(sql).toContain("ORDER BY lastSeen DESC, metricName ASC, metricType ASC, serviceName ASC")
		expect(sql).toContain("LIMIT 100")
		// start bound floored to the hour
		expect(sql).toContain("toStartOfInterval")
	})

	it("filters by metricType", () => {
		const q = listMetricsQuery({ metricType: "sum" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("MetricType = 'sum'")
	})

	it("applies search filter", () => {
		const q = listMetricsQuery({ search: "http" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ILIKE '%http%'")
	})

	it("applies serviceName filter", () => {
		const q = listMetricsQuery({ serviceName: "api" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName = 'api'")
	})

	it("applies custom limit and offset", () => {
		const q = listMetricsQuery({ limit: 50, offset: 10 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("LIMIT 50")
		expect(sql).toContain("OFFSET 10")
	})
})

describe("metricsSummaryQuery", () => {
	it("aggregates the metric_catalog rollup by metric type", () => {
		const q = metricsSummaryQuery()
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).not.toContain("UNION ALL")
		expect(sql).toContain("GROUP BY metricType")
		expect(sql).toContain("uniq(metric_catalog.MetricName)")
		expect(sql).toContain("sum(metric_catalog.DataPointCount)")
	})

	it("applies serviceName filter", () => {
		const q = metricsSummaryQuery({ serviceName: "api" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName = 'api'")
	})
})

// Rows reach callers through `decodeRows`; an underived row schema would leave
// `bucket` a string behind a `DateTime.Utc` type.
describe("metric rows decode buckets to DateTime.Utc", () => {
	const valueRow = {
		bucket: "2024-01-01 10:00:00.000000000",
		groupName: "api",
		value: 1,
		dataPointCount: "1",
		seriesCount: "1",
	}
	const rateRow = { ...valueRow, bucket: "2024-01-01 10:00:00" }
	const tenAm = Date.UTC(2024, 0, 1, 10)

	const bucketOf = <A extends { readonly bucket: DateTime.Utc }>(
		compiled: Effect.Effect<CompiledQuery<A>, unknown>,
		wire: Record<string, unknown>,
	) =>
		Effect.gen(function* () {
			const query = yield* compiled
			expect(query.rowSchemaSource).not.toBe("none")
			const [row] = yield* query.decodeRows([wire])
			assert.isDefined(row)
			return row.bucket
		})

	const cases = {
		"value timeseries": () =>
			bucketOf(compile(metricsTimeseriesQuery({ metricType: "gauge" }), baseParams), valueRow),
		"value timeseries, series-capped": () =>
			bucketOf(
				compile(
					metricsTimeseriesQuery({
						metricType: "gauge",
						groupByAttributeKey: "k",
						groupBy: ["attribute"],
						seriesLimit: 5,
					}),
					baseParams,
				),
				valueRow,
			),
		"rate timeseries": () =>
			bucketOf(compile(metricsTimeseriesRateQuery({ metricName: "requests" }), baseParams), rateRow),
		"rate timeseries from the span-metrics rollup": () =>
			bucketOf(
				compile(metricsTimeseriesRateQuery({ metricName: "calls", bucketSeconds: 3600 }), baseParams),
				rateRow,
			),
		sparklines: () =>
			bucketOf(compile(metricsSparklinesQuery({ metricType: "sum", metricNames: ["m"] }), baseParams), {
				bucket: "2024-01-01 10:00:00",
				metricName: "m",
				avgValue: 1,
				sumValue: 1,
				dataPointCount: "1",
			}),
	}

	for (const [name, bucket] of Rec.toEntries(cases)) {
		it.effect(name, () =>
			Effect.gen(function* () {
				expect(DateTime.toEpochMillis(yield* bucket())).toBe(tenAm)
			}),
		)
	}
})

describe("metricExemplars coarse sampling preserves requested bucket identity", () => {
	it.effect(
		"partitions exemplarRank by coarse sampleBucketSeconds while returning requested bucketSeconds",
		() =>
			Effect.gen(function* () {
				const orgId = OrgId.make("org_1")
				const capabilities = baselineWarehouseCapabilities()
				// 2 days at 60s = 2881 buckets > MAX_TIMESERIES_POINTS (1500) -> coarsens ranking up to
				// an integer multiple of 60s (120s) over `bucket`, keeping returned `bucket` on the 60s grid
				// without ever splitting a single requested bucket across two sample partitions.
				const compiled = yield* metricExemplars.compile(
					MetricExemplarsRequest.make({
						startTime: "2026-01-01 00:00:00.000",
						endTime: "2026-01-03 00:00:00.000",
						bucketSeconds: 60,
						filters: {
							metricType: "histogram",
							metricName: MetricName.make("http.server.duration"),
						},
					}),
					orgId,
					capabilities,
				)
				expect(compiled.sql).toContain(
					"toStartOfInterval(metrics_histogram.TimeUnix, INTERVAL 60 SECOND)",
				)
				expect(compiled.sql).toContain("PARTITION BY toStartOfInterval(bucket, INTERVAL 120 SECOND)")
				// Under coverBuckets, ranking by the coarse sample interval keeps <= MAX_TIMESERIES_POINTS
				// partition winners so every region of the chart stays represented inside the hard LIMIT 1500.
				expect(compiled.sql).not.toContain("bucketRank")
				expect(compiled.sql).toContain("exemplarRank <= 3")
				expect(compiled.sql).toContain(
					"row_number() OVER (ORDER BY exemplarRank ASC, value DESC) AS coverRank",
				)
				expect(compiled.sql).toContain("exemplarRank = 1 OR coverRank <= 500")
				expect(compiled.sql).toContain("LIMIT 1500")
				// Direct callers passing a huge limit are still capped at MAX_TIMESERIES_POINTS.
				const capped = compileUnsafe(
					metricExemplarsQuery({
						metricType: "histogram",
						coverBuckets: true,
						limit: 50_000,
					}),
					{
						orgId: "org_1",
						metricName: "http.server.duration",
						startTime: "2026-01-01 00:00:00.000",
						endTime: "2026-01-01 06:00:00.000",
						bucketSeconds: 60,
					},
				)
				expect(capped.sql).toContain("exemplarRank = 1 OR coverRank <= 1500")
				expect(capped.sql).toContain("LIMIT 1500")
				// When requested buckets already fit inside MAX_TIMESERIES_POINTS, no coarse partition is added.
				const fine = yield* metricExemplars.compile(
					MetricExemplarsRequest.make({
						startTime: "2026-01-01 00:00:00.000",
						endTime: "2026-01-01 06:00:00.000",
						bucketSeconds: 60,
						filters: {
							metricType: "histogram",
							metricName: MetricName.make("http.server.duration"),
						},
					}),
					orgId,
					capabilities,
				)
				expect(fine.sql).toContain("PARTITION BY bucket ORDER BY value DESC")
				expect(fine.sql).not.toContain("toStartOfInterval(bucket, INTERVAL")
			}),
	)

	it("ignores non-finite sampleBucketSeconds, perBucket, and limit values instead of emitting NaN or Infinity", () => {
		const params = {
			orgId: "org_1",
			metricName: "http.server.duration",
			startTime: "2026-01-01 00:00:00.000",
			endTime: "2026-01-01 06:00:00.000",
			bucketSeconds: 60,
		}
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			const compiled = compileUnsafe(
				metricExemplarsQuery({
					metricType: "histogram",
					coverBuckets: true,
					sampleBucketSeconds: bad,
					perBucket: bad,
					limit: bad,
				}),
				params,
			)
			expect(compiled.sql).not.toContain("NaN")
			expect(compiled.sql).not.toContain("Infinity")
			expect(compiled.sql).toContain("PARTITION BY bucket ORDER BY value DESC")
			expect(compiled.sql).toMatch(/exemplarRank <= 3\b/)
			expect(compiled.sql).toMatch(/exemplarRank = 1 OR coverRank <= 500\b/)
		}
	})
})
