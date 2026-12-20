// Anomaly detector queries
//
// The built-in anomaly detector computes seasonal-naive baselines per series
// in TypeScript from rollup rows. Every query here reads pre-aggregated
// tables only (service_operations_*, service_overview_*, logs_aggregates_hourly,
// error_events_by_time) and returns at most a few thousand rows per org —
// never a raw traces/logs scan.
//
// Baselines read the sealed hourly rows on the hours of day the detector's
// windows straddle; the current observation is a rolling 60-minute window.
//
// Golden signals count requests: operations whose spans are mostly Server or
// Consumer. Root Client spans (a browser tab, a CLI's exports, a CI job) and
// root Internal spans (background work) are not requests, and counting them let
// one idle tab set a service's traffic baseline. The `Entry` queries keep the
// older entry-point definition for clusters without the operations rollups.

import * as CH from "@maple-dev/effect-orm/expr"
import { param } from "@maple-dev/effect-orm/clickhouse"
import { from, fromQuery } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { orgIdParam, utcSecondsParam } from "../tables"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { Option } from "effect"

export interface AnomalyTraceSignalsOpts {
	/** Hour-of-day values (0–23) to include; omitted reads every hour in the time range. */
	readonly hoursOfDay?: readonly number[]
}

const SERVICE_OVERVIEW_P95_MS = CH.rawExpr(
	"arrayElement(quantilesTDigestMerge(0.5, 0.95, 0.99)(DurationQuantiles), 2) / 1000000",
	T.float64,
)

const OPERATION_DURATION_STATE = CH.rawExpr(
	"quantilesTDigestMergeState(0.5, 0.95)(DurationQuantiles)",
	T.string,
)

const REQUEST_P95_MS = CH.rawExpr(
	"arrayElement(quantilesTDigestMerge(0.5, 0.95)(durationState), 2) / 1000000",
	T.float64,
)

/**
 * Hourly request signals per series from `service_operations_hourly`, the twin
 * of the minutely table the current window comes from, so both sides share one
 * request definition and one (unweighted) latency digest.
 */
export function anomalyTraceSignalsQuery(opts: AnomalyTraceSignalsOpts) {
	const operations = from(Datasources.serviceOperationsHourly)
		.select(($) => ({
			serviceName: $.ServiceName,
			deploymentEnv: $.DeploymentEnv,
			hour: $.Hour,
			spanName: $.SpanName,
			requestCount: CH.sum($.EstimatedSpanCount),
			errorCount: CH.sum($.EstimatedErrorCount),
			durationState: OPERATION_DURATION_STATE,
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Hour.gte(utcSecondsParam("startTime")),
			$.Hour.lte(utcSecondsParam("endTime")),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(opts.hoursOfDay), (hours) =>
					CH.toHour($.Hour).in_(...hours),
				),
			),
		])
		.groupBy("serviceName", "deploymentEnv", "hour", "spanName")
		.having(($) => [isRequestOperation($)])
	return fromQuery(operations, "operations")
		.select(($) => ({
			serviceName: $.serviceName,
			deploymentEnv: $.deploymentEnv,
			hour: $.hour,
			requestCount: CH.sum($.requestCount),
			errorCount: CH.sum($.errorCount),
			p95Ms: REQUEST_P95_MS,
		}))
		.groupBy("serviceName", "deploymentEnv", "hour")
		.limit(25000)
		.format("JSON")
}

/**
 * Request traffic: most of the operation's spans are Server or Consumer. Tested on the
 * operation's sums, since unmerged parts would otherwise answer per part.
 */
const isRequestOperation = ($: {
	readonly ServerSpanCount: CH.Expr<number>
	readonly ClassifiedSpanCount: CH.Expr<number>
}) => CH.sum($.ServerSpanCount).mul(2).gt(CH.sum($.ClassifiedSpanCount))

/** Request signals per series over `[startTime, endTime)`: the detector's rolling current window. */
export function anomalyTraceSignalsWindowQuery() {
	const operations = from(Datasources.serviceOperationsMinutely)
		.select(($) => ({
			serviceName: $.ServiceName,
			deploymentEnv: $.DeploymentEnv,
			spanName: $.SpanName,
			requestCount: CH.sum($.EstimatedSpanCount),
			errorCount: CH.sum($.EstimatedErrorCount),
			durationState: OPERATION_DURATION_STATE,
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Minute.gte(utcSecondsParam("startTime")),
			$.Minute.lt(utcSecondsParam("endTime")),
		])
		.groupBy("serviceName", "deploymentEnv", "spanName")
		.having(($) => [isRequestOperation($)])
	return fromQuery(operations, "operations")
		.select(($) => ({
			serviceName: $.serviceName,
			deploymentEnv: $.deploymentEnv,
			requestCount: CH.sum($.requestCount),
			errorCount: CH.sum($.errorCount),
			p95Ms: REQUEST_P95_MS,
		}))
		.groupBy("serviceName", "deploymentEnv")
		.limit(25000)
		.format("JSON")
}

/**
 * Hourly entry-point signals per series from `service_overview_hourly` (Server,
 * Consumer and every root span), for clusters without the operations rollups.
 */
export function anomalyEntrySignalsQuery(opts: AnomalyTraceSignalsOpts) {
	return from(Datasources.serviceOverviewHourly)
		.select(($) => ({
			serviceName: $.ServiceName,
			deploymentEnv: $.DeploymentEnv,
			hour: $.Hour,
			requestCount: CH.sum($.EstimatedSpanCount),
			errorCount: CH.sum($.EstimatedErrorCount),
			p95Ms: SERVICE_OVERVIEW_P95_MS,
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Hour.gte(utcSecondsParam("startTime")),
			$.Hour.lte(utcSecondsParam("endTime")),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(opts.hoursOfDay), (hours) =>
					CH.toHour($.Hour).in_(...hours),
				),
			),
		])
		.groupBy("serviceName", "deploymentEnv", "hour")
		.limit(25000)
		.format("JSON")
}

/** Entry-point signals per series over `[startTime, endTime)`, for clusters without the operations rollups. */
export function anomalyEntrySignalsWindowQuery() {
	return from(Datasources.serviceOverviewMinutely)
		.select(($) => ({
			serviceName: $.ServiceName,
			deploymentEnv: $.DeploymentEnv,
			requestCount: CH.sum($.EstimatedSpanCount),
			errorCount: CH.sum($.EstimatedErrorCount),
			p95Ms: SERVICE_OVERVIEW_P95_MS,
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Minute.gte(utcSecondsParam("startTime")),
			$.Minute.lt(utcSecondsParam("endTime")),
		])
		.groupBy("serviceName", "deploymentEnv")
		.limit(25000)
		.format("JSON")
}

const ERROR_SEVERITIES = ["error", "fatal", "critical"] as const
const WARN_SEVERITIES = ["warn", "warning"] as const

export function anomalyLogVolumeQuery(opts: AnomalyTraceSignalsOpts) {
	return from(Datasources.logsAggregatesHourly)
		.select(($) => ({
			serviceName: $.ServiceName,
			deploymentEnv: $.DeploymentEnv,
			hour: $.Hour,
			errorLogCount: CH.sumIf($.Count, CH.lower_($.SeverityText).in_(...ERROR_SEVERITIES)),
			warnLogCount: CH.sumIf($.Count, CH.lower_($.SeverityText).in_(...WARN_SEVERITIES)),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Hour.gte(utcSecondsParam("startTime")),
			$.Hour.lte(utcSecondsParam("endTime")),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(opts.hoursOfDay), (hours) =>
					CH.toHour($.Hour).in_(...hours),
				),
			),
		])
		.groupBy("serviceName", "deploymentEnv", "hour")
		.limit(25000)
		.format("JSON")
}

export function anomalyErrorSpikeCurrentQuery(opts: { limit?: number }) {
	// Timestamp-leading sort key on error_events_by_time prunes the scan to the
	// 30-minute window (same routing rationale as errorIssuesQuery).
	return from(Datasources.errorEventsByTime)
		.select(($) => ({
			fingerprintHash: CH.toString_($.FingerprintHash),
			serviceName: CH.any_($.ServiceName),
			errorLabel: CH.any_($.ErrorLabel),
			deploymentEnv: $.DeploymentEnv,
			count: CH.count(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
		])
		.groupBy("fingerprintHash", "deploymentEnv")
		.orderBy(["count", "desc"])
		.limit(opts.limit ?? 500)
		.format("JSON")
}

export function anomalyErrorSpikeBaselineQuery(opts: { limit?: number }) {
	const hourly = from(Datasources.errorEventsByTime)
		.select(($) => ({
			fingerprintHash: CH.toString_($.FingerprintHash),
			deploymentEnv: $.DeploymentEnv,
			h: CH.toStartOfHour($.Timestamp),
			hourCount: CH.count(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lt(utcSecondsParam("endTime")),
		])
		.groupBy("fingerprintHash", "deploymentEnv", "h")

	return fromQuery(hourly, "hourly")
		.select(($) => ({
			fingerprintHash: $.fingerprintHash,
			deploymentEnv: $.deploymentEnv,
			totalCount: CH.sum($.hourCount),
			medianNonzeroHourly: CH.quantile(0.5)($.hourCount),
			maxHourly: CH.max_($.hourCount),
			firstHour: CH.min_($.h),
		}))
		.groupBy("fingerprintHash", "deploymentEnv")
		.orderBy(["totalCount", "desc"])
		.limit(opts.limit ?? 5000)
		.format("JSON")
}

/** Hourly golden-signal buckets for one (service, env) — covers error_rate, latency_p95, throughput. */
export function anomalyTraceSignalTimeseriesQuery() {
	// Must match the detector's series definition: the same request rollup.
	const operations = from(Datasources.serviceOperationsHourly)
		.select(($) => ({
			hour: $.Hour,
			spanName: $.SpanName,
			requestCount: CH.sum($.EstimatedSpanCount),
			errorCount: CH.sum($.EstimatedErrorCount),
			durationState: OPERATION_DURATION_STATE,
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.eq(param.string("serviceName")),
			$.DeploymentEnv.eq(param.string("deploymentEnv")),
			$.Hour.gte(utcSecondsParam("startTime")),
			$.Hour.lte(utcSecondsParam("endTime")),
		])
		.groupBy("hour", "spanName")
		.having(($) => [isRequestOperation($)])
	return fromQuery(operations, "operations")
		.select(($) => ({
			hour: $.hour,
			requestCount: CH.sum($.requestCount),
			errorCount: CH.sum($.errorCount),
			p95Ms: REQUEST_P95_MS,
		}))
		.groupBy("hour")
		.orderBy(["hour", "asc"])
		.limit(200)
		.format("JSON")
}

/** {@link anomalyTraceSignalTimeseriesQuery} over the entry-point rollup, for clusters without the operations rollups. */
export function anomalyEntrySignalTimeseriesQuery() {
	return from(Datasources.serviceOverviewHourly)
		.select(($) => ({
			hour: $.Hour,
			requestCount: CH.sum($.EstimatedSpanCount),
			errorCount: CH.sum($.EstimatedErrorCount),
			p95Ms: SERVICE_OVERVIEW_P95_MS,
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.eq(param.string("serviceName")),
			$.DeploymentEnv.eq(param.string("deploymentEnv")),
			$.Hour.gte(utcSecondsParam("startTime")),
			$.Hour.lte(utcSecondsParam("endTime")),
		])
		.groupBy("hour")
		.orderBy(["hour", "asc"])
		.limit(200)
		.format("JSON")
}

/** Hourly error-log volume for one (service, env). */
export function anomalyLogVolumeTimeseriesQuery() {
	return from(Datasources.logsAggregatesHourly)
		.select(($) => ({
			hour: $.Hour,
			errorLogCount: CH.sumIf($.Count, CH.lower_($.SeverityText).in_(...ERROR_SEVERITIES)),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.eq(param.string("serviceName")),
			$.DeploymentEnv.eq(param.string("deploymentEnv")),
			$.Hour.gte(utcSecondsParam("startTime")),
			$.Hour.lte(utcSecondsParam("endTime")),
		])
		.groupBy("hour")
		.orderBy(["hour", "asc"])
		.limit(200)
		.format("JSON")
}

/**
 * Fixed-width occurrence buckets for one (fingerprint, env). The anomaly API
 * requests five-minute buckets, then derives the detector's rolling 30-minute
 * window in TypeScript so the chart and five-minute detector tick agree.
 */
export function anomalyErrorSpikeTimeseriesQuery() {
	return (
		// One fingerprint over days: read the table sorted (OrgId, FingerprintHash, Timestamp).
		from(Datasources.errorEvents)
			.select(($) => ({
				bucket: CH.toStartOfInterval($.Timestamp, param.int("bucketSeconds")),
				count: CH.count(),
			}))
			.where(($) => [
				$.OrgId.eq(orgIdParam),
				$.FingerprintHash.eq(CH.toUInt64(param.string("fingerprintHash"))),
				$.DeploymentEnv.eq(param.string("deploymentEnv")),
				$.Timestamp.gte(utcSecondsParam("startTime")),
				$.Timestamp.lte(utcSecondsParam("endTime")),
			])
			.groupBy("bucket")
			.orderBy(["bucket", "asc"])
			// Seven days at five-minute grain is 2,016 buckets.
			.limit(2500)
			.format("JSON")
	)
}
