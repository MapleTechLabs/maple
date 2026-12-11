// PlanetScale infrastructure page (/infra/planetscale)
//
// Bucketed timeseries over the scraped PlanetScale metrics for the database
// detail charts. The fleet table reuses the service-map rollups
// (`planetscaleGaugesSQL` / `planetscaleConnectionsSQL` / `planetscaleStorageSQL`)
// plus the polled inventory — no separate fleet query needed.
//
// Three levels, because branches do not sample at the same instants:
// 1. per (branch, timestamp): collapse the metric series that share an instant;
// 2. per (branch, bucket): average each metric over the timestamps where that
//    metric was actually reported (its own sample count gates it, so a missing
//    sibling metric can never read as a measured zero);
// 3. per bucket: additive metrics (rates, bytes, connections) SUM the branches'
//    bucket averages; extremes (utilization, latency, replica lag) take the
//    worst branch. A database-wide `max()` would be dominated by ephemeral
//    `pr-*` branches, which is why branch scoping exists, and why additive
//    metrics must sum per-branch averages instead of collapsing raw timestamps
//    across branches that were sampled milliseconds apart.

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

type Inner = ReturnType<typeof timeseriesInner>

const WORKLOAD_METRIC_NAMES = Rec.values(API_WORKLOAD_METRIC)
const POD_METRIC_NAMES = Rec.values(API_POD_METRIC)
/** The branch's cluster capacity, emitted by the poller from PlanetScale's SKU table. */
const CLUSTER_METRIC_NAMES = ["planetscale_cluster_cpu_cores", "planetscale_cluster_ram_bytes"] as const

const ALL_METRIC_NAMES = [
	...CONNECTION_METRIC_NAMES,
	...CPU_METRIC_NAMES,
	...MEMORY_METRIC_NAMES,
	...REPLICA_LAG_METRIC_NAMES,
	...STORAGE_METRIC_NAMES,
	...WAL_METRIC_NAMES,
	...WORKLOAD_METRIC_NAMES,
	...POD_METRIC_NAMES,
	...CLUSTER_METRIC_NAMES,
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
	/** Volume size and used bytes, summed over the branches' bucket averages. */
	readonly storageCapacityBytes: number
	readonly storageUsedBytes: number
	readonly walBytes: number
	readonly walSamples: number
	/** Per second, summed over the branches' bucket averages. */
	readonly queries: number
	readonly queryErrors: number
	readonly rowsRead: number
	readonly rowsWritten: number
	/** Timestamps that reported the metric, summed over the branches; 0 = not reported. */
	readonly queriesSamples: number
	readonly queryErrorsSamples: number
	readonly rowsReadSamples: number
	readonly rowsWrittenSamples: number
	readonly latencyP50Samples: number
	readonly latencyP95Samples: number
	readonly latencyP99Samples: number
	/** Milliseconds: the worst branch at the bucket's worst moment. */
	readonly latencyP50Ms: number
	readonly latencyP95Ms: number
	readonly latencyP99Ms: number
	readonly iopsSamples: number
	readonly rssSamples: number
	readonly cacheSamples: number
	readonly iops: number
	readonly memRssBytes: number
	readonly memCacheBytes: number
	/**
	 * The cluster capacity from PlanetScale's SKU table; 0 samples = unknown. Database-wide,
	 * all three describe the largest sized branch, so name and capacity never mix branches.
	 */
	readonly clusterSamples: number
	readonly clusterCpuSamples: number
	readonly clusterRamSamples: number
	readonly clusterCpuCores: number
	readonly clusterRamBytes: number
	readonly clusterName: string | null
}

/**
 * Level 1: per (branch, timestamp): connections are summed across series (one
 * per edge region), while utilization, lag, and the volume gauges take their
 * extreme. Each family's sample count rides along so level 2 can average a
 * metric only over the timestamps that actually reported it: a timestamp with
 * queries but no latency must contribute zero latency samples, not zero
 * milliseconds. Inner names end in `At`/`N` so no outer alias shadows the
 * column it aggregates (ClickHouse resolves aliases first).
 */
const timeseriesInner = () =>
	from(Datasources.metricsGauge)
		.select(($) => ({
			branch: CH.coalesce(
				CH.nullIf($.Attributes.get("planetscale_branch_name"), ""),
				$.Attributes.get("planetscale_branch"),
			),
			t: $.TimeUnix,
			totalConnections: CH.sumIf($.Value, $.MetricName.in_(...CONNECTION_METRIC_NAMES)),
			connectionsN: CH.countIf($.MetricName.in_(...CONNECTION_METRIC_NAMES)),
			cpuMax: CH.maxIf($.Value, $.MetricName.in_(...CPU_METRIC_NAMES)),
			memMax: CH.maxIf($.Value, $.MetricName.in_(...MEMORY_METRIC_NAMES)),
			lagMax: CH.maxIf($.Value, $.MetricName.in_(...REPLICA_LAG_METRIC_NAMES)),
			capacityBytes: CH.maxIf($.Value, $.MetricName.in_(...STORAGE_CAPACITY_METRIC_NAMES)),
			availableBytes: CH.minIf($.Value, $.MetricName.in_(...STORAGE_AVAILABLE_METRIC_NAMES)),
			availableN: CH.countIf($.MetricName.in_(...STORAGE_AVAILABLE_METRIC_NAMES)),
			// Sums, not max/min: each branch is its own volume, so the totals stay one coherent pair.
			capacityTotal: CH.sumIf($.Value, $.MetricName.in_(...STORAGE_CAPACITY_METRIC_NAMES)),
			availableTotal: CH.sumIf($.Value, $.MetricName.in_(...STORAGE_AVAILABLE_METRIC_NAMES)),
			walAt: CH.sumIf($.Value, $.MetricName.in_(...WAL_METRIC_NAMES)),
			walN: CH.countIf($.MetricName.in_(...WAL_METRIC_NAMES)),
			queriesAt: CH.sumIf($.Value, $.MetricName.eq(API_WORKLOAD_METRIC.queries)),
			queryErrorsAt: CH.sumIf($.Value, $.MetricName.eq(API_WORKLOAD_METRIC.queryErrors)),
			rowsReadAt: CH.sumIf($.Value, $.MetricName.eq(API_WORKLOAD_METRIC.rowsRead)),
			rowsWrittenAt: CH.sumIf($.Value, $.MetricName.eq(API_WORKLOAD_METRIC.rowsWritten)),
			queriesN: CH.countIf($.MetricName.eq(API_WORKLOAD_METRIC.queries)),
			queryErrorsN: CH.countIf($.MetricName.eq(API_WORKLOAD_METRIC.queryErrors)),
			rowsReadN: CH.countIf($.MetricName.eq(API_WORKLOAD_METRIC.rowsRead)),
			rowsWrittenN: CH.countIf($.MetricName.eq(API_WORKLOAD_METRIC.rowsWritten)),
			latencyP50: CH.maxIf($.Value, $.MetricName.eq(API_WORKLOAD_METRIC.latencyP50)),
			latencyP95: CH.maxIf($.Value, $.MetricName.eq(API_WORKLOAD_METRIC.latencyP95)),
			latencyP99: CH.maxIf($.Value, $.MetricName.eq(API_WORKLOAD_METRIC.latencyP99)),
			latencyP50N: CH.countIf($.MetricName.eq(API_WORKLOAD_METRIC.latencyP50)),
			latencyP95N: CH.countIf($.MetricName.eq(API_WORKLOAD_METRIC.latencyP95)),
			latencyP99N: CH.countIf($.MetricName.eq(API_WORKLOAD_METRIC.latencyP99)),
			iopsAt: CH.sumIf($.Value, $.MetricName.eq(API_POD_METRIC.iops)),
			iopsN: CH.countIf($.MetricName.eq(API_POD_METRIC.iops)),
			memRss: CH.sumIf($.Value, $.MetricName.eq(API_POD_METRIC.memRss)),
			memCache: CH.sumIf($.Value, $.MetricName.eq(API_POD_METRIC.memCache)),
			rssN: CH.countIf($.MetricName.eq(API_POD_METRIC.memRss)),
			cacheN: CH.countIf($.MetricName.eq(API_POD_METRIC.memCache)),
			clusterCpuAt: CH.maxIf($.Value, $.MetricName.eq("planetscale_cluster_cpu_cores")),
			clusterCpuN: CH.countIf($.MetricName.eq("planetscale_cluster_cpu_cores")),
			clusterRamAt: CH.maxIf($.Value, $.MetricName.eq("planetscale_cluster_ram_bytes")),
			clusterRamN: CH.countIf($.MetricName.eq("planetscale_cluster_ram_bytes")),
			clusterSkuAt: CH.anyIf(
				$.Attributes.get("planetscale_cluster_name"),
				$.MetricName.in_(...CLUSTER_METRIC_NAMES),
			),
		}))
		// One row per (branch, instant): the series of one instant collapse here, and
		// level 2 buckets per branch so branches sampled apart are never summed raw.
		.groupBy("t", "branch")

/**
 * Level 2: per (branch, bucket): each metric averages over the branch's own
 * timestamps that reported it. This is the alignment step: branches sampled
 * milliseconds apart land in the same bucket here, so level 3's cross-branch
 * sum compares like with like.
 */
const branchBucketOuter = (inner: Inner) =>
	fromQuery(inner, "points")
		.select(($) => {
			const hasVolume = $.availableN.gt(0).and($.capacityTotal.gt(0))
			const hasCluster = $.clusterCpuN.gt(0).or($.clusterRamN.gt(0))
			return {
				branch: $.branch,
				bucket: CH.toStartOfInterval($.t, param.int("bucketSeconds")),
				connectionsAvg: finiteOrZero(CH.avgIf($.totalConnections, $.connectionsN.gt(0))),
				cpuMax: CH.max_($.cpuMax),
				memMax: CH.max_($.memMax),
				lagMax: CH.max_($.lagMax),
				storageUsedPercent: CH.maxIf(
					CH.lit(100).sub($.availableBytes.div($.capacityBytes).mul(100)),
					$.availableN.gt(0).and($.capacityBytes.gt(0)),
				),
				storagePts: CH.countIf($.availableN.gt(0)),
				// Same phrasing as planetscaleStorageSQL: `100 - free/capacity*100`,
				// which is correct under plain SQL precedence where the intuitive
				// `(capacity - free) / capacity * 100` would not be (the builder's
				// arithmetic helpers don't parenthesize).
				capacityAvg: finiteOrZero(CH.avgIf($.capacityTotal, hasVolume)),
				// A single `capacity - available` term, so the missing parentheses can't bite.
				usedAvg: finiteOrZero(CH.avgIf($.capacityTotal.sub($.availableTotal), hasVolume)),
				walAvg: finiteOrZero(CH.avgIf($.walAt, $.walN.gt(0))),
				walPts: CH.countIf($.walN.gt(0)),
				queriesAvg: finiteOrZero(CH.avgIf($.queriesAt, $.queriesN.gt(0))),
				queryErrorsAvg: finiteOrZero(CH.avgIf($.queryErrorsAt, $.queryErrorsN.gt(0))),
				rowsReadAvg: finiteOrZero(CH.avgIf($.rowsReadAt, $.rowsReadN.gt(0))),
				rowsWrittenAvg: finiteOrZero(CH.avgIf($.rowsWrittenAt, $.rowsWrittenN.gt(0))),
				queriesPts: CH.countIf($.queriesN.gt(0)),
				queryErrorsPts: CH.countIf($.queryErrorsN.gt(0)),
				rowsReadPts: CH.countIf($.rowsReadN.gt(0)),
				rowsWrittenPts: CH.countIf($.rowsWrittenN.gt(0)),
				latencyP50: CH.maxIf($.latencyP50, $.latencyP50N.gt(0)),
				latencyP95: CH.maxIf($.latencyP95, $.latencyP95N.gt(0)),
				latencyP99: CH.maxIf($.latencyP99, $.latencyP99N.gt(0)),
				latencyP50Pts: CH.countIf($.latencyP50N.gt(0)),
				latencyP95Pts: CH.countIf($.latencyP95N.gt(0)),
				latencyP99Pts: CH.countIf($.latencyP99N.gt(0)),
				iopsAvg: finiteOrZero(CH.avgIf($.iopsAt, $.iopsN.gt(0))),
				iopsPts: CH.countIf($.iopsN.gt(0)),
				memRssAvg: finiteOrZero(CH.avgIf($.memRss, $.rssN.gt(0))),
				memCacheAvg: finiteOrZero(CH.avgIf($.memCache, $.cacheN.gt(0))),
				rssPts: CH.countIf($.rssN.gt(0)),
				cachePts: CH.countIf($.cacheN.gt(0)),
				// The cluster size is constant per branch: its reported values ride along.
				clusterCpu: CH.maxIf($.clusterCpuAt, $.clusterCpuN.gt(0)),
				clusterRam: CH.maxIf($.clusterRamAt, $.clusterRamN.gt(0)),
				clusterSku: CH.anyIf($.clusterSkuAt, hasCluster),
				clusterPts: CH.countIf(hasCluster),
				clusterCpuPts: CH.countIf($.clusterCpuN.gt(0)),
				clusterRamPts: CH.countIf($.clusterRamN.gt(0)),
			}
		})
		.groupBy("branch", "bucket")

/**
 * Level 3: per bucket: additive metrics sum the branches' bucket averages;
 * extremes take the worst branch. Per-metric point counts ride along so a
 * metric no branch reported stays a gap (`0` samples) instead of a zero.
 */
const bucketOuter = (branchBuckets: ReturnType<typeof branchBucketOuter>) =>
	fromQuery(branchBuckets, "branchBuckets")
		.select(($) => {
			// One branch supplies every cluster field: the largest sized one (cores, then RAM;
			// RAM stays below 2^40 bytes), so a name never pairs with another branch's capacity.
			const largest = CH.if_(
				$.clusterPts.gt(0),
				$.clusterCpu.mul(2 ** 40).add($.clusterRam),
				CH.lit(-1),
			)
			return {
				bucket: $.bucket,
				connectionsAvg: finiteOrZero(CH.sum($.connectionsAvg)),
				cpuMaxPercent: CH.max_($.cpuMax),
				memMaxPercent: CH.max_($.memMax),
				replicaLagMaxSeconds: CH.max_($.lagMax),
				storageUsedPercent: CH.max_($.storageUsedPercent),
				storageSamples: CH.sum($.storagePts),
				storageCapacityBytes: finiteOrZero(CH.sum($.capacityAvg)),
				storageUsedBytes: finiteOrZero(CH.sum($.usedAvg)),
				walBytes: finiteOrZero(CH.sum($.walAvg)),
				walSamples: CH.sum($.walPts),
				queries: finiteOrZero(CH.sum($.queriesAvg)),
				queryErrors: finiteOrZero(CH.sum($.queryErrorsAvg)),
				rowsRead: finiteOrZero(CH.sum($.rowsReadAvg)),
				rowsWritten: finiteOrZero(CH.sum($.rowsWrittenAvg)),
				queriesSamples: CH.sum($.queriesPts),
				queryErrorsSamples: CH.sum($.queryErrorsPts),
				rowsReadSamples: CH.sum($.rowsReadPts),
				rowsWrittenSamples: CH.sum($.rowsWrittenPts),
				latencyP50Samples: CH.sum($.latencyP50Pts),
				latencyP95Samples: CH.sum($.latencyP95Pts),
				latencyP99Samples: CH.sum($.latencyP99Pts),
				latencyP50Ms: finiteOrZero(CH.max_($.latencyP50)),
				latencyP95Ms: finiteOrZero(CH.max_($.latencyP95)),
				latencyP99Ms: finiteOrZero(CH.max_($.latencyP99)),
				iopsSamples: CH.sum($.iopsPts),
				rssSamples: CH.sum($.rssPts),
				cacheSamples: CH.sum($.cachePts),
				iops: finiteOrZero(CH.sum($.iopsAvg)),
				memRssBytes: finiteOrZero(CH.sum($.memRssAvg)),
				memCacheBytes: finiteOrZero(CH.sum($.memCacheAvg)),
				clusterSamples: CH.sum($.clusterPts),
				clusterCpuSamples: CH.argMax($.clusterCpuPts, largest),
				clusterRamSamples: CH.argMax($.clusterRamPts, largest),
				clusterCpuCores: CH.argMax($.clusterCpu, largest),
				clusterRamBytes: CH.argMax($.clusterRam, largest),
				clusterName: CH.argMax($.clusterSku, largest),
			}
		})
		.groupBy("bucket")
		.orderBy(["bucket", "asc"])
		.limit(2000)
		.format("JSON")

/** Bucketed health timeseries across every branch of ONE database. */
export function planetscaleInfraTimeseriesSQL() {
	return bucketOuter(
		branchBucketOuter(
			timeseriesInner().where(($) => [
				$.OrgId.eq(orgIdParam),
				$.MetricName.in_(...ALL_METRIC_NAMES),
				CH.coalesce(
					CH.nullIf($.Attributes.get("planetscale_database_name"), ""),
					$.Attributes.get("planetscale_database"),
				).eq(param.string("database")),
				$.TimeUnix.gte(param.dateTime("startTime")),
				$.TimeUnix.lte(param.dateTime("endTime")),
			]),
		),
	)
}

/** Bucketed health timeseries for ONE branch of one database. */
export function planetscaleBranchInfraTimeseriesSQL() {
	return bucketOuter(
		branchBucketOuter(
			timeseriesInner().where(($) => [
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
			]),
		),
	)
}
