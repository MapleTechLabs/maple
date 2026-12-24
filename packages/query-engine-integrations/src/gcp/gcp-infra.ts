// Infrastructure -> Google Cloud pages (/infra/gcp)
//
// Reads the `gcp.*` metrics the Google Cloud poller stores, one point per minute and series.
// Counters are delta sums in `metrics_sum`; gauges and percentiles (one row per `quantile`) are in
// `metrics_gauge`; `gcp_metrics_hourly` holds both per hour. Nothing else writes these metric names, so they scope a query on their own.

import * as CH from "@maple-dev/effect-orm/expr"
import {
	from,
	fromQuery,
	fromUnion,
	param,
	unionAll,
	type ColumnAccessor,
} from "@maple-dev/effect-orm/clickhouse"
import {
	GCP_DATABASE_ATTRIBUTE,
	GCP_INFRA_ROW_LIMIT,
	GCP_INFRA_SERVICE_IDS,
	GCP_INFRA_SOURCES,
	gcpInfraMetrics,
	gcpInfraServiceName,
	type GcpInfraServiceId,
	type GcpInfraSourceId,
} from "@maple/domain/gcp-infra"
import { gcpMetricLabelAttribute, gcpMetricPointAttributes, type GcpMetric } from "@maple/domain/gcp-metrics"
import { finiteOrZero } from "@maple/query-engine/ch/format"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { orgIdParam, utcSecondsParam } from "@maple/query-engine/ch/tables"
import { edgeCondition, hourGrain, utcInteriorConditions } from "@maple/query-engine/ch/rollup-splice"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { Array as Arr, type DateTime, Number as Num } from "effect"

/** Both metrics tables declare the columns read here alike. */
type MetricsAccessor =
	| ColumnAccessor<typeof Datasources.metricsSum.columns>
	| ColumnAccessor<typeof Datasources.metricsGauge.columns>

/** One workload's points: `keys` are its identity values, a missing one matching an empty attribute. */
const workloadIs = ($: MetricsAccessor, source: GcpInfraSourceId, keys: ReadonlyArray<string>) =>
	[
		// The table's second sort key column: narrows the read to the workload's service.
		$.ServiceName.eq(gcpInfraServiceName(source, keys)),
		...Arr.map(GCP_INFRA_SOURCES[source].identity, ([, attribute], index) =>
			$.ResourceAttributes.get(attribute).eq(keys[index] ?? ""),
		),
	] as const

/**
 * Where the workload reads take their points: whole hours from `gcp_metrics_hourly` and the partial
 * hours at either end from raw points, or raw points only, for a cluster without migration 0090.
 */
export type GcpMetricsTier = "hourly" | "raw"

/** The tier a bucketed read can take: an hourly row cannot be split into narrower buckets. */
export const gcpMetricsTierFor = (bucketSeconds: number): GcpMetricsTier =>
	Num.remainder(bucketSeconds, 3600) === 0 ? "hourly" : "raw"

/** What one read of a source selects. A dimension left out is constant, so every read has one shape. */
interface GcpRead {
	readonly source: GcpInfraSourceId
	readonly metrics: ReadonlyArray<GcpMetric>
	readonly tier: GcpMetricsTier
	readonly by: { readonly keys?: true; readonly bucket?: true; readonly label?: true }
	/** Only this workload's points: its identity values. */
	readonly workload?: ReadonlyArray<string>
}

interface MapLike {
	readonly get: (key: string) => CH.Expr<string>
}

const identityOf = (resource: MapLike, source: GcpInfraSourceId) =>
	Arr.map(GCP_INFRA_SOURCES[source].identity, ([, attribute]) => resource.get(attribute))

/** A point's quantile, metric label value or direction: it carries at most one, so joining yields it. */
const labelOf = (attributes: MapLike, metrics: ReadonlyArray<GcpMetric>) =>
	CH.arrayStringConcat(
		Arr.map(
			Arr.dedupe([
				"quantile",
				...Arr.filter(
					Arr.flatMap(metrics, gcpMetricPointAttributes),
					(label) => label !== GCP_DATABASE_ATTRIBUTE,
				),
			]),
			(label) => attributes.get(label),
		),
		"",
	)

const dimensions = (
	read: GcpRead,
	point: { readonly resource: MapLike; readonly attributes: MapLike; readonly t: CH.Expr<DateTime.Utc> },
) => ({
	keys: CH.arrayOf(...(read.by.keys ? identityOf(point.resource, read.source) : [CH.lit("")])),
	bucket: read.by.bucket
		? CH.toStartOfInterval(point.t, param.int("bucketSeconds"))
		: CH.rawExpr("toDateTime(0)", T.dateTime),
	label: read.by.label ? labelOf(point.attributes, read.metrics) : CH.lit(""),
})

/** The metric names of a read stored in one table. */
const namesIn = (read: GcpRead, table: "sum" | "gauge") =>
	Arr.dedupe(
		Arr.map(
			Arr.filter(read.metrics, (metric) => (metric.kind === "sum") === (table === "sum")),
			(metric) => metric.name,
		),
	)

const workloadConditions = (read: GcpRead, $: { readonly ServiceName: CH.Expr<string> }, resource: MapLike) =>
	read.workload === undefined
		? []
		: [
				$.ServiceName.eq(gcpInfraServiceName(read.source, read.workload)),
				...Arr.map(identityOf(resource, read.source), (value, index) =>
					value.eq(read.workload?.[index] ?? ""),
				),
			]

// A gauge kept per database is one reading per minute over all of them, so its points count once
// per minute: as minutes here, everything else as points.
const DATABASE_MINUTES = T.aggregateState("uniqIf", "DateTime", "UInt8")

/** One table's raw points; on the hourly tier only the hours the rollup leaves out. */
const rawTotals = (read: GcpRead, table: "sum" | "gauge") =>
	from(table === "sum" ? Datasources.metricsSum : Datasources.metricsGauge)
		.select(($) => ({
			...dimensions(read, { resource: $.ResourceAttributes, attributes: $.Attributes, t: $.TimeUnix }),
			metric: $.MetricName,
			total: CH.sum($.Value),
			samples: CH.countIf($.Attributes.get(GCP_DATABASE_ATTRIBUTE).eq("")),
			databaseMinutes: CH.rawExpr(
				`uniqIfState(toDateTime(TimeUnix), Attributes['${GCP_DATABASE_ATTRIBUTE}'] != '')`,
				DATABASE_MINUTES,
			),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			CH.inList($.MetricName, namesIn(read, table)),
			// The start floored to the second, as the splice floors it: with the exact bound, a start
			// just past an hour would drop that hour's first points from raw but keep them in the rollup.
			CH.rawCond(`TimeUnix >= ${hourGrain.startDt}`),
			$.TimeUnix.lte(param.dateTime("endTime")),
			CH.whenTrue(read.tier === "hourly", () => edgeCondition("TimeUnix")),
			...workloadConditions(read, $, $.ResourceAttributes),
		])
		.groupBy("keys", "bucket", "label", "metric")

/** The same from the rollup's whole hours. */
const hourlyTotals = (read: GcpRead) =>
	from(Datasources.gcpMetricsHourly)
		.select(($) => ({
			...dimensions(read, { resource: $.Resource, attributes: $.Attributes, t: $.Hour }),
			metric: $.MetricName,
			total: CH.sum($.Total),
			samples: CH.sumIf($.Samples, $.Attributes.get(GCP_DATABASE_ATTRIBUTE).eq("")),
			databaseMinutes: CH.rawExpr("uniqIfMergeState(DatabaseMinutes)", DATABASE_MINUTES),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			CH.inList($.MetricType, ["sum", "gauge"]),
			CH.inList($.MetricName, Arr.appendAll(namesIn(read, "sum"), namesIn(read, "gauge"))),
			...utcInteriorConditions($.Hour),
			...workloadConditions(read, $, $.Resource),
		])
		.groupBy("keys", "bucket", "label", "metric")

/**
 * A read's points: `total` adds them up, `samples` counts them. A counter reads as `total`, a gauge or
 * percentile as the mean `total / samples`. PostgreSQL's connections are added up over the
 * instance's databases.
 */
const gcpTotals = (read: GcpRead) =>
	fromUnion(
		read.tier === "hourly"
			? unionAll(rawTotals(read, "sum"), rawTotals(read, "gauge"), hourlyTotals(read))
			: unionAll(rawTotals(read, "sum"), rawTotals(read, "gauge")),
		"points",
	)

const TOTAL_SAMPLES = CH.rawExpr("sum(samples) + uniqIfMerge(databaseMinutes)", T.uint64)

/**
 * Every curated metric of one service: one row per workload (`keys`, the values of the service's
 * `identity`), metric and `label` (the quantile, metric label value or direction, empty without
 * one), with the window's `total` and `samples` (`gcpTotals`).
 *
 * Connections with overlapping scopes store a series once each, which multiplies its counters.
 */
export function gcpInfraMetricsSQL(service: GcpInfraServiceId, tier: GcpMetricsTier) {
	return gcpTotals({
		source: service,
		metrics: gcpInfraMetrics(service),
		tier,
		by: { keys: true, label: true },
	})
		.select(($) => ({
			keys: $.keys,
			metric: $.metric,
			label: $.label,
			total: CH.sum($.total),
			samples: TOTAL_SAMPLES,
		}))
		.groupBy("keys", "metric", "label")
		.orderBy(["keys", "asc"], ["metric", "asc"], ["label", "asc"])
		.limit(GCP_INFRA_ROW_LIMIT)
		.format("JSON")
}

/**
 * The same metrics for one workload over time: one row per bucket, metric and `label`, read like
 * a row of `gcpInfraMetricsSQL`. `keys` are the workload's identity values, in the order of the
 * source's `identity`; a missing one matches the workloads that leave that attribute empty.
 * `tier` is `gcpMetricsTierFor` the bucket.
 */
export function gcpInfraTimeseriesSQL(
	source: GcpInfraSourceId,
	keys: ReadonlyArray<string>,
	tier: GcpMetricsTier,
) {
	return gcpTotals({
		source,
		metrics: gcpInfraMetrics(source),
		tier,
		by: { bucket: true, label: true },
		workload: keys,
	})
		.select(($) => ({
			bucket: $.bucket,
			metric: $.metric,
			label: $.label,
			total: CH.sum($.total),
			samples: TOTAL_SAMPLES,
		}))
		.groupBy("bucket", "metric", "label")
		.orderBy(["bucket", "asc"], ["metric", "asc"], ["label", "asc"])
		.limit(GCP_INFRA_ROW_LIMIT)
		.format("JSON")
}

/** The metrics a list row of a service draws as sparklines; a service without any draws none. */
export type GcpInfraSparklineMetrics = { readonly [S in GcpInfraServiceId]?: ReadonlyArray<string> }

/** Its volume, and a Pub/Sub subscription's backlog. A Cloud SQL instance's volume is Query Insights'. */
export const GCP_INFRA_SPARKLINE_METRICS: GcpInfraSparklineMetrics = {
	cloudRun: ["gcp.cloud_run.requests"],
	cloudFunctions: ["gcp.cloud_functions.executions"],
	cloudSql: ["gcp.cloud_sql.queries"],
	pubsub: ["gcp.pubsub.subscription.sent_messages", "gcp.pubsub.subscription.undelivered_messages"],
}

/**
 * The sparkline metrics of every workload of one service over time: one row per workload
 * (`keys`, as in `gcpInfraMetricsSQL`), bucket and metric, every label value added up. A counter
 * reads as `total`, a gauge as the mean `total / samples`. A service without sparklines reads
 * nothing. `tier` is `gcpMetricsTierFor` the bucket.
 */
export function gcpInfraSparklinesSQL(service: GcpInfraServiceId, tier: GcpMetricsTier) {
	const names = GCP_INFRA_SPARKLINE_METRICS[service] ?? []
	return gcpTotals({
		source: service,
		metrics: Arr.filter(gcpInfraMetrics(service), (metric) => names.includes(metric.name)),
		tier,
		by: { keys: true, bucket: true },
	})
		.select(($) => ({
			keys: $.keys,
			bucket: $.bucket,
			metric: $.metric,
			total: CH.sum($.total),
			samples: TOTAL_SAMPLES,
		}))
		.groupBy("keys", "bucket", "metric")
		.orderBy(["keys", "asc"], ["bucket", "asc"], ["metric", "asc"])
		.limit(GCP_INFRA_ROW_LIMIT)
		.format("JSON")
}

/** Which of the page's metrics reported in the window, from the hourly `metric_catalog` rollup. */
export function gcpInfraPresenceSQL() {
	return from(Datasources.metricCatalog)
		.select(($) => ({ metric: $.MetricName }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			CH.inList($.MetricName, [
				...new Set(
					Arr.flatMap(GCP_INFRA_SERVICE_IDS, (service) =>
						Arr.map(gcpInfraMetrics(service), (metric) => metric.name),
					),
				),
			]),
			// `Hour` is hour-truncated: floor the start so a mid-hour range keeps its first bucket.
			$.Hour.gte(CH.toStartOfInterval(CH.toDateTime(utcSecondsParam("startTime")), 3600)),
			$.Hour.lte(utcSecondsParam("endTime")),
		])
		.groupBy("metric")
		.format("JSON")
}

// Query Insights per statement: the top group of `GCP_METRIC_GROUPS`.
const STATEMENT = "gcp.cloud_sql.query.statement"
const CALLS = `${STATEMENT}.calls`
const EXECUTION = `${STATEMENT}.execution.time`
const LOCK = `${STATEMENT}.lock.time`
const IO = `${STATEMENT}.io.time`
const ROWS = `${STATEMENT}.rows`
const DURATION = `${STATEMENT}.duration`

const TOP_QUERIES_LIMIT = 25

/**
 * A Cloud SQL instance's statements over the window by total execution time, from Query Insights:
 * one row per query hash with its text, calls, seconds of execution, lock wait and I/O wait, and
 * rows read or changed. `keys` are the instance's identity values, as in `gcpInfraTimeseriesSQL`.
 *
 * The poller keeps each poll's 25 statements that ran longest, so a statement counts only in the
 * polls it ranked in. Its p50 and p95 are each poll's, averaged weighted by the poll's calls: an
 * approximation, since quantiles do not add up. Zero without calls.
 */
export function gcpCloudSqlTopQueriesSQL(keys: ReadonlyArray<string>) {
	const point = ($: MetricsAccessor) => ({
		hash: $.Attributes.get(gcpMetricLabelAttribute("query_hash")),
		t: $.TimeUnix,
		metric: $.MetricName,
		quantile: $.Attributes.get("quantile"),
		statement: $.Attributes.get(gcpMetricLabelAttribute("querystring")),
		value: $.Value,
	})
	const ofInstance = ($: MetricsAccessor, metrics: ReadonlyArray<string>) =>
		[
			$.OrgId.eq(orgIdParam),
			CH.inList($.MetricName, metrics),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
			...workloadIs($, "cloudSql", keys),
		] as const
	// One row per statement and poll.
	const polls = fromUnion(
		unionAll(
			from(Datasources.metricsSum)
				.select(point)
				.where(($) => ofInstance($, [CALLS, EXECUTION, LOCK, IO, ROWS])),
			from(Datasources.metricsGauge)
				.select(point)
				.where(($) => ofInstance($, [DURATION])),
		),
		"points",
	)
		.select(($) => ({
			hash: $.hash,
			t: $.t,
			statement: CH.anyIf($.statement, $.statement.neq("")),
			callCount: CH.sumIf($.value, $.metric.eq(CALLS)),
			executionTime: CH.sumIf($.value, $.metric.eq(EXECUTION)),
			lockTime: CH.sumIf($.value, $.metric.eq(LOCK)),
			ioTime: CH.sumIf($.value, $.metric.eq(IO)),
			rowCount: CH.sumIf($.value, $.metric.eq(ROWS)),
			p50: CH.maxIf($.value, $.metric.eq(DURATION).and($.quantile.eq("0.5"))),
			p95: CH.maxIf($.value, $.metric.eq(DURATION).and($.quantile.eq("0.95"))),
		}))
		.groupBy("hash", "t")
	return fromQuery(polls, "polls")
		.select(($) => ({
			queryHash: $.hash,
			statement: CH.anyIf($.statement, $.statement.neq("")),
			calls: CH.sum($.callCount),
			executionSeconds: CH.sum($.executionTime),
			lockSeconds: CH.sum($.lockTime),
			ioSeconds: CH.sum($.ioTime),
			rowCount: CH.sum($.rowCount),
			p50Seconds: finiteOrZero(CH.sum($.p50.mul($.callCount)).div(CH.sum($.callCount))),
			p95Seconds: finiteOrZero(CH.sum($.p95.mul($.callCount)).div(CH.sum($.callCount))),
		}))
		.groupBy("queryHash")
		.orderBy(["executionSeconds", "desc"], ["queryHash", "asc"])
		.limit(TOP_QUERIES_LIMIT)
		.format("JSON")
}

const CONNECTIONS = "gcp.cloud_sql.postgresql.connection.count"

/** An instance's databases by raw points; on the hourly tier only the hours the rollup leaves out. */
const rawDatabases = (keys: ReadonlyArray<string>, tier: GcpMetricsTier) =>
	from(Datasources.metricsGauge)
		.select(($) => ({ database: $.Attributes.get(GCP_DATABASE_ATTRIBUTE) }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.MetricName.eq(CONNECTIONS),
			// Floored to the second, as in `rawTotals`.
			CH.rawCond(`TimeUnix >= ${hourGrain.startDt}`),
			$.TimeUnix.lte(param.dateTime("endTime")),
			CH.whenTrue(tier === "hourly", () => edgeCondition("TimeUnix")),
			...workloadIs($, "cloudSql", keys),
			$.Attributes.get(GCP_DATABASE_ATTRIBUTE).neq(""),
		])
		.groupBy("database")

const hourlyDatabases = (keys: ReadonlyArray<string>) =>
	from(Datasources.gcpMetricsHourly)
		.select(($) => ({ database: $.Attributes.get(GCP_DATABASE_ATTRIBUTE) }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.MetricType.eq("gauge"),
			$.MetricName.eq(CONNECTIONS),
			...utcInteriorConditions($.Hour),
			$.ServiceName.eq(gcpInfraServiceName("cloudSql", keys)),
			...Arr.map(identityOf($.Resource, "cloudSql"), (value, index) => value.eq(keys[index] ?? "")),
			$.Attributes.get(GCP_DATABASE_ATTRIBUTE).neq(""),
		])
		.groupBy("database")

/**
 * The databases of a Cloud SQL instance with connections in the window, from PostgreSQL's
 * connections per database. `keys` as in `gcpCloudSqlTopQueriesSQL`.
 */
export const gcpCloudSqlDatabasesSQL = (keys: ReadonlyArray<string>) =>
	fromUnion(unionAll(rawDatabases(keys, "hourly"), hourlyDatabases(keys)), "points")
		.select(($) => ({ database: $.database }))
		.groupBy("database")
		.orderBy(["database", "asc"])
		.limit(GCP_INFRA_ROW_LIMIT)
		.format("JSON")

/** `gcpCloudSqlDatabasesSQL` from raw points, on a cluster without `gcp_metrics_hourly`. */
export const gcpCloudSqlDatabasesRawSQL = (keys: ReadonlyArray<string>) =>
	rawDatabases(keys, "raw").orderBy(["database", "asc"]).limit(GCP_INFRA_ROW_LIMIT).format("JSON")
