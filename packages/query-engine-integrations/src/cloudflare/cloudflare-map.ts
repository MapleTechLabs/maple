// Cloudflare service-map stats
//
// Per-Worker rollups (one row per script) that let the service map overlay
// Cloudflare edge analytics onto instrumented Worker nodes. The direct
// integration (`CloudflareAnalyticsService` poller) writes its Workers
// analytics into the normal OTel metrics pipeline under the synthetic service
// name `cloudflare-worker/{scriptName}`; the map matches that script to a real
// trace-emitting service (by service name or `faas.name`) and attaches these
// numbers to its node. Scripts without a matching instrumented service — and
// zone analytics entirely — are intentionally NOT surfaced: Cloudflare data
// never creates nodes of its own.
//
// Split by table because the counters live in `metrics_sum` (delta sums) and
// the pre-computed percentiles live in `metrics_gauge` (one row per quantile).
// The caller (the `serviceCloudflareStats` handler) merges both by ServiceName.

import * as CH from "@maple-dev/effect-orm/expr"
import { from, param } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { orgIdParam } from "@maple/query-engine/ch/tables"
import { avgWhere } from "@maple/query-engine/ch/format"

/** Counter metrics the poller emits for Workers (all in `metrics_sum`). */
const COUNTER_METRIC_NAMES = ["cloudflare.worker.requests", "cloudflare.worker.errors"] as const

/** Percentile metrics the poller emits for Workers (all in `metrics_gauge`, keyed by `quantile`). */
const GAUGE_METRIC_NAMES = ["cloudflare.worker.duration", "cloudflare.worker.cpu_time"] as const

/**
 * The poller's synthetic service for Worker metrics. ServiceName is the second sort key column
 * of both tables, so the prefix narrows the read to a key range instead of the org's every metric.
 */
const WORKER_SERVICE_PREFIX = "cloudflare-worker/"

export interface CloudflareServiceCountersOutput {
	readonly serviceName: string
	/** Worker invocations. */
	readonly requests: number
	/** Worker invocation errors. */
	readonly errorCount: number
}

export interface CloudflareServiceLatencyOutput {
	readonly serviceName: string
	/** Wall-time duration p99. */
	readonly latencyP99Ms: number
	readonly cpuP99Ms: number
}

/** Counter rollup over `metrics_sum`, one row per Worker pseudo-service. */
export function cloudflareServiceCountersSQL() {
	return from(Datasources.metricsSum)
		.select(($) => ({
			serviceName: $.ServiceName,
			requests: CH.sumIf($.Value, $.MetricName.eq("cloudflare.worker.requests")),
			errorCount: CH.sumIf($.Value, $.MetricName.eq("cloudflare.worker.errors")),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.startsWith(WORKER_SERVICE_PREFIX),
			$.MetricName.in_(...COUNTER_METRIC_NAMES),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
		])
		.groupBy("serviceName")
		.orderBy(["requests", "desc"])
		.limit(500)
		.format("JSON")
}

/**
 * Percentile rollup over `metrics_gauge`, one row per Worker pseudo-service.
 * Percentiles are pre-computed gauges (one row per `quantile`); averaging them
 * across 5-min buckets is approximate but matches the Cloudflare dashboard
 * template's own treatment and is fine for a node-level KPI.
 */
export function cloudflareServiceLatencySQL() {
	return from(Datasources.metricsGauge)
		.select(($) => ({
			serviceName: $.ServiceName,
			latencyP99Ms: avgWhere(
				$.Value,
				$.MetricName.eq("cloudflare.worker.duration").and($.Attributes.get("quantile").eq("0.99")),
			),
			cpuP99Ms: avgWhere(
				$.Value,
				$.MetricName.eq("cloudflare.worker.cpu_time").and($.Attributes.get("quantile").eq("0.99")),
			),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.startsWith(WORKER_SERVICE_PREFIX),
			$.MetricName.in_(...GAUGE_METRIC_NAMES),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
		])
		.groupBy("serviceName")
		.limit(500)
		.format("JSON")
}
