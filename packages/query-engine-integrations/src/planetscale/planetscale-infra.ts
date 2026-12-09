// PlanetScale infrastructure page (/infra/planetscale)
//
// Bucketed timeseries over the scraped PlanetScale metrics for the database
// detail charts. The fleet table reuses the service-map rollups
// (`planetscaleGaugesSQL` / `planetscaleConnectionsSQL` / `planetscaleStorageSQL`)
// plus the polled inventory — no separate fleet query needed.
//
// Two variants: database-wide, and scoped to one branch. They exist as separate
// functions (like the `*Branch*` pairs in planetscale-map.ts) because a database
// on PlanetScale is routinely ~30 branches — mostly short-lived `pr-*` ones — so
// the database-wide `max()` is dominated by whichever ephemeral branch spiked.
// Scoping to a branch is what makes the chart mean anything.

import { type DateTime, Record as Rec } from "effect"
import { finiteOrZero } from "@maple/query-engine/ch/format"
import * as CH from "@maple-dev/effect-orm/expr"
import { from, fromQuery, param } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { orgIdParam } from "@maple/query-engine/ch/tables"
import {
	API_POD_METRIC,
	API_WORKLOAD_METRIC,
	CONNECTION_METRIC_NAMES,
	CPU_METRIC_NAMES,
	MEMORY_METRIC_NAMES,
	REPLICA_LAG_METRIC_NAMES,
	STORAGE_AVAILABLE_METRIC_NAMES,
	STORAGE_CAPACITY_METRIC_NAMES,
	STORAGE_METRIC_NAMES,
	WAL_METRIC_NAMES,
} from "./planetscale-map"

const WORKLOAD_METRIC_NAMES = Rec.values(API_WORKLOAD_METRIC)
const POD_METRIC_NAMES = Rec.values(API_POD_METRIC)

const ALL_METRIC_NAMES = [
	...CONNECTION_METRIC_NAMES,
	...CPU_METRIC_NAMES,
	...MEMORY_METRIC_NAMES,
	...REPLICA_LAG_METRIC_NAMES,
	...STORAGE_METRIC_NAMES,
	...WAL_METRIC_NAMES,
	...WORKLOAD_METRIC_NAMES,
	...POD_METRIC_NAMES,
]

export interface PlanetScaleInfraTimeseriesOutput {
	readonly bucket: DateTime.Utc
	readonly connectionsAvg: number
	readonly cpuMaxPercent: number
	readonly memMaxPercent: number
	readonly replicaLagMaxSeconds: number
	/** Disk used (0–100) at this bucket's worst moment. Read with `storageSamples`. */
	readonly storageUsedPercent: number
	/** Free-space samples behind this bucket; 0 means the series was absent, not full. */
	readonly storageSamples: number
	/** Volume size and used bytes, summed over the branches, at the bucket's fullest moment. */
	readonly storageCapacityBytes: number
	readonly storageUsedBytes: number
	readonly walBytes: number
	readonly walSamples: number
	/** Per second, summed over the branches, averaged over the bucket. */
	readonly queries: number
	readonly queryErrors: number
	readonly rowsRead: number
	readonly rowsWritten: number
	/** Milliseconds: the worst branch at the bucket's worst moment. */
	readonly latencyP50Ms: number
	readonly latencyP95Ms: number
	readonly latencyP99Ms: number
	/** 0 means the metrics API served no workload series here, not an idle database. */
	readonly workloadSamples: number
	readonly iops: number
	readonly memRssBytes: number
	readonly memCacheBytes: number
	readonly podSamples: number
}

/**
 * Per-raw-timestamp collapse shared by both variants: connections are summed
 * across series (one per edge region/branch), while utilization, lag, and the
 * volume gauges take their extreme. `availableSamples` rides along so the bucket
 * grouping can ignore timestamps where free space wasn't scraped — capacity is
 * sampled slightly more often, and treating a missing sample as zero free space
 * would paint every such bucket as a full disk. The other `*Samples` counts do the
 * same for the series that arrive on their own timestamps. Inner names end in `At` so no
 * outer alias shadows the column it aggregates (ClickHouse resolves aliases first).
 */
const timeseriesInner = () =>
	from(Datasources.metricsGauge).select(($) => ({
		t: $.TimeUnix,
		totalConnections: CH.sumIf($.Value, $.MetricName.in_(...CONNECTION_METRIC_NAMES)),
		cpuMax: CH.maxIf($.Value, $.MetricName.in_(...CPU_METRIC_NAMES)),
		memMax: CH.maxIf($.Value, $.MetricName.in_(...MEMORY_METRIC_NAMES)),
		lagMax: CH.maxIf($.Value, $.MetricName.in_(...REPLICA_LAG_METRIC_NAMES)),
		capacityBytes: CH.maxIf($.Value, $.MetricName.in_(...STORAGE_CAPACITY_METRIC_NAMES)),
		availableBytes: CH.minIf($.Value, $.MetricName.in_(...STORAGE_AVAILABLE_METRIC_NAMES)),
		availableSamples: CH.countIf($.MetricName.in_(...STORAGE_AVAILABLE_METRIC_NAMES)),
		// Sums, not max/min: each branch is its own volume, so the totals stay one coherent pair.
		capacityTotal: CH.sumIf($.Value, $.MetricName.in_(...STORAGE_CAPACITY_METRIC_NAMES)),
		availableTotal: CH.sumIf($.Value, $.MetricName.in_(...STORAGE_AVAILABLE_METRIC_NAMES)),
		walAt: CH.sumIf($.Value, $.MetricName.in_(...WAL_METRIC_NAMES)),
		walSamplesAt: CH.countIf($.MetricName.in_(...WAL_METRIC_NAMES)),
		queriesAt: CH.sumIf($.Value, $.MetricName.eq(API_WORKLOAD_METRIC.queries)),
		queryErrorsAt: CH.sumIf($.Value, $.MetricName.eq(API_WORKLOAD_METRIC.queryErrors)),
		rowsReadAt: CH.sumIf($.Value, $.MetricName.eq(API_WORKLOAD_METRIC.rowsRead)),
		rowsWrittenAt: CH.sumIf($.Value, $.MetricName.eq(API_WORKLOAD_METRIC.rowsWritten)),
		latencyP50: CH.maxIf($.Value, $.MetricName.eq(API_WORKLOAD_METRIC.latencyP50)),
		latencyP95: CH.maxIf($.Value, $.MetricName.eq(API_WORKLOAD_METRIC.latencyP95)),
		latencyP99: CH.maxIf($.Value, $.MetricName.eq(API_WORKLOAD_METRIC.latencyP99)),
		workloadSamplesAt: CH.countIf($.MetricName.in_(...WORKLOAD_METRIC_NAMES)),
		iopsAt: CH.sumIf($.Value, $.MetricName.eq(API_POD_METRIC.iops)),
		memRss: CH.sumIf($.Value, $.MetricName.eq(API_POD_METRIC.memRss)),
		memCache: CH.sumIf($.Value, $.MetricName.eq(API_POD_METRIC.memCache)),
		podSamplesAt: CH.countIf($.MetricName.in_(...POD_METRIC_NAMES)),
	}))

const bucketOuter = (inner: ReturnType<typeof timeseriesInner>) =>
	fromQuery(inner, "points")
		.select(($) => {
			const hasWorkload = $.workloadSamplesAt.gt(0)
			const hasPods = $.podSamplesAt.gt(0)
			const hasVolume = $.availableSamples.gt(0).and($.capacityTotal.gt(0))
			return {
				bucket: CH.toStartOfInterval($.t, param.int("bucketSeconds")),
				connectionsAvg: finiteOrZero(CH.avg($.totalConnections)),
				cpuMaxPercent: CH.max_($.cpuMax),
				memMaxPercent: CH.max_($.memMax),
				replicaLagMaxSeconds: CH.max_($.lagMax),
				// Same phrasing as planetscaleStorageSQL — `100 - free/capacity*100`,
				// which is correct under plain SQL precedence where the intuitive
				// `(capacity - free) / capacity * 100` would not be (the builder's
				// arithmetic helpers don't parenthesize). The `availableSamples` guard
				// keeps buckets that never sampled free space out of the minimum, so a
				// gap in the series can't read as a full disk.
				storageUsedPercent: CH.maxIf(
					CH.lit(100).sub($.availableBytes.div($.capacityBytes).mul(100)),
					$.availableSamples.gt(0).and($.capacityBytes.gt(0)),
				),
				storageSamples: CH.sum($.availableSamples),
				storageCapacityBytes: finiteOrZero(CH.maxIf($.capacityTotal, hasVolume)),
				// A single `capacity - available` term, so the missing parentheses can't bite.
				storageUsedBytes: finiteOrZero(CH.maxIf($.capacityTotal.sub($.availableTotal), hasVolume)),
				walBytes: finiteOrZero(CH.maxIf($.walAt, $.walSamplesAt.gt(0))),
				walSamples: CH.sum($.walSamplesAt),
				queries: finiteOrZero(CH.avgIf($.queriesAt, hasWorkload)),
				queryErrors: finiteOrZero(CH.avgIf($.queryErrorsAt, hasWorkload)),
				rowsRead: finiteOrZero(CH.avgIf($.rowsReadAt, hasWorkload)),
				rowsWritten: finiteOrZero(CH.avgIf($.rowsWrittenAt, hasWorkload)),
				latencyP50Ms: finiteOrZero(CH.maxIf($.latencyP50, hasWorkload)),
				latencyP95Ms: finiteOrZero(CH.maxIf($.latencyP95, hasWorkload)),
				latencyP99Ms: finiteOrZero(CH.maxIf($.latencyP99, hasWorkload)),
				workloadSamples: CH.sum($.workloadSamplesAt),
				iops: finiteOrZero(CH.avgIf($.iopsAt, hasPods)),
				memRssBytes: finiteOrZero(CH.maxIf($.memRss, hasPods)),
				memCacheBytes: finiteOrZero(CH.maxIf($.memCache, hasPods)),
				podSamples: CH.sum($.podSamplesAt),
			}
		})
		.groupBy("bucket")
		.orderBy(["bucket", "asc"])
		.limit(2000)
		.format("JSON")

/** Bucketed health timeseries across every branch of ONE database. */
export function planetscaleInfraTimeseriesSQL() {
	const inner = timeseriesInner()
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.MetricName.in_(...ALL_METRIC_NAMES),
			CH.coalesce(
				CH.nullIf($.Attributes.get("planetscale_database_name"), ""),
				$.Attributes.get("planetscale_database"),
			).eq(param.string("database")),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
		])
		.groupBy("t")

	return bucketOuter(inner)
}

/** Bucketed health timeseries for ONE branch of one database. */
export function planetscaleBranchInfraTimeseriesSQL() {
	const inner = timeseriesInner()
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.MetricName.in_(...ALL_METRIC_NAMES),
			CH.coalesce(
				CH.nullIf($.Attributes.get("planetscale_database_name"), ""),
				$.Attributes.get("planetscale_database"),
			).eq(param.string("database")),
			CH.coalesce(
				CH.nullIf($.Attributes.get("planetscale_branch_name"), ""),
				$.Attributes.get("planetscale_branch"),
			).eq(param.string("branch")),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
		])
		.groupBy("t")

	return bucketOuter(inner)
}
