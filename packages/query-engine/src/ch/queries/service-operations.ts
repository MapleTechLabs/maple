// Service Operations
//
// Per-operation (SpanName) breakdown for one service: throughput, error rate,
// and latency quantiles, plus a companion timeseries for per-operation
// sparklines. Backs the "Operations" tab on the service detail page.
//
// Operations are keyed by the *display* span name ("GET /api/users" instead of
// "http.server GET") via `httpDisplaySpanName` — the same rewrite the trace
// list and span-name facets use, so a row click can drill into /traces with a
// `spanNames` filter and `tracesBaseWhereConditions` matches either spelling.
//
// Reads raw `traces` (the service_overview_spans MV has no SpanName column).
// Counts are sampling-weighted via `sum(SampleRate)`; quantiles stay
// unweighted, matching every other raw-Traces query.

import { type DateTime, Schema } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import { param } from "@maple-dev/effect-orm/clickhouse"
import {
	defineCondFn,
	from,
	fromUnion,
	unionAll,
	type ColumnAccessor,
} from "@maple-dev/effect-orm/clickhouse"
import { httpDisplaySpanName } from "../../traces-shared"
import { CHNumber, CHNumberOrZero } from "../schema"
import { DateTimeUtcFromWarehouse } from "../../datetime"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { orgIdParam } from "../tables"
import { isWholeHours, tracesBaseWhereConditions } from "./query-helpers"
import { edgeCondition, hourGrain, utcInteriorConditions, minuteGrain } from "./rollup-splice"
import * as T from "@maple-dev/effect-orm/clickhouse"

export interface ServiceOperationsSummaryOpts {
	serviceName: string
	environments?: readonly string[] | undefined
	limit?: number | undefined
	/**
	 * Restrict to HTTP server endpoints — rows whose normalized name is
	 * `METHOD /route`. Backs the service detail page's API tab; the Operations
	 * tab leaves it unset and keeps internal spans in the ranking.
	 */
	httpOnly?: boolean
}

export interface ServiceOperationsSummaryOutput {
	readonly spanName: string
	readonly spanCount: number
	readonly estimatedSpanCount: number
	readonly errorCount: number
	readonly estimatedErrorCount: number
	readonly errorRate: number
	readonly avgDurationMs: number
	readonly p50DurationMs: number
	readonly p95DurationMs: number
	readonly p99DurationMs: number
}

/**
 * UInt64 columns (`count`, `countIf`) arrive as JSON strings from BYO
 * ClickHouse; {@link CHNumber} coerces them centrally via `decodeRows`.
 * `avg` and `quantile` are nullable columns, read as 0 like the rollup query's.
 */
export const serviceOperationsSummaryRowSchema = Schema.Struct({
	spanName: Schema.String,
	spanCount: CHNumber,
	estimatedSpanCount: CHNumber,
	errorCount: CHNumber,
	estimatedErrorCount: CHNumber,
	errorRate: CHNumber,
	avgDurationMs: CHNumberOrZero,
	p50DurationMs: CHNumberOrZero,
	p95DurationMs: CHNumberOrZero,
	p99DurationMs: CHNumberOrZero,
})

export const displaySpanName = ($: ColumnAccessor<typeof Datasources.traces.columns>) =>
	httpDisplaySpanName($.SpanName, $.SpanAttributes.get("http.route"), $.SpanAttributes.get("url.path"))

// p50/p95/p99 off states that `service_operations_minutely/_hourly` wrote with
// only `quantilesTDigest(0.5, 0.95)` (migration 0008). ClickHouse takes a WIDER
// parameter list on the merge combinator than the stored state declares — the
// t-digest centroids are the state, the quantile levels are a finalize-time
// parameter — so p99 needed no migration and covers the full 90d/365d history,
// not just buckets sealed after a schema change. Verified on CH 26.2 against a
// real `AggregateFunction(quantilesTDigest(0.5, 0.95), UInt64)` column and
// through the cascading `MergeState`, which re-types to the wider signature and
// so unions cleanly with the raw branch's three-level state.
/**
 * The method set is deliberately identical to the one `normalizedSpanNameExpr`
 * rewrites on. Widening it here (TRACE, CONNECT) would match spans the
 * normalizer never produced — a span literally named `TRACE foo` is not an
 * HTTP endpoint — so the read filter and the write-side rewrite move together.
 */
const HTTP_ENDPOINT_NAME_RE = "^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) "

const matchRegex = defineCondFn<[CH.Expr<string>, string]>("match")

/**
 * KNOWN GAP — this matches the NAME, not the span kind, so an outbound HTTP call
 * named `GET` with a `url.path` attribute normalizes to `GET /path` and is
 * listed as an endpoint this service serves. Measured on Maple's own org over
 * 24h: 406 such Client spans against 114,335 Server spans, one of them an
 * outbound Slack call.
 *
 * It is not fixable on the read side. `service_operations_minutely/_hourly` do
 * not retain SpanKind, and adding the predicate to the raw branch alone would
 * give the two tiers different semantics — the splice would count a span in the
 * boundary minutes and not in the interior, which inflates or deflates totals
 * depending only on where the window edge falls. That failure is silent and the
 * SQL looks reasonable while it happens.
 *
 * The fix is a SpanKind (or endpoint-discriminator) column in the rollup's
 * GROUP BY, applied to both tiers at once. Same shape as the `http.route`
 * discriminator the web layer's `unrouted` bucket is guessing at, and worth
 * doing as one migration rather than two.
 */

/** Undefined when `httpOnly` is unset, so the Operations tab's SQL is unchanged. */
export const httpEndpointCondition = (name: CH.Expr<string>, httpOnly: boolean | undefined) =>
	httpOnly ? matchRegex(name, HTTP_ENDPOINT_NAME_RE) : undefined

export const RAW_DURATION_STATE = "quantilesTDigestState(0.5, 0.95, 0.99)(Duration)"
export const ROLLUP_DURATION_STATE = "quantilesTDigestMergeState(0.5, 0.95, 0.99)(DurationQuantiles)"

/** The t-digest type both branches above produce — opaque, merged by the outer
 *  level, never decoded as a row. */
export const DURATION_STATE = T.aggregateState("quantilesTDigest(0.5, 0.95, 0.99)", "UInt64")

function rollupEnvironmentCondition(
	$: ColumnAccessor<typeof Datasources.serviceOperationsMinutely.columns>,
	environments: readonly string[] | undefined,
) {
	return environments !== undefined && environments.length > 0
		? CH.inList($.DeploymentEnv, environments)
		: undefined
}

function hourlyEnvironmentCondition(
	$: ColumnAccessor<typeof Datasources.serviceOperationsHourly.columns>,
	environments: readonly string[] | undefined,
) {
	return environments !== undefined && environments.length > 0
		? CH.inList($.DeploymentEnv, environments)
		: undefined
}

export const mergedDurationQuantile = (index: 1 | 2 | 3) =>
	CH.rawExpr(
		`if(sum(bSpanCount) > 0, arrayElement(quantilesTDigestMerge(0.5, 0.95, 0.99)(bDurationQuantiles), ${index}) / 1000000, 0)`,
		T.float64,
	)

/**
 * Previous all-raw implementation retained as an explicit rollout rollback
 * path until managed and BYO rollup parity/latency have been observed.
 */
export function serviceOperationsSummaryRawQuery(opts: ServiceOperationsSummaryOpts) {
	return from(Datasources.traces)
		.select(($) => {
			const weight = CH.sum($.SampleRate)
			const errorWeight = CH.sumIf($.SampleRate, $.StatusCode.eq("Error"))
			return {
				spanName: displaySpanName($),
				spanCount: CH.count(),
				estimatedSpanCount: weight,
				errorCount: CH.countIf($.StatusCode.eq("Error")),
				estimatedErrorCount: errorWeight,
				errorRate: CH.if_(weight.gt(0), errorWeight.div(weight), CH.lit(0)),
				avgDurationMs: CH.avg($.Duration).div(1_000_000),
				p50DurationMs: CH.quantile(0.5)($.Duration).div(1_000_000),
				p95DurationMs: CH.quantile(0.95)($.Duration).div(1_000_000),
				p99DurationMs: CH.quantile(0.99)($.Duration).div(1_000_000),
			}
		})
		.where(($) => [
			...tracesBaseWhereConditions($, {
				serviceName: opts.serviceName,
				environments: opts.environments,
			}),
			httpEndpointCondition(displaySpanName($), opts.httpOnly),
		])
		.groupBy("spanName")
		.orderBy(["estimatedSpanCount", "desc"])
		.limit(opts.limit ?? 25)
		.format("JSON")
}

/**
 * One service's operations over the window as per-tier partial aggregates
 * (`bSpanName`, `bSpanCount`, `bDurationQuantiles`, ...): raw spans for the partial
 * minutes at each end, the minute rollup for the partial hours, the hour rollup
 * for the interior. Callers aggregate across the union.
 */
export function serviceOperationWindows(opts: Omit<ServiceOperationsSummaryOpts, "limit">) {
	const rawEdges = from(Datasources.traces)
		.select(($) => ({
			bSpanName: displaySpanName($),
			bSpanCount: CH.count(),
			bEstimatedSpanCount: CH.sum($.SampleRate),
			bErrorCount: CH.countIf($.StatusCode.eq("Error")),
			bEstimatedErrorCount: CH.sumIf($.SampleRate, $.StatusCode.eq("Error")),
			bDurationSum: CH.sum(CH.rawExpr("toFloat64(Duration)", T.float64)),
			bDurationQuantiles: CH.rawExpr(RAW_DURATION_STATE, DURATION_STATE),
		}))
		.where(($) => [
			...tracesBaseWhereConditions($, {
				serviceName: opts.serviceName,
				environments: opts.environments,
			}),
			edgeCondition("Timestamp", minuteGrain),
			httpEndpointCondition(displaySpanName($), opts.httpOnly),
		])
		.groupBy("bSpanName")

	const minutelyEdges = from(Datasources.serviceOperationsMinutely)
		.select(($) => ({
			bSpanName: $.SpanName,
			bSpanCount: CH.sum($.SpanCount),
			bEstimatedSpanCount: CH.sum($.EstimatedSpanCount),
			bErrorCount: CH.sum($.ErrorCount),
			bEstimatedErrorCount: CH.sum($.EstimatedErrorCount),
			bDurationSum: CH.sum($.DurationSum),
			bDurationQuantiles: CH.rawExpr(ROLLUP_DURATION_STATE, DURATION_STATE),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.eq(opts.serviceName),
			rollupEnvironmentCondition($, opts.environments),
			...utcInteriorConditions($.Minute, minuteGrain),
			edgeCondition("Minute", hourGrain),
			httpEndpointCondition($.SpanName, opts.httpOnly),
		])
		.groupBy("bSpanName")

	const hourlyInterior = from(Datasources.serviceOperationsHourly)
		.select(($) => ({
			bSpanName: $.SpanName,
			bSpanCount: CH.sum($.SpanCount),
			bEstimatedSpanCount: CH.sum($.EstimatedSpanCount),
			bErrorCount: CH.sum($.ErrorCount),
			bEstimatedErrorCount: CH.sum($.EstimatedErrorCount),
			bDurationSum: CH.sum($.DurationSum),
			bDurationQuantiles: CH.rawExpr(ROLLUP_DURATION_STATE, DURATION_STATE),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.eq(opts.serviceName),
			hourlyEnvironmentCondition($, opts.environments),
			...utcInteriorConditions($.Hour, hourGrain),
			httpEndpointCondition($.SpanName, opts.httpOnly),
		])
		.groupBy("bSpanName")

	return fromUnion(unionAll(rawEdges, minutelyEdges, hourlyInterior), "operation_windows")
}

export function serviceOperationsSummaryQuery(opts: ServiceOperationsSummaryOpts) {
	return serviceOperationWindows(opts)
		.select(($) => {
			const spanCount = CH.sum($.bSpanCount)
			const estimatedSpanCount = CH.sum($.bEstimatedSpanCount)
			const estimatedErrorCount = CH.sum($.bEstimatedErrorCount)
			return {
				spanName: $.bSpanName,
				spanCount,
				estimatedSpanCount,
				errorCount: CH.sum($.bErrorCount),
				estimatedErrorCount,
				errorRate: CH.if_(
					estimatedSpanCount.gt(0),
					estimatedErrorCount.div(estimatedSpanCount),
					CH.lit(0),
				),
				avgDurationMs: CH.if_(
					spanCount.gt(0),
					CH.sum($.bDurationSum).div(spanCount).div(1_000_000),
					CH.lit(0),
				),
				p50DurationMs: mergedDurationQuantile(1),
				p95DurationMs: mergedDurationQuantile(2),
				p99DurationMs: mergedDurationQuantile(3),
			}
		})
		.groupBy("spanName")
		.orderBy(["estimatedSpanCount", "desc"])
		.limit(opts.limit ?? 25)
		.format("JSON")
}

export interface ServiceOperationsTimeseriesOpts {
	serviceName: string
	spanNames: readonly string[]
	environments?: readonly string[] | undefined
	bucketSeconds?: number
}

export const serviceOperationsTimeseriesRowSchema = Schema.Struct({
	bucket: DateTimeUtcFromWarehouse,
	spanName: Schema.String,
	count: CHNumber,
})

/** All-raw sparkline rollback companion to {@link serviceOperationsSummaryRawQuery}. */
export function serviceOperationsTimeseriesRawQuery(opts: ServiceOperationsTimeseriesOpts) {
	return from(Datasources.traces)
		.select(($) => ({
			bucket: CH.toStartOfInterval($.Timestamp, param.int("bucketSeconds")),
			spanName: displaySpanName($),
			count: CH.sum($.SampleRate),
		}))
		.where(($) => [
			...tracesBaseWhereConditions($, {
				serviceName: opts.serviceName,
				environments: opts.environments,
			}),
			CH.inList(displaySpanName($), opts.spanNames),
		])
		.groupBy("bucket", "spanName")
		.orderBy(["bucket", "asc"])
		.limit(10_000)
		.format("JSON")
}

/**
 * Sampling-weighted per-bucket counts for the operations returned by
 * {@link serviceOperationsSummaryQuery}. `spanNames` carries display names, so
 * complete minutes match directly on the stored normalized name. Only the two
 * raw edge fragments compute the display name at read time.
 */
export function serviceOperationsTimeseriesQuery(opts: ServiceOperationsTimeseriesOpts) {
	const rawEdges = from(Datasources.traces)
		.select(($) => ({
			bucket: CH.toStartOfInterval($.Timestamp, param.int("bucketSeconds")),
			spanName: displaySpanName($),
			count: CH.sum($.SampleRate),
		}))
		.where(($) => [
			...tracesBaseWhereConditions($, {
				serviceName: opts.serviceName,
				environments: opts.environments,
			}),
			edgeCondition("Timestamp", minuteGrain),
			CH.inList(displaySpanName($), opts.spanNames),
		])
		.groupBy("bucket", "spanName")

	const minutelyInterior = from(Datasources.serviceOperationsMinutely)
		.select(($) => ({
			bucket: CH.toStartOfInterval($.Minute, param.int("bucketSeconds")),
			spanName: $.SpanName,
			count: CH.sum($.EstimatedSpanCount),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.eq(opts.serviceName),
			rollupEnvironmentCondition($, opts.environments),
			...utcInteriorConditions($.Minute, minuteGrain),
			opts.bucketSeconds != null && isWholeHours(opts.bucketSeconds)
				? edgeCondition("Minute", hourGrain)
				: undefined,
			CH.inList($.SpanName, opts.spanNames),
		])
		.groupBy("bucket", "spanName")

	const hourlyInterior = from(Datasources.serviceOperationsHourly)
		.select(($) => ({
			bucket: CH.toStartOfInterval($.Hour, param.int("bucketSeconds")),
			spanName: $.SpanName,
			count: CH.sum($.EstimatedSpanCount),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.eq(opts.serviceName),
			hourlyEnvironmentCondition($, opts.environments),
			...utcInteriorConditions($.Hour, hourGrain),
			CH.inList($.SpanName, opts.spanNames),
		])
		.groupBy("bucket", "spanName")

	const combined =
		opts.bucketSeconds != null && isWholeHours(opts.bucketSeconds)
			? unionAll(rawEdges, minutelyInterior, hourlyInterior)
			: unionAll(rawEdges, minutelyInterior)

	return fromUnion(combined, "operation_buckets")
		.select(($) => ({
			bucket: $.bucket,
			spanName: $.spanName,
			count: CH.sum($.count),
		}))
		.groupBy("bucket", "spanName")
		.orderBy(["bucket", "asc"])
		.limit(10_000)
		.format("JSON")
}

// HTTP endpoints across one or every service with first/last seen, off the same
// three-tier splice as the summary. `firstSeen`/`lastSeen` are bucket starts:
// minute-exact at the window ends, hour-grained for hours inside the window.

export type RouteUsageOrder = "count" | "lastSeenAsc" | "lastSeenDesc"

export interface RouteUsageOpts {
	readonly serviceName?: string
	readonly environments?: readonly string[]
	/** Case-insensitive substring of the normalized `METHOD /route` name. */
	readonly search?: string
	readonly orderBy?: RouteUsageOrder
	readonly limit?: number
	readonly offset?: number
}

export interface RouteUsageOutput {
	readonly serviceName: string
	readonly spanName: string
	readonly spanCount: number
	readonly errorCount: number
	readonly p95DurationMs: number
	readonly firstSeen: DateTime.Utc
	readonly lastSeen: DateTime.Utc
}

export const routeUsageRowSchema = Schema.Struct({
	serviceName: Schema.String,
	spanName: Schema.String,
	spanCount: CHNumber,
	errorCount: CHNumber,
	p95DurationMs: CHNumber,
	firstSeen: DateTimeUtcFromWarehouse,
	lastSeen: DateTimeUtcFromWarehouse,
})

const searchCondition = (name: CH.Expr<string>, search: string | undefined) =>
	search ? CH.positionCaseInsensitive(name, CH.lit(search)).gt(0) : undefined

export function routeUsageQuery(opts: RouteUsageOpts) {
	const rawEdges = from(Datasources.traces)
		.select(($) => ({
			bServiceName: $.ServiceName,
			bSpanName: displaySpanName($),
			bSpanCount: CH.count(),
			bEstimatedSpanCount: CH.sum($.SampleRate),
			bEstimatedErrorCount: CH.sumIf($.SampleRate, $.StatusCode.eq("Error")),
			bDurationQuantiles: CH.rawExpr(RAW_DURATION_STATE, DURATION_STATE),
			bFirst: CH.min_(CH.toStartOfMinute(CH.toDateTime($.Timestamp))),
			bLast: CH.max_(CH.toStartOfMinute(CH.toDateTime($.Timestamp))),
		}))
		.where(($) => [
			...tracesBaseWhereConditions($, {
				serviceName: opts.serviceName,
				environments: opts.environments,
			}),
			edgeCondition("Timestamp", minuteGrain),
			httpEndpointCondition(displaySpanName($), true),
			searchCondition(displaySpanName($), opts.search),
		])
		.groupBy("bServiceName", "bSpanName")

	const minutelyEdges = from(Datasources.serviceOperationsMinutely)
		.select(($) => ({
			bServiceName: $.ServiceName,
			bSpanName: $.SpanName,
			bSpanCount: CH.sum($.SpanCount),
			bEstimatedSpanCount: CH.sum($.EstimatedSpanCount),
			bEstimatedErrorCount: CH.sum($.EstimatedErrorCount),
			bDurationQuantiles: CH.rawExpr(ROLLUP_DURATION_STATE, DURATION_STATE),
			bFirst: CH.min_($.Minute),
			bLast: CH.max_($.Minute),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			CH.when(opts.serviceName, (value: string) => $.ServiceName.eq(value)),
			rollupEnvironmentCondition($, opts.environments),
			...utcInteriorConditions($.Minute, minuteGrain),
			edgeCondition("Minute", hourGrain),
			httpEndpointCondition($.SpanName, true),
			searchCondition($.SpanName, opts.search),
		])
		.groupBy("bServiceName", "bSpanName")

	const hourlyInterior = from(Datasources.serviceOperationsHourly)
		.select(($) => ({
			bServiceName: $.ServiceName,
			bSpanName: $.SpanName,
			bSpanCount: CH.sum($.SpanCount),
			bEstimatedSpanCount: CH.sum($.EstimatedSpanCount),
			bEstimatedErrorCount: CH.sum($.EstimatedErrorCount),
			bDurationQuantiles: CH.rawExpr(ROLLUP_DURATION_STATE, DURATION_STATE),
			bFirst: CH.min_($.Hour),
			bLast: CH.max_($.Hour),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			CH.when(opts.serviceName, (value: string) => $.ServiceName.eq(value)),
			hourlyEnvironmentCondition($, opts.environments),
			...utcInteriorConditions($.Hour, hourGrain),
			httpEndpointCondition($.SpanName, true),
			searchCondition($.SpanName, opts.search),
		])
		.groupBy("bServiceName", "bSpanName")

	const order = opts.orderBy ?? "count"
	return fromUnion(unionAll(rawEdges, minutelyEdges, hourlyInterior), "route_windows")
		.select(($) => ({
			serviceName: $.bServiceName,
			spanName: $.bSpanName,
			// Requests, not stored spans: the gateway keeps every error and samples the rest.
			spanCount: CH.round_(CH.sum($.bEstimatedSpanCount)),
			errorCount: CH.round_(CH.sum($.bEstimatedErrorCount)),
			p95DurationMs: mergedDurationQuantile(2),
			firstSeen: CH.min_($.bFirst),
			lastSeen: CH.max_($.bLast),
		}))
		.groupBy("serviceName", "spanName")
		.orderBy(
			order === "count"
				? ["spanCount", "desc"]
				: ["lastSeen", order === "lastSeenAsc" ? "asc" : "desc"],
			// A total order, so `offset` pages never repeat or skip a route.
			["serviceName", "asc"],
			["spanName", "asc"],
		)
		.limit(opts.limit ?? 50)
		.offset(opts.offset ?? 0)
		.format("JSON")
}
