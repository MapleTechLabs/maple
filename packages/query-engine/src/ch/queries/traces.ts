// Typed Traces Queries
//
// DSL-based query definitions for traces timeseries, breakdown, and list.

import type { DateTime } from "effect"
import type { AttributeFilter, TracesMetric, TracesNumericAggregation } from "@maple/domain/query-engine"
import { spanFieldOf } from "@maple/domain/where-clause"
import { inSubquery, subqueryCond, subqueryExpr, untypedSubqueryExpr } from "@maple-dev/effect-orm/clickhouse"
import * as CH from "@maple-dev/effect-orm/expr"
import {
	from,
	fromUnion,
	unionAll,
	type CHQuery,
	type ColumnAccessor,
} from "@maple-dev/effect-orm/clickhouse"
import type { Table } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import {
	inServiceMapSpans,
	inTraces,
	paramTraceWindow,
	orgIdParam,
	traceIndexBucketBounds,
	utcSecondsParam,
} from "../tables"
import {
	deploymentEnvExpr,
	httpRequestMethodExpr,
	httpResponseStatusCodeExpr,
} from "@maple/domain/tinybird/semconv-renames"
import { METRIC_NEEDS, buildAttrFilterCondition, storedSpanFilter } from "../../traces-shared"
import type { AttributeIndexMode } from "../../capabilities"
import type { ColumnDefs } from "@maple-dev/effect-orm/clickhouse"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { finalizeTimeseries } from "./series-cap"
import { edgeCondition, hourGrain, interiorBounds, utcInteriorConditions, minuteGrain } from "./rollup-splice"
import {
	apdexExprs,
	buildProjectedMapExpr,
	ROOT_SPAN_ATTR_KEYS,
	canUseServiceOverviewMv,
	canUseTracesAggregatesMv,
	errorsOnlyCondition,
	inclusionCondition,
	inclusionValues,
	serviceOverviewWhereConditions,
	tracesAggregatesWhereConditions,
	tracesBaseWhereConditions,
	type TracesBaseWhereOpts,
	matchOrIn,
	soleValue,
	timeseriesBucket,
	utcHourFloor,
	wholeRangeEnd,
} from "./query-helpers"
import { Number as Num, Array as Arr, Option, String as Str, Record as Rec, Struct } from "effect"

/**
 * The two t-digest state types the timeseries branches must agree on.
 *
 * A `-State` value is opaque bytes an outer `-Merge` consumes; nobody decodes
 * one as a row. Naming the type is what lets the branch carrying it derive a
 * row schema for its *other* columns — and the weighted one doubles as the type
 * of the `''` both branches emit when a metric needs no quantiles, which is the
 * same-type-on-both-sides trick the UNION depends on.
 */
const DURATION_STATE = T.aggregateState("quantilesTDigest(0.5, 0.95, 0.99)", "UInt64")
const WEIGHTED_DURATION_STATE = T.aggregateState(
	"quantilesTDigestWeighted(0.5, 0.95, 0.99)",
	"UInt64",
	"UInt32",
)

// COUNT SEMANTICS — read this before touching `count`.
//
// `count` is the **sample-weighted estimate of how many spans actually
// happened**, never the number of rows we happened to store: every row
// contributes its `SampleRate` (a multiplier >= 1.0, DEFAULT 1.0 for unsampled
// spans — see `SAMPLE_RATE_EXPR` in @maple/domain's datasources).
//
// This is forced, not chosen. `traces_aggregates_hourly` — which serves every
// hourly+ trace timeseries — only stores `WeightedCount`; the raw row count is
// not recoverable from it. A "stored rows" definition would therefore be
// unimplementable on the rollup routes, whereas the weighted one is
// implementable everywhere (raw `traces` and `service_overview_spans` both
// carry `SampleRate`). It is also the definition the rest of the product
// already uses for throughput: `resolveThroughput` in the web app prefers
// `estimatedSpanCount` over `count`, and the service map / service overview /
// service operations queries all report `sum(SampleRate)`.
//
// Consequence: the number is sampling-config-independent. Turning head sampling
// on must not make a dashboard's "spans" number drop.

/**
 * Minimal column shape the metric SELECT exprs need — satisfied by both
 * `Traces` and `ServiceOverviewSpans` (the MV pre-projects these).
 */
interface MetricCols {
	Duration: CH.Expr<number>
	StatusCode: CH.Expr<string>
	TraceState: CH.Expr<string>
	SampleRate: CH.Expr<number>
}

function metricNeeds(metric: TracesMetric, allMetrics?: boolean): Set<string> {
	return new Set(
		allMetrics ? ["count", "avg_duration", "quantiles", "error_rate", "apdex"] : METRIC_NEEDS[metric],
	)
}

function metricSelectExprs(
	$: MetricCols,
	metric: TracesMetric,
	apdexThresholdMs: number,
	needsSampling: boolean,
	allMetrics?: boolean,
) {
	const needs = metricNeeds(metric, allMetrics)
	const durationMs = $.Duration.div(1000000)

	const apdex = needs.has("apdex")
		? apdexExprs(durationMs, apdexThresholdMs, $.StatusCode.eq("Error"))
		: {
				satisfiedCount: CH.lit(0),
				toleratingCount: CH.lit(0),
				apdexScore: CH.lit(0),
			}

	// Per-span weighted sum: each row contributes `SampleRate` (>= 1.0). Matches
	// `sum(WeightedCount)` on `traces_aggregates_hourly`, so both routes answer
	// the same question. See the COUNT SEMANTICS note above.
	const weightedCount = CH.sum($.SampleRate)

	return {
		count: weightedCount,
		// Rows actually observed, unweighted. Not a user-facing metric — it is the
		// statistical-confidence input behind an alert rule's `minimumSampleCount`,
		// which must not be inflated by extrapolation.
		spanCount: CH.count(),
		avgDuration: needs.has("avg_duration") ? CH.avg($.Duration).div(1000000) : CH.lit(0),
		p50Duration: needs.has("quantiles") ? CH.quantile(0.5)($.Duration).div(1000000) : CH.lit(0),
		p95Duration: needs.has("quantiles") ? CH.quantile(0.95)($.Duration).div(1000000) : CH.lit(0),
		p99Duration: needs.has("quantiles") ? CH.quantile(0.99)($.Duration).div(1000000) : CH.lit(0),
		// Weighted on both sides of the ratio, matching
		// `sum(WeightedErrorCount) / sum(WeightedCount)` on the hourly rollup.
		// Leaving the numerator raw while `count` is weighted would make
		// `count * errorRate` disagree with any error count on the same widget.
		errorRate: needs.has("error_rate")
			? CH.if_(
					weightedCount.gt(0),
					CH.sumIf($.SampleRate, $.StatusCode.eq("Error")).div(weightedCount),
					CH.lit(0),
				)
			: CH.lit(0),
		// Apdex intentionally stays on raw `count()` (inside `apdexExprs`): it is a
		// self-consistent ratio of raw satisfied/tolerating/total, and the hourly
		// rollup carries no weighted apdex buckets to match against anyway.
		...apdex,
		// Retained as a distinct output column because `@maple/domain`'s series
		// keys and the web app's `resolveThroughput` still read it; it is now by
		// construction equal to `count` whenever it is emitted.
		estimatedSpanCount: needsSampling ? weightedCount : CH.lit(0),
	}
}

/**
 * `fn` over a numeric span attribute. `toFloat64OrNull` turns a missing or
 * non-numeric value into NULL, which every aggregate skips, so avg/min and the
 * quantiles see only spans carrying a finite number. `sum` is sample-weighted like
 * `count` (see COUNT SEMANTICS). `valueCount` counts the spans that carried one,
 * so callers can tell "no values" from a real 0.
 */
function numericValueColumns(
	$: ColumnAccessor<typeof Datasources.traces.columns>,
	aggregation: TracesNumericAggregation | undefined,
): { value?: CH.Expr<number>; valueCount?: CH.Expr<number> } {
	if (aggregation === undefined) return {}
	const parsed = CH.compileTypedFnCall(
		"toFloat64OrNull",
		T.nullable(T.float64).schema,
		$.SpanAttributes.get(aggregation.key),
	)
	// "NaN" and "inf" parse; read them as no value so one cannot poison a bucket.
	const numeric = CH.compileTypedFnCall(
		"if",
		T.nullable(T.float64).schema,
		CH.compileFnCallCond("isFinite", parsed),
		parsed,
		CH.rawExpr("NULL", T.nullable(T.float64)),
	)
	return {
		value: CH.ifNull(aggregateNumeric(numeric, $.SampleRate, aggregation.fn), CH.lit(0)),
		valueCount: CH.countIf(numeric.isNotNull()),
	}
}

function aggregateNumeric(
	value: CH.Expr<number | null>,
	sampleRate: CH.Expr<number>,
	fn: TracesNumericAggregation["fn"],
): CH.Expr<number | null> {
	switch (fn) {
		case "sum":
			return CH.sum(value.mul(sampleRate))
		case "avg":
			return CH.avg(value)
		case "min":
			return CH.min_(value)
		case "max":
			return CH.max_(value)
		case "p50":
			return CH.quantile(0.5)(value)
		case "p95":
			return CH.quantile(0.95)(value)
		case "p99":
			return CH.quantile(0.99)(value)
	}
}

/** The `attribute` group's values: the resource key first, then each span attribute key. */
function attributeGroupParts(
	$: ColumnAccessor<typeof Datasources.traces.columns>,
	groupByAttributeKeys: readonly string[] | undefined,
	groupByResourceAttributeKey: string | undefined,
): CH.Expr<string>[] {
	return [
		...(groupByResourceAttributeKey ? [$.ResourceAttributes.get(groupByResourceAttributeKey)] : []),
		...Arr.map(groupByAttributeKeys ?? [], (key) => $.SpanAttributes.get(key)),
	]
}

function buildGroupNameExpr(
	$: ColumnAccessor<typeof Datasources.traces.columns>,
	groupBy: readonly string[] | undefined,
	groupByAttributeKeys: readonly string[] | undefined,
	groupByResourceAttributeKey?: string,
): CH.Expr<string> {
	if (!groupBy || groupBy.length === 0) {
		return CH.lit("all")
	}

	const parts: CH.Expr<string>[] = []
	for (const g of groupBy) {
		switch (g) {
			case "service":
				parts.push(CH.toString_($.ServiceName))
				break
			case "span_name":
				parts.push(CH.toString_($.SpanName))
				break
			case "status_code":
				parts.push(CH.toString_($.StatusCode))
				break
			case "http_method":
				parts.push(CH.toString_(httpRequestMethodExpr($.SpanAttributes)))
				break
			case "attribute":
				// Each key is its own part, so a span without one leaves no dangling separator.
				parts.push(
					...Arr.map(
						attributeGroupParts($, groupByAttributeKeys, groupByResourceAttributeKey),
						(value) => CH.toString_(value),
					),
				)
				break
			case "none":
				break
		}
	}

	if (parts.length === 0) {
		return CH.lit("all")
	}

	const solePart = soleValue(parts)
	if (solePart !== undefined) {
		return CH.coalesce(CH.nullIf(solePart, ""), CH.lit("all"))
	}

	// Multi-part: filter empty strings before joining with separator
	const filtered = CH.arrayFilter("x -> x != ''", CH.arrayOf(...parts))
	return CH.coalesce(CH.nullIf(CH.arrayStringConcat(filtered, " \u00b7 "), ""), CH.lit("all"))
}

/**
 * Variant of buildGroupNameExpr for service_overview_spans_mv — only supports
 * dimensions whose source columns exist on the MV (service, status_code).
 * Caller must have already filtered incompatible groupBy keys via
 * `canUseServiceOverviewMv`.
 */
function buildMvGroupNameExpr(
	$: ColumnAccessor<typeof Datasources.serviceOverviewSpans.columns>,
	groupBy: readonly string[] | undefined,
): CH.Expr<string> {
	if (!groupBy || groupBy.length === 0) return CH.lit("all")

	const parts: CH.Expr<string>[] = []
	for (const g of groupBy) {
		switch (g) {
			case "service":
				parts.push(CH.toString_($.ServiceName))
				break
			case "status_code":
				parts.push(CH.toString_($.StatusCode))
				break
			case "none":
				break
		}
	}

	if (parts.length === 0) return CH.lit("all")
	const onlyPart = soleValue(parts)
	if (onlyPart !== undefined) return CH.coalesce(CH.nullIf(onlyPart, ""), CH.lit("all"))
	const filtered = CH.arrayFilter("x -> x != ''", CH.arrayOf(...parts))
	return CH.coalesce(CH.nullIf(CH.arrayStringConcat(filtered, " \u00b7 "), ""), CH.lit("all"))
}

function buildAggregatesGroupNameExpr(
	$: ColumnAccessor<typeof Datasources.tracesAggregatesHourly.columns>,
	groupBy: readonly string[] | undefined,
): CH.Expr<string> {
	if (!groupBy || groupBy.length === 0) return CH.lit("all")

	const parts: CH.Expr<string>[] = []
	for (const g of groupBy) {
		switch (g) {
			case "service":
				parts.push(CH.toString_($.ServiceName))
				break
			case "span_name":
				parts.push(CH.toString_($.SpanName))
				break
			case "status_code":
				parts.push(CH.toString_($.StatusCode))
				break
			case "none":
				break
		}
	}

	if (parts.length === 0) return CH.lit("all")
	const onlyPart = soleValue(parts)
	if (onlyPart !== undefined) return CH.coalesce(CH.nullIf(onlyPart, ""), CH.lit("all"))
	const filtered = CH.arrayFilter("x -> x != ''", CH.arrayOf(...parts))
	return CH.coalesce(CH.nullIf(CH.arrayStringConcat(filtered, " \u00b7 "), ""), CH.lit("all"))
}

function buildBreakdownGroupExpr(
	$: ColumnAccessor<typeof Datasources.traces.columns>,
	groupBy: string,
	groupByAttributeKeys: readonly string[],
	groupByResourceAttributeKey?: string,
): CH.Expr<string> {
	switch (groupBy) {
		// One row for the whole window — the same "no dimension" shape the
		// timeseries builder emits for an empty `groupBy`. Lets a caller take a
		// real merged quantile over every span instead of averaging per-service
		// quantiles, which is not a quantile.
		case "all":
			return CH.lit("all")
		case "service":
			return $.ServiceName
		// Raw `traces` has no extracted namespace/environment columns — those live
		// only on the MVs. Read the resource attributes so this route stays valid;
		// a root-only breakdown routes to `service_overview_spans` anyway, which
		// has the real columns (see buildMvBreakdownGroupExpr).
		case "namespace":
			return $.ResourceAttributes.get("service.namespace")
		case "environment":
			return deploymentEnvExpr($.ResourceAttributes)
		case "span_name":
			return $.SpanName
		case "status_code":
			return $.StatusCode
		case "http_method":
			return httpRequestMethodExpr($.SpanAttributes)
		case "attribute": {
			// Named as the timeseries beside it names its series.
			const keys = attributeGroupParts($, groupByAttributeKeys, groupByResourceAttributeKey)
			if (keys.length === 0) return $.ServiceName
			return (
				soleValue(keys) ??
				CH.arrayStringConcat(CH.arrayFilter("x -> x != ''", CH.arrayOf(...keys)), " \u00b7 ")
			)
		}
		default:
			return $.ServiceName
	}
}

function buildMvBreakdownGroupExpr(
	$: ColumnAccessor<typeof Datasources.serviceOverviewSpans.columns>,
	groupBy: string,
): CH.Expr<string> {
	switch (groupBy) {
		case "all":
			return CH.lit("all")
		case "namespace":
			return $.ServiceNamespace
		case "environment":
			return $.DeploymentEnv
		case "status_code":
			return $.StatusCode
		case "service":
		case "none":
		default:
			return $.ServiceName
	}
}

function buildWhereConditions(
	$: ColumnAccessor<typeof Datasources.traces.columns>,
	opts: TracesQueryOpts,
): Array<CH.Condition | undefined> {
	return tracesBaseWhereConditions($, opts)
}

interface TracesQueryOpts extends TracesBaseWhereOpts {}

export interface TracesTimeseriesOpts extends TracesQueryOpts {
	metric: TracesMetric
	needsSampling: boolean
	groupBy?: readonly string[] | undefined
	groupByAttributeKeys?: readonly string[] | undefined
	groupByResourceAttributeKey?: string | undefined
	bucketSeconds?: number | undefined
	apdexThresholdMs?: number | undefined
	/** When true, emit all metric columns regardless of the selected metric. Used by custom charts. */
	allMetrics?: boolean
	/**
	 * Opt-in top-N series cap for group-by charts. When set, only the N groups
	 * with the largest peak count (across all buckets) are fetched — the long
	 * tail is dropped server-side to avoid OOMing the browser tab.
	 */
	seriesLimit?: number | undefined
	/**
	 * Restricts which service-overview rollup tiers may answer. `"hour"` excludes
	 * the minutely tier, which makes sub-hour buckets fall through to another
	 * route entirely rather than silently reading an hour-grain row.
	 *
	 * This is the retry knob for an org whose ClickHouse has not applied migration
	 * 0015 — not a rollout switch. See `makeRollupFallback` in
	 * `apps/api/src/routes/internal/query-engine.http.ts`.
	 */
	overviewTiers?: "hour" | "minute" | undefined
	/** One bucket per group over the whole range; see `timeseriesBucket`. Alert evaluation sets it. */
	wholeRange?: boolean | undefined
	/** Fills `value`. Forces the raw `traces` route: no rollup carries SpanAttributes. */
	numericAggregation?: TracesNumericAggregation | undefined
}

export interface TracesTimeseriesOutput {
	readonly bucket: DateTime.Utc
	readonly groupName: string
	/** Sample-weighted estimate of spans that happened. See COUNT SEMANTICS. */
	readonly count: number
	/** Raw rows observed. Confidence input for alerting, not a display metric. */
	readonly spanCount: number
	readonly avgDuration: number
	readonly p50Duration: number
	readonly p95Duration: number
	readonly p99Duration: number
	readonly errorRate: number
	readonly satisfiedCount: number
	readonly toleratingCount: number
	readonly apdexScore: number
	readonly estimatedSpanCount: number
	/** `numericAggregation` result (0 with no values); present only when the query sets one. */
	readonly value?: number
	/** Spans that carried a numeric value; present only with `numericAggregation`. */
	readonly valueCount?: number
}

// Synthetic column defs matching TracesTimeseriesOutput, used to wrap the inner
// query when the top-N series cap is applied. CH types are nominal
// here (the cap helper references columns by name), so numerics use Float64.
const TRACES_TS_COLUMNS: ColumnDefs = {
	bucket: T.dateTime,
	groupName: T.string,
	count: T.float64,
	spanCount: T.float64,
	avgDuration: T.float64,
	p50Duration: T.float64,
	p95Duration: T.float64,
	p99Duration: T.float64,
	errorRate: T.float64,
	satisfiedCount: T.float64,
	toleratingCount: T.float64,
	apdexScore: T.float64,
	estimatedSpanCount: T.float64,
}

/**
 * Group-by keys the service-overview rollup tiers can carry.
 *
 * `service` maps to `ServiceName`, which exists on all three tiers. The other
 * keys in the contract's groupBy enum do not: `status_code` is pre-aggregated
 * away into `ErrorCount` by both rollups, and `span_name` / `http_method` /
 * `attribute` never reach the entry-point projection at all. Those must fall
 * through to another route.
 */
const OVERVIEW_ROLLUP_GROUP_KEYS: ReadonlySet<string> = new Set(["service", "none"])

/**
 * Whether a timeseries request can be served by the service-overview rollup
 * tiers (raw partial edge buckets + `service_overview_minutely` and/or
 * `service_overview_hourly` interiors) instead of scanning `traces`.
 *
 * The bucket rule is the load-bearing part. A tier can only answer a bucket it
 * can place a row inside, so:
 *   - `bucketSeconds % 3600 == 0` → all three tiers
 *   - `bucketSeconds % 60 == 0`   → raw edge + minutely (bounded by its 90d TTL)
 *   - anything finer               → no rollup tier; fall through
 * Reading the hourly tier for a sub-hour bucket would pile every interior hour
 * onto the bucket containing `:00` and leave the rest of the hour reading zero.
 *
 * Every `TracesMetric` is serveable; `allMetrics` selects whether to compute all
 * aggregates or only those needed by the selected metric. Requiring it kept
 * alert evaluation
 * (`computeAlertBuckets`, which never sets it) off this route entirely and on a
 * flat scan of the per-span `service_overview_spans` — 165k scans / 3 days.
 * The apdex threshold check below is the real capability limit: `rawEdges`
 * hardcodes the 500ms buckets the rollups store.
 *
 * Unlike the `traces_aggregates_hourly` route, all three tiers here carry a true
 * raw `SpanCount` alongside the weighted one, so a rule routed here evaluates
 * `minimumSampleCount` against a real sample count rather than an estimate.
 *
 * Exported because it names a distinct SQL *route*: the SQL it selects is
 * structurally unlike every other branch of `tracesTimeseriesQuery`, so the
 * catalog sweep in `benchmark/catalog.ts` asserts a fixture exercises it both ways.
 * A route with no fixture is a route no test has ever executed — which is
 * exactly how a `NO_COMMON_TYPE` shipped to prod here.
 */
export function canUseAnnualServiceOverview(opts: TracesTimeseriesOpts): boolean {
	const bucketSeconds = opts.bucketSeconds ?? 0
	const tierIsAvailable =
		opts.overviewTiers === "hour"
			? Num.remainder(bucketSeconds, 3600) === 0
			: Num.remainder(bucketSeconds, 60) === 0

	// A single-metric caller on an hour-multiple bucket is better served by
	// `traces_aggregates_hourly` (the next branch): it stores sample-WEIGHTED
	// quantile states, where these tiers store unweighted ones. Yield those to it
	// and claim only the sub-hour case, where the alternative is a per-span scan
	// of `service_overview_spans`. `allMetrics` callers stay here at every bucket
	// because that route cannot serve them at all.
	const prefersAggregatesHourly = opts.allMetrics !== true && Num.remainder(bucketSeconds, 3600) === 0

	return (
		opts.numericAggregation === undefined &&
		!prefersAggregatesHourly &&
		(opts.apdexThresholdMs ?? 500) === 500 &&
		opts.rootOnly === true &&
		bucketSeconds >= 60 &&
		tierIsAvailable &&
		Arr.every(opts.groupBy ?? [], (key) => OVERVIEW_ROLLUP_GROUP_KEYS.has(key)) &&
		opts.spanName == null &&
		opts.statusCode == null &&
		!opts.errorsOnly &&
		opts.minDurationMs == null &&
		opts.maxDurationMs == null &&
		(opts.excludedSpanNames === undefined || opts.excludedSpanNames.length === 0) &&
		(opts.attributeFilters === undefined || opts.attributeFilters.length === 0) &&
		(opts.resourceAttributeFilters === undefined || opts.resourceAttributeFilters.length === 0) &&
		!Rec.values<string, unknown>({ ...opts.matchModes }).includes("contains")
	)
}

/**
 * The group-name expression for every tier of the service-overview route.
 *
 * Structurally typed on just the two columns it reads, so the raw projection and
 * both rollups share one implementation — which is the point. The three are
 * UNION ALL'd, and the emitted expression must be byte-identical across them:
 * a `LowCardinality(String)` on one branch against a `String` on another is a
 * `NO_COMMON_TYPE` at query time, not a type error here. One function is the
 * only way to guarantee that; `buildMvGroupNameExpr` stays separate because it
 * also handles `status_code`, which the rollups aggregate away.
 */
function buildOverviewRollupGroupNameExpr(
	$: { readonly ServiceName: CH.Expr<string> },
	groupBy: readonly string[] | undefined,
): CH.Expr<string> {
	if (!groupBy?.includes("service")) return CH.lit("all")
	return CH.coalesce(CH.nullIf(CH.toString_($.ServiceName), ""), CH.lit("all"))
}

export function tracesTimeseriesQuery(
	opts: TracesTimeseriesOpts,
): CHQuery<ColumnDefs, TracesTimeseriesOutput> {
	const apdexThresholdMs = opts.apdexThresholdMs ?? 500

	if (canUseAnnualServiceOverview(opts)) {
		const needs = metricNeeds(opts.metric, opts.allMetrics)
		const wantsQuantiles = needs.has("quantiles")
		// Both UNION arms must carry the same type even when no digest is needed.
		const durationState = (sql: string) =>
			CH.rawExpr(wantsQuantiles ? sql : "''", wantsQuantiles ? DURATION_STATE : T.string)
		// An hour-multiple bucket can be placed inside the hourly tier; anything
		// finer must stop at the minute tier (and is bounded by its 90d retention).
		const includeHourly = Num.remainder(opts.bucketSeconds ?? 0, 3600) === 0
		// `"hour"` is the degraded retry for a cluster without migration 0015.
		const includeMinutely = opts.overviewTiers !== "hour"

		// The raw edge covers the partial buckets of the FINEST tier present, and
		// nothing more. Widening it to the hour grain while the minute tier is also
		// reading those minutes makes the two overlap, and every span in the first
		// and last partial hour gets counted twice — which is not visible in the SQL
		// and produces a perfectly plausible number.
		const edgeGrain = includeMinutely ? minuteGrain : hourGrain

		// Shared by both rollup branches — they carry the same dimension columns,
		// so a filter that diverged between them would skew one tier's slice of
		// the window against the other's.
		const rollupWhere = <
			A extends {
				OrgId: CH.Expr<string>
				ServiceName: CH.Expr<string>
				DeploymentEnv: CH.Expr<string>
				ServiceNamespace: CH.Expr<string>
				CommitSha: CH.Expr<string>
			},
		>(
			$: A,
		) => [
			$.OrgId.eq(orgIdParam),
			opts.serviceName ? $.ServiceName.eq(opts.serviceName) : undefined,
			opts.environments !== undefined && opts.environments.length > 0
				? CH.inList($.DeploymentEnv, opts.environments)
				: undefined,
			opts.namespaces !== undefined && opts.namespaces.length > 0
				? CH.inList($.ServiceNamespace, opts.namespaces)
				: undefined,
			opts.commitShas !== undefined && opts.commitShas.length > 0
				? CH.inList($.CommitSha, opts.commitShas)
				: undefined,
			opts.excludedServiceNames !== undefined && opts.excludedServiceNames.length > 0
				? CH.notInList($.ServiceName, opts.excludedServiceNames)
				: undefined,
			opts.excludedEnvironments !== undefined && opts.excludedEnvironments.length > 0
				? CH.notInList($.DeploymentEnv, opts.excludedEnvironments)
				: undefined,
			opts.excludedNamespaces !== undefined && opts.excludedNamespaces.length > 0
				? CH.notInList($.ServiceNamespace, opts.excludedNamespaces)
				: undefined,
		]

		const rawEdges = from(Datasources.serviceOverviewSpans)
			.select(($) => ({
				bucket: timeseriesBucket($.Timestamp, opts.wholeRange),
				groupName: buildOverviewRollupGroupNameExpr($, opts.groupBy),
				bCount: CH.count(),
				bEstimatedSpanCount: CH.sum($.SampleRate),
				bErrorCount: needs.has("error_rate") ? CH.countIf($.StatusCode.eq("Error")) : CH.lit(0),
				bDurationSum: needs.has("avg_duration")
					? CH.sum(CH.rawExpr("toFloat64(Duration)", T.float64))
					: CH.lit(0),
				bDurationQuantiles: durationState("quantilesTDigestState(0.5, 0.95, 0.99)(Duration)"),
				bSatisfiedCount: needs.has("apdex")
					? CH.countIf($.StatusCode.neq("Error").and($.Duration.lt(500_000_000)))
					: CH.lit(0),
				bToleratingCount: needs.has("apdex")
					? CH.countIf(
							$.StatusCode.neq("Error")
								.and($.Duration.gte(500_000_000))
								.and($.Duration.lt(2_000_000_000)),
						)
					: CH.lit(0),
			}))
			.where(($) => [
				...serviceOverviewWhereConditions($, opts),
				edgeCondition("Timestamp", edgeGrain),
				wholeRangeEnd($.Timestamp, opts.wholeRange),
			])
			.groupBy("bucket", "groupName")

		const minutelyInterior = from(Datasources.serviceOverviewMinutely)
			.select(($) => ({
				bucket: timeseriesBucket($.Minute, opts.wholeRange),
				groupName: buildOverviewRollupGroupNameExpr($, opts.groupBy),
				bCount: CH.sum($.SpanCount),
				bEstimatedSpanCount: CH.sum($.EstimatedSpanCount),
				bErrorCount: needs.has("error_rate") ? CH.sum($.ErrorCount) : CH.lit(0),
				bDurationSum: needs.has("avg_duration") ? CH.sum($.DurationSum) : CH.lit(0),
				bDurationQuantiles: durationState(
					"quantilesTDigestMergeState(0.5, 0.95, 0.99)(DurationQuantiles)",
				),
				bSatisfiedCount: needs.has("apdex") ? CH.sum($.ApdexSatisfiedCount) : CH.lit(0),
				bToleratingCount: needs.has("apdex") ? CH.sum($.ApdexToleratingCount) : CH.lit(0),
			}))
			.where(($) => [
				...rollupWhere($),
				...utcInteriorConditions($.Minute, minuteGrain),
				// Only the sub-hour remainder when the hourly tier covers the middle;
				// the whole interior otherwise.
				includeHourly ? edgeCondition("Minute", hourGrain) : undefined,
			])
			.groupBy("bucket", "groupName")

		const hourlyInterior = from(Datasources.serviceOverviewHourly)
			.select(($) => ({
				bucket: timeseriesBucket($.Hour, opts.wholeRange),
				groupName: buildOverviewRollupGroupNameExpr($, opts.groupBy),
				bCount: CH.sum($.SpanCount),
				bEstimatedSpanCount: CH.sum($.EstimatedSpanCount),
				bErrorCount: needs.has("error_rate") ? CH.sum($.ErrorCount) : CH.lit(0),
				bDurationSum: needs.has("avg_duration") ? CH.sum($.DurationSum) : CH.lit(0),
				bDurationQuantiles: durationState(
					"quantilesTDigestMergeState(0.5, 0.95, 0.99)(DurationQuantiles)",
				),
				bSatisfiedCount: needs.has("apdex") ? CH.sum($.ApdexSatisfiedCount) : CH.lit(0),
				bToleratingCount: needs.has("apdex") ? CH.sum($.ApdexToleratingCount) : CH.lit(0),
			}))
			.where(($) => [...rollupWhere($), ...utcInteriorConditions($.Hour)])
			.groupBy("bucket", "groupName")

		const tiers = !includeMinutely
			? unionAll(rawEdges, hourlyInterior)
			: includeHourly
				? unionAll(rawEdges, minutelyInterior, hourlyInterior)
				: unionAll(rawEdges, minutelyInterior)

		const annual = fromUnion(tiers, "service_metric_windows")
			.select(($) => {
				// `rawTotal` is the stored-row count; it stays the apdex denominator
				// because the satisfied/tolerating numerators are raw counts too.
				const rawTotal = CH.sum($.bCount)
				// `service_overview_hourly.EstimatedSpanCount` post-dates the table, so
				// buckets written before it carry 0 — fall back to the raw count rather
				// than reporting a hole. Mirrors `resolveThroughput` in the web app.
				// The `toFloat64` is load-bearing: `if()` needs a supertype for both
				// arms, and ClickHouse refuses Float64/UInt64 ("no floating point type
				// that can exactly represent all required integers") — the whole query
				// 500s without it.
				const weightedTotal = CH.rawExpr(
					"if(sum(bEstimatedSpanCount) > 0, sum(bEstimatedSpanCount), toFloat64(sum(bCount)))",
					T.float64,
				)
				const satisfied = needs.has("apdex") ? CH.sum($.bSatisfiedCount) : CH.lit(0)
				const tolerating = needs.has("apdex") ? CH.sum($.bToleratingCount) : CH.lit(0)
				const quantiles = "quantilesTDigestMerge(0.5, 0.95, 0.99)(bDurationQuantiles)"
				return {
					bucket: $.bucket,
					groupName: $.groupName,
					count: weightedTotal,
					spanCount: rawTotal,
					avgDuration: needs.has("avg_duration")
						? CH.rawExpr(
								"if(sum(bCount) > 0, sum(bDurationSum) / sum(bCount) / 1000000, 0)",
								T.float64,
							)
						: CH.lit(0),
					p50Duration: wantsQuantiles
						? CH.rawExpr(`arrayElement(${quantiles}, 1) / 1000000`, T.float64)
						: CH.lit(0),
					p95Duration: wantsQuantiles
						? CH.rawExpr(`arrayElement(${quantiles}, 2) / 1000000`, T.float64)
						: CH.lit(0),
					p99Duration: wantsQuantiles
						? CH.rawExpr(`arrayElement(${quantiles}, 3) / 1000000`, T.float64)
						: CH.lit(0),
					// Raw ratio: `service_overview_hourly` stores no weighted error count.
					// Unbiased as long as errored and non-errored spans share a sampling
					// rate, which head sampling (trace-level) guarantees.
					errorRate: needs.has("error_rate")
						? CH.rawExpr("if(sum(bCount) > 0, sum(bErrorCount) / sum(bCount), 0)", T.float64)
						: CH.lit(0),
					satisfiedCount: satisfied,
					toleratingCount: tolerating,
					apdexScore: needs.has("apdex")
						? CH.if_(
								rawTotal.gt(0),
								CH.round_(satisfied.div(rawTotal).add(tolerating.mul(0.5).div(rawTotal)), 4),
								CH.lit(0),
							)
						: CH.lit(0),
					estimatedSpanCount: weightedTotal,
				}
			})
			.groupBy("bucket", "groupName")
			.orderBy(["bucket", "asc"], ["groupName", "asc"])
		return finalizeTimeseries(annual, TRACES_TS_COLUMNS, "count", opts) as CHQuery<
			ColumnDefs,
			TracesTimeseriesOutput
		>
	}

	if (
		!opts.allMetrics &&
		opts.metric !== "apdex" &&
		opts.numericAggregation === undefined &&
		canUseTracesAggregatesMv(opts, opts.groupBy, opts.bucketSeconds)
	) {
		const needs = new Set(METRIC_NEEDS[opts.metric])
		const wantsQuantiles = needs.has("quantiles")

		// The MV is keyed on whole hours, but dashboard ranges are relative
		// ("now - 24h") and practically never land on an hour boundary. Reading it
		// with `Hour BETWEEN startTime AND endTime` drops the partial head hour
		// entirely and takes the trailing hour whole, so an hourly chart silently
		// under-reported a row-level breakdown of the identical window by up to an
		// hour of traffic. Instead: raw `traces` covers the two partial edge hours,
		// the MV covers the whole-hour interior, and the two tile the window
		// exactly. Same shape as the annual service-overview branch above.

		// The union's branches must agree on aggregate-state types, so the raw side
		// emits `quantilesTDigestWeightedState(…)(Duration, toUInt32(…))` to match
		// the MV column's `AggregateFunction(quantilesTDigestWeighted(...), UInt64,
		// UInt32)`, and the MV side re-emits state via `-MergeState`. When the
		// metric needs no quantiles both branches emit `''` instead — still the
		// same type on both sides, and no t-digest work.
		const rawQuantileState = wantsQuantiles
			? "quantilesTDigestWeightedState(0.5, 0.95, 0.99)(Duration, toUInt32(greatest(SampleRate, 1.0)))"
			: "''"
		const mvQuantileState = wantsQuantiles
			? "quantilesTDigestWeightedMergeState(0.5, 0.95, 0.99)(DurationQuantiles)"
			: "''"

		const spanNames = inclusionValues(opts.spanName, opts.spanNames)
		const rawEdges = from(Datasources.traces)
			.select(($) => ({
				bucket: timeseriesBucket($.Timestamp, opts.wholeRange),
				groupName: buildGroupNameExpr($, opts.groupBy, undefined),
				bWeightedCount: CH.sum($.SampleRate),
				// `toFloat64` is load-bearing: the MV side of this column is
				// `sum(WeightedCount)` (Float64), and ClickHouse refuses a UNION of
				// UInt64 with Float64 outright ("there is no supertype ... because
				// some of them are integers and some are floating point").
				bSpanCount: CH.rawExpr("toFloat64(count())", T.float64),
				bWeightedDurationSum: CH.sum(CH.rawExpr("toFloat64(Duration) * SampleRate", T.float64)),
				bWeightedErrorCount: CH.sumIf($.SampleRate, $.StatusCode.eq("Error")),
				bDurationQuantiles: CH.rawExpr(rawQuantileState, WEIGHTED_DURATION_STATE),
			}))
			.where(($) => [
				// Span-name matching is narrowed to the MV's spelling: the raw table
				// also matches the *display* name ("GET /api/users"), which
				// `traces_aggregates_hourly` cannot store. Leaving that OR in would
				// make the edge hours select rows the interior hours could not,
				// which is the same class of bug this union exists to close.
				...tracesBaseWhereConditions($, { ...opts, spanName: undefined, spanNames: undefined }),
				CH.when(spanNames, (v: readonly string[]) =>
					matchOrIn($.SpanName, v, opts.matchModes?.spanName === "contains"),
				),
				edgeCondition("Timestamp"),
				wholeRangeEnd($.Timestamp, opts.wholeRange),
			])
			.groupBy("bucket", "groupName")

		const hourlyInterior = from(Datasources.tracesAggregatesHourly)
			.select(($) => ({
				bucket: timeseriesBucket($.Hour, opts.wholeRange),
				groupName: buildAggregatesGroupNameExpr($, opts.groupBy),
				bWeightedCount: CH.sum($.WeightedCount),
				// The MV stores no raw row count, so the weighted value stands in for
				// it on interior hours. An hourly alert rule routed here therefore
				// evaluates `minimumSampleCount` against a partly-estimated sample
				// count; sub-hour rules stay on row-level tables and get the true one.
				bSpanCount: CH.sum($.WeightedCount),
				bWeightedDurationSum: CH.sum($.WeightedDurationSum),
				bWeightedErrorCount: CH.sum($.WeightedErrorCount),
				bDurationQuantiles: CH.rawExpr(mvQuantileState, WEIGHTED_DURATION_STATE),
			}))
			.where(($) => tracesAggregatesWhereConditions($, opts, interiorBounds()))
			.groupBy("bucket", "groupName")

		const weightedCount = CH.rawExpr("sum(bWeightedCount)", T.float64)
		const weightedQuantiles = "quantilesTDigestWeightedMerge(0.5, 0.95, 0.99)(bDurationQuantiles)"
		const aggregates = fromUnion(unionAll(rawEdges, hourlyInterior), "traces_metric_windows")
			.select(($) => ({
				bucket: $.bucket,
				groupName: $.groupName,
				count: weightedCount,
				spanCount: CH.sum($.bSpanCount),
				avgDuration: needs.has("avg_duration")
					? CH.rawExpr(
							"if(sum(bWeightedCount) > 0, sum(bWeightedDurationSum) / sum(bWeightedCount) / 1000000, 0)",
							T.float64,
						)
					: CH.lit(0),
				p50Duration: wantsQuantiles
					? CH.rawExpr(`arrayElement(${weightedQuantiles}, 1) / 1000000`, T.float64)
					: CH.lit(0),
				p95Duration: wantsQuantiles
					? CH.rawExpr(`arrayElement(${weightedQuantiles}, 2) / 1000000`, T.float64)
					: CH.lit(0),
				p99Duration: wantsQuantiles
					? CH.rawExpr(`arrayElement(${weightedQuantiles}, 3) / 1000000`, T.float64)
					: CH.lit(0),
				errorRate: needs.has("error_rate")
					? CH.rawExpr(
							"if(sum(bWeightedCount) > 0, sum(bWeightedErrorCount) / sum(bWeightedCount), 0)",
							T.float64,
						)
					: CH.lit(0),
				satisfiedCount: CH.lit(0),
				toleratingCount: CH.lit(0),
				apdexScore: CH.lit(0),
				estimatedSpanCount: opts.needsSampling ? weightedCount : CH.lit(0),
			}))
			.groupBy("bucket", "groupName")
			.orderBy(["bucket", "asc"], ["groupName", "asc"])
		return finalizeTimeseries(aggregates, TRACES_TS_COLUMNS, "count", opts)
	}

	// Fast path: when no filter or groupBy references span-level columns
	// (span name, attributes, http method), route the query to
	// service_overview_spans_mv. The MV pre-filters at write time to the same
	// span set that tracesBaseWhereConditions applies when rootOnly is set
	// (Server/Consumer OR root), and has Duration/StatusCode/TraceState ready,
	// so the query reads orders of magnitude fewer rows and bytes.
	if (opts.numericAggregation === undefined && canUseServiceOverviewMv(opts, opts.groupBy)) {
		const mv = from(Datasources.serviceOverviewSpans)
			.select(($) => ({
				bucket: timeseriesBucket($.Timestamp, opts.wholeRange),
				groupName: buildMvGroupNameExpr($, opts.groupBy),
				...metricSelectExprs($, opts.metric, apdexThresholdMs, opts.needsSampling, opts.allMetrics),
			}))
			.where(($) => [
				...serviceOverviewWhereConditions($, opts),
				wholeRangeEnd($.Timestamp, opts.wholeRange),
			])
			.groupBy("bucket", "groupName")
			.orderBy(["bucket", "asc"], ["groupName", "asc"])
		return finalizeTimeseries(mv, TRACES_TS_COLUMNS, "count", opts) as CHQuery<
			ColumnDefs,
			TracesTimeseriesOutput
		>
	}

	const raw = from(Datasources.traces)
		.select(($) => ({
			bucket: timeseriesBucket($.Timestamp, opts.wholeRange),
			groupName: buildGroupNameExpr(
				$,
				opts.groupBy,
				opts.groupByAttributeKeys,
				opts.groupByResourceAttributeKey,
			),
			...metricSelectExprs($, opts.metric, apdexThresholdMs, opts.needsSampling, opts.allMetrics),
			...numericValueColumns($, opts.numericAggregation),
		}))
		.where(($) => [...buildWhereConditions($, opts), wholeRangeEnd($.Timestamp, opts.wholeRange)])
		.groupBy("bucket", "groupName")
		.orderBy(["bucket", "asc"], ["groupName", "asc"])
	// A numeric-attribute chart keeps the groups with the largest values, not the busiest.
	return (
		opts.numericAggregation === undefined
			? finalizeTimeseries(raw, TRACES_TS_COLUMNS, "count", opts)
			: finalizeTimeseries(
					raw,
					{ ...TRACES_TS_COLUMNS, value: T.float64, valueCount: T.uint64 },
					"value",
					opts,
				)
	) as CHQuery<ColumnDefs, TracesTimeseriesOutput>
}

export interface TracesBreakdownOpts extends TracesQueryOpts {
	metric: TracesMetric
	groupBy: string
	groupByAttributeKey?: string | undefined
	/** Several span attribute keys, joined into one name; supersedes `groupByAttributeKey`. */
	groupByAttributeKeys?: readonly string[] | undefined
	groupByResourceAttributeKey?: string | undefined
	limit?: number | undefined
	apdexThresholdMs?: number | undefined
	/** When true, emit all metric columns regardless of the selected metric. Used by custom charts. */
	allMetrics?: boolean
	/** Fills `value` and ranks by it. Forces the raw `traces` route. */
	numericAggregation?: TracesNumericAggregation | undefined
}

export interface TracesBreakdownOutput {
	readonly name: string
	/** Sample-weighted estimate of spans that happened. See COUNT SEMANTICS. */
	readonly count: number
	readonly spanCount: number
	readonly avgDuration: number
	readonly p50Duration: number
	readonly p95Duration: number
	readonly p99Duration: number
	readonly errorRate: number
	readonly satisfiedCount: number
	readonly toleratingCount: number
	readonly apdexScore: number
	/** `numericAggregation` result (0 with no values); present only when the query sets one. */
	readonly value?: number
	readonly valueCount?: number
}

/** Whether `tracesBreakdownQuery` scans raw `traces` rather than the entry-span rollup. */
export function tracesBreakdownReadsRaw(opts: TracesBreakdownOpts): boolean {
	return opts.numericAggregation !== undefined || !canUseServiceOverviewMv(opts, [opts.groupBy])
}

export function tracesBreakdownQuery(opts: TracesBreakdownOpts) {
	const apdexThresholdMs = opts.apdexThresholdMs ?? 500
	const limit = opts.limit ?? 10

	if (!tracesBreakdownReadsRaw(opts)) {
		const mv = from(Datasources.serviceOverviewSpans)
			.select(($) => {
				const { estimatedSpanCount: _estimatedSpanCount, ...metrics } = metricSelectExprs(
					$,
					opts.metric,
					apdexThresholdMs,
					false,
					opts.allMetrics,
				)
				return {
					name: buildMvBreakdownGroupExpr($, opts.groupBy),
					...metrics,
				}
			})
			.where(($) => serviceOverviewWhereConditions($, opts))
			.groupBy("name")
			.orderBy(["count", "desc"])
			.limit(limit)
			.format("JSON")
		return mv as CHQuery<ColumnDefs, TracesBreakdownOutput>
	}

	const raw = from(Datasources.traces)
		.select(($) => {
			const { estimatedSpanCount: _estimatedSpanCount, ...metrics } = metricSelectExprs(
				$,
				opts.metric,
				apdexThresholdMs,
				false,
				opts.allMetrics,
			)
			return {
				name: buildBreakdownGroupExpr(
					$,
					opts.groupBy,
					// The engine sends every key; the pipe route sends one.
					opts.groupByAttributeKeys !== undefined && opts.groupByAttributeKeys.length > 0
						? opts.groupByAttributeKeys
						: Arr.fromNullishOr(opts.groupByAttributeKey),
					opts.groupByResourceAttributeKey,
				),
				...metrics,
				...numericValueColumns($, opts.numericAggregation),
			}
		})
		.where(($) => buildWhereConditions($, opts))
		.groupBy("name")
		.orderBy([opts.numericAggregation === undefined ? "count" : "value", "desc"])
		.limit(limit)
		.format("JSON")
	return raw as CHQuery<ColumnDefs, TracesBreakdownOutput>
}

export interface TracesListOpts extends TracesQueryOpts {
	limit?: number
	offset?: number | undefined
	/**
	 * Keyset pagination cursor. When set, only spans with `Timestamp < cursor`
	 * are returned. Mutually exclusive with `offset` in practice — the DSL applies
	 * both, but callers should pick one. Cursor is strictly preferred for deep
	 * pages: offset still scans all skipped rows.
	 */
	cursor?: DateTime.Utc | undefined
	columns?: readonly string[] | undefined
	/** Defaults to `"timestamp"`. */
	sortBy?: TracesListSortKey | undefined
	/** Defaults to `"desc"`. */
	sortDir?: TracesListSortDir | undefined
}

export type TracesListSortKey = "timestamp" | "durationMs"
export type TracesListSortDir = "asc" | "desc"

export interface TracesListOutput {
	readonly traceId: string
	readonly timestamp: DateTime.Utc
	readonly spanId: string
	/** Empty string for a root span. */
	readonly parentSpanId: string
	readonly serviceName: string
	readonly spanName: string
	readonly durationMs: number
	readonly statusCode: string
	readonly spanKind: string
	readonly hasError: number
	readonly spanAttributes: Record<string, string>
	readonly resourceAttributes: Record<string, string>
}

/**
 * Two-stage list query. The `traces` sort key is
 * `(OrgId, ServiceName, SpanName, toDateTime(Timestamp))` — `ServiceName` and
 * `SpanName` sit between `OrgId` and the timestamp, so `ORDER BY Timestamp DESC`
 * is not a sort-key prefix and ClickHouse cannot read-in-order. A single-stage
 * query therefore scans the whole window and materializes the heavy
 * `SpanAttributes` / `ResourceAttributes` Map columns for every matching row
 * *before* `LIMIT` discards all but N, which OOMs on busy orgs.
 *
 * Stage 1 reads only `Timestamp` to find the cutoff (the (limit+offset)-th
 * newest matching timestamp). Stage 2 gates on `Timestamp >= cutoff`, so the
 * heavy columns are materialized only for the small slice of rows at/after the
 * cutoff. The outer `LIMIT` / `OFFSET` trims any ties at the cutoff timestamp.
 *
 * Sorting by `durationMs` keeps the same two-stage shape and gates stage 2 on
 * the `(Duration, Timestamp)` tuple so tied durations (such as `Duration = 0`
 * spans) still bound stage 2 to the exact `limit + offset` slice. Because
 * ClickHouse 24.8 lacks `Nullable(Tuple)`, empty stage-1 windows guard with
 * `if(count() = 0, sentinel, min/max((d, ts)))` so an empty stage 1 still
 * short-circuits stage 2 instead of matching the whole window against `(0, epoch)`.
 */
export function tracesListQuery(opts: TracesListOpts) {
	const limit = opts.limit ?? 25
	const offset = opts.offset ?? 0

	const requestedSpanAttrKeys: string[] = []
	const requestedResourceAttrKeys: string[] = []
	let needsFullMaps = !opts.columns

	if (opts.columns) {
		for (const col of opts.columns) {
			if (Str.startsWith("spanAttributes.")(col)) {
				requestedSpanAttrKeys.push(Str.slice("spanAttributes.".length)(col))
			} else if (Str.startsWith("resourceAttributes.")(col)) {
				requestedResourceAttrKeys.push(Str.slice("resourceAttributes.".length)(col))
			}
		}
	}

	const spanAttrExpr = needsFullMaps
		? undefined // use $.SpanAttributes directly
		: buildProjectedMapExpr(requestedSpanAttrKeys, "SpanAttributes")
	const resourceAttrExpr = needsFullMaps
		? undefined // use $.ResourceAttributes directly
		: buildProjectedMapExpr(requestedResourceAttrKeys, "ResourceAttributes")

	const cursor = opts.cursor

	const baseWhere = (
		$: ColumnAccessor<typeof Datasources.traces.columns>,
	): Array<CH.Condition | undefined> => [
		...buildWhereConditions($, opts),
		CH.when(cursor, (v: DateTime.Utc) => $.Timestamp.lt(v)),
	]

	const sortBy = opts.sortBy ?? "timestamp"
	const sortDir = opts.sortDir ?? "desc"

	// Stage 1: cheap scan — only the sort columns are read. Compiled with
	// placeholders intact ({} params) so the outer `CH.compile()` substitutes them
	// once. Limit is `limit + offset` so the cutoff covers every row the outer
	// query might examine, not just the slice it returns.
	const cutoffGate = ($: ColumnAccessor<typeof Datasources.traces.columns>): CH.Condition => {
		if (sortBy === "durationMs") {
			const cutoffInner = from(Datasources.traces)
				.select((c) => ({ d: c.Duration, ts: c.Timestamp }))
				.where(baseWhere)
				.orderBy(["d", sortDir], ["ts", sortDir])
				.limit(Num.sum(limit, offset))
			// Descending reads from the largest tuple down, so the cutoff is the
			// smallest tuple in the slice — and vice versa. ClickHouse 24.8 lacks
			// Nullable(Tuple), so guard empty stage 1 with an unreachable sentinel
			// tuple of the exact same `(UInt64, DateTime64(9, 'UTC'))` type.
			const agg = sortDir === "desc" ? "min" : "max"
			const emptySentinel =
				sortDir === "desc"
					? "(toUInt64(18446744073709551615), toDateTime64('2200-01-01 00:00:00', 9, 'UTC'))"
					: "(toUInt64(0), toDateTime64(0, 9, 'UTC'))"
			const cutoff = untypedSubqueryExpr(
				cutoffInner,
				(sql) => `(SELECT if(count() = 0, ${emptySentinel}, ${agg}((d, ts))) FROM (${sql}))`,
			)
			const sortKey = CH.untypedExpr("(Duration, Timestamp)")
			return sortDir === "desc" ? sortKey.gte(cutoff) : sortKey.lte(cutoff)
		}

		const cutoffInner = from(Datasources.traces)
			.select((c) => ({ ts: c.Timestamp }))
			.where(baseWhere)
			.orderBy(["ts", sortDir])
			.limit(Num.sum(limit, offset))
		const agg = sortDir === "desc" ? "minOrNull" : "maxOrNull"
		const cutoff = subqueryExpr(
			cutoffInner,
			T.nullable(T.dateTime64),
			(sql) => `(SELECT ${agg}(ts) FROM (${sql}))`,
		)
		return sortDir === "desc" ? $.Timestamp.gte(cutoff) : $.Timestamp.lte(cutoff)
	}

	// Stage 2: heavy columns read only for rows at/after the cutoff.
	const stage2 = from(Datasources.traces)
		.select(($) => ({
			traceId: $.TraceId,
			timestamp: $.Timestamp,
			spanId: $.SpanId,
			parentSpanId: $.ParentSpanId,
			serviceName: $.ServiceName,
			spanName: $.SpanName,
			durationMs: $.Duration.div(1000000),
			statusCode: $.StatusCode,
			spanKind: $.SpanKind,
			hasError: CH.if_($.StatusCode.eq("Error"), CH.lit(1), CH.lit(0)),
			spanAttributes: spanAttrExpr ?? $.SpanAttributes,
			resourceAttributes: resourceAttrExpr ?? $.ResourceAttributes,
		}))
		.where(($) => [...baseWhere($), cutoffGate($)])

	let q = (
		sortBy === "durationMs"
			? stage2.orderBy(["durationMs", sortDir], ["timestamp", sortDir])
			: stage2.orderBy(["timestamp", sortDir])
	)
		.limit(limit)
		.format("JSON")

	if (offset > 0) {
		q = q.offset(offset)
	}

	return q
}

// DSL port of the previously string-interpolated query in
// `observability/find-slow-traces.ts`. Returns the slowest root spans
// (`ParentSpanId = ''`) ordered by Duration DESC at the database, so the
// caller gets the actual slowest traces in the window rather than the most
// recent. OrgId-scoped per the Warehouse Query Pattern.

export interface SlowTracesOpts {
	service?: string | undefined
	environment?: string | undefined
	/** The root span's kind and status code, in the stored spelling (`Client`, `Error`). */
	spanKind?: string | undefined
	statusCode?: string | undefined
	limit?: number
}

export interface SlowTracesOutput {
	readonly traceId: string
	readonly spanName: string
	readonly serviceName: string
	readonly durationMs: number
	readonly statusCode: string
	readonly timestamp: DateTime.Utc
}

export function slowTracesQuery(opts: SlowTracesOpts) {
	return from(Datasources.traceListMv)
		.select(($) => ({
			traceId: $.TraceId,
			spanName: $.SpanName,
			serviceName: $.ServiceName,
			durationMs: $.Duration.div(1000000),
			statusCode: $.StatusCode,
			timestamp: $.Timestamp,
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			CH.when(opts.service, (v: string) => $.ServiceName.eq(v)),
			CH.when(opts.environment, (v: string) => $.DeploymentEnv.eq(v)),
			CH.when(opts.spanKind, (v: string) => $.SpanKind.eq(v)),
			CH.when(opts.statusCode, (v: string) => $.StatusCode.eq(v)),
		])
		.orderBy(["durationMs", "desc"])
		.limit(opts.limit ?? 10)
		.format("JSON")
}

// DSL port of the span-level search in `observability/search-traces.ts`
// (`spanLevelSearch`). Returns the matched span rows (not root summaries) for
// flexible span-level filtering: span name (exact or contains), service,
// error, duration bounds, attribute filters, and trace id. With a trace id it
// seeks that trace's granules through `trace_index`; otherwise it searches the
// window in two stages.
// OrgId-scoped via `tracesBaseWhereConditions`.

export interface SpanSearchOpts extends TracesQueryOpts {
	traceId?: string | undefined
	limit?: number
	offset?: number
}

export interface SpanSearchOutput {
	readonly traceId: string
	readonly spanId: string
	readonly spanName: string
	readonly serviceName: string
	readonly durationMs: number
	readonly statusCode: string
	readonly statusMessage: string
	readonly spanAttributes: Record<string, string>
	readonly resourceAttributes: Record<string, string>
	readonly timestamp: DateTime.Utc
}

type SpanSearchColumns = Pick<
	typeof Datasources.traces.columns,
	| "OrgId"
	| "Timestamp"
	| "TraceId"
	| "SpanId"
	| "ParentSpanId"
	| "SpanName"
	| "SpanKind"
	| "ServiceName"
	| "Duration"
	| "StatusCode"
	| "StatusMessage"
	| "SpanAttributes"
	| "ResourceAttributes"
>

function spanSearchFrom<Name extends string>(
	source: Table<Name, SpanSearchColumns>,
	opts: SpanSearchOpts,
	limit: number,
	offset: number,
	cutoff?: CH.Expr<DateTime.Utc | null>,
) {
	const q = from(source)
		.select(($) => ({
			traceId: $.TraceId,
			spanId: $.SpanId,
			spanName: $.SpanName,
			serviceName: $.ServiceName,
			durationMs: $.Duration.div(1000000),
			statusCode: $.StatusCode,
			statusMessage: $.StatusMessage,
			spanAttributes: $.SpanAttributes,
			resourceAttributes: $.ResourceAttributes,
			timestamp: $.Timestamp,
		}))
		.where(($) => [
			...tracesBaseWhereConditions($, opts),
			CH.when(opts.traceId, (v: string) => $.TraceId.eq(v)),
			cutoff === undefined ? undefined : $.Timestamp.gte(cutoff),
		])
		.orderBy(["timestamp", "desc"])
		.limit(limit)
		.format("JSON")

	return offset > 0 ? q.offset(offset) : q
}

const HTTP_SERVER_PREFIX = "http.server "

/**
 * Services that wrote a span the span-name filter can match in the window, from
 * `service_operations_hourly`. Its SpanName is the display form (`GET /route`), so each
 * predicate matches a superset of the raw-or-display filter; `traces` still applies the exact one.
 */
function spanNameServices(opts: SpanSearchOpts) {
	const spanNames = inclusionValues(opts.spanName, opts.spanNames)
	if (spanNames === undefined || inclusionValues(opts.serviceName, opts.serviceNames) !== undefined)
		return undefined
	const needle = opts.matchModes?.spanName === "contains" ? soleValue(spanNames) : undefined
	return from(Datasources.serviceOperationsHourly)
		.select(($) => ({ service: $.ServiceName }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Hour.gte(utcHourFloor("startTime")),
			$.Hour.lte(CH.toDateTime(utcSecondsParam("endTime"))),
			needle === undefined
				? // A raw `http.server GET` or `GET` with a route is stored as `GET <route>`.
					CH.or(
						inclusionCondition($.SpanName, spanNames),
						...Arr.map(spanNames, (name) =>
							$.SpanName.startsWith(
								`${Str.startsWith(HTTP_SERVER_PREFIX)(name) ? Str.slice(HTTP_SERVER_PREFIX.length)(name) : name} `,
							),
						),
					)
				: // Any substring of a raw `http.server M` is one of `http.server M <route>`.
					CH.positionCaseInsensitive(CH.concat(HTTP_SERVER_PREFIX, $.SpanName), CH.lit(needle)).gt(
						0,
					),
		])
		.groupBy("service")
}

export function spanSearchQuery(opts: SpanSearchOpts) {
	const limit = opts.limit ?? 20
	const offset = opts.offset ?? 0

	// With a trace id the row set is one trace's granules, so the whole Maps
	// are cheap to read directly.
	if (opts.traceId) {
		const traceId = opts.traceId
		return spanSearchFrom(Datasources.traces, opts, limit, offset).where(() => [
			inTraces((id) => id.eq(traceId), paramTraceWindow()),
		])
	}

	// Without one, the sort key `(OrgId, ServiceName, 5-minute bucket, TraceId)`
	// cannot serve `ORDER BY Timestamp DESC`, so a single-stage query materialized both
	// attribute Maps for every matching row in range before `LIMIT` discarded
	// all but N (9–13 GB reads in production). Two-stage it exactly like
	// `tracesListQuery`: stage 1 reads only `Timestamp` to find the cutoff,
	// stage 2 reads the Maps only at/after it. A span name without a service is narrowed to the
	// services that emit it, so both stages seek the sort key instead of scanning every service.
	const services = spanNameServices(opts)
	const cutoffInner = from(Datasources.traces)
		.select(($) => ({ ts: $.Timestamp }))
		.where(($) => [
			...tracesBaseWhereConditions($, opts),
			CH.when(opts.traceId, (v: string) => $.TraceId.eq(v)),
			services === undefined ? undefined : inSubquery($.ServiceName, services),
		])
		.orderBy(["ts", "desc"])
		.limit(Num.sum(limit, offset))
	const cutoff = subqueryExpr(
		cutoffInner,
		T.nullable(T.dateTime64),
		(sql) => `(SELECT minOrNull(ts) FROM (${sql}))`,
	)

	return spanSearchFrom(Datasources.traces, opts, limit, offset, cutoff).where(($) => [
		services === undefined ? undefined : inSubquery($.ServiceName, services),
	])
}

export interface TracesRootListOpts extends TracesQueryOpts {
	limit?: number
	offset?: number
	/** Only this trace's entry spans, seeked through `trace_index` within the query window. */
	traceId?: string | undefined
	/**
	 * Keyset pagination cursor. When set, only root spans with `Timestamp < cursor`
	 * are returned. Strictly preferred over `offset` for deep pagination. Pass
	 * `exactDateTime64(...)` to keep the nanoseconds a `DateTime.Utc` drops.
	 */
	cursor?: DateTime.Utc | CH.Expr<DateTime.Utc> | undefined
	/** Predicates any span of the trace may satisfy, each on its own; a negated one excludes the trace. */
	anySpanFilters?: ReadonlyArray<AnySpanFilter> | undefined
}

/** One predicate on any span of a trace, on the span's own attributes or its resource's. */
export interface AnySpanFilter {
	readonly scope: "span" | "resource"
	readonly filter: AttributeFilter
}

export interface TracesRootListOutput {
	readonly traceId: string
	readonly startTime: DateTime.Utc
	readonly endTime: DateTime.Utc
	readonly durationMicros: number
	readonly spanCount: number
	readonly services: readonly string[]
	readonly rootSpanId: string
	readonly rootSpanName: string
	readonly rootSpanKind: string
	readonly rootSpanStatusCode: string
	readonly rootSpanStatusMessage: string
	readonly rootHttpMethod: string
	readonly rootHttpRoute: string
	readonly rootHttpStatusCode: string
	/**
	 * Projected HTTP attribute map (JSON string) for the root span. Carries the
	 * URL/host keys `rootHttp*` omits so `getHttpInfo` can render a client
	 * destination (`host/path`) instead of falling back to `http.client GET`.
	 */
	readonly rootSpanAttributes: string
	/** Root span's deployment environment and service.version ('' when unset). */
	readonly rootDeploymentEnv?: string
	readonly rootServiceVersion?: string
	readonly hasError: number
}

export interface TraceSummariesOpts extends TracesBaseWhereOpts {
	serviceName?: string | undefined
	spanName?: string | undefined
	hasError?: boolean | undefined
	minDurationMs?: number | undefined
	maxDurationMs?: number | undefined
	httpMethod?: string | undefined
	httpStatusCode?: string | undefined
	deploymentEnv?: string | undefined
	namespace?: string
	spanScope?: "root"
	httpRoute?: string
	limit?: number
	offset?: number
	cursor?: { timestamp: DateTime.Utc; traceId: string }
}

export interface TraceSummaryOutput {
	readonly traceId: string
	readonly startTime: DateTime.Utc
	readonly durationMs: number
	readonly rootSpanName: string
	readonly rootSpanKind: string
	readonly rootServiceName: string
	readonly statusCode: string
	readonly hasError: number
	readonly deploymentEnvironment: string
	readonly serviceNamespace: string
	readonly httpMethod: string
	readonly httpRoute: string
	readonly httpStatusCode: string
}

// The builder's own `argMin`, which keeps the value expression's type. The local
// `compileFnCall` copy that used to stand here shadowed it and dropped that,
// which is why the trace list — thirteen `argMin` columns — decoded nothing.
const argMin = CH.argMin

const REWRITTEN_HTTP_SPAN_NAMES = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])

/** Raw names `normalizedSpanNameExpr` rewrites, so they never appear as-is in `trace_list_mv`. */
const isRewrittenHttpSpanName = (name: string) =>
	Str.startsWith("http.server ")(name) || REWRITTEN_HTTP_SPAN_NAMES.has(name)

/**
 * Public trace catalog read over the root-span MV, ordered deterministically.
 *
 * Every path pages before it aggregates: grouping the window first (or collecting
 * every matching TraceId for an `IN`) grows with the org's trace volume, not the
 * page, and ran out of memory for orgs writing ~2M traces an hour.
 *
 * - Root-scoped or unfiltered: filters apply to the trace's true root
 *   (`ParentSpanId = ''`, the row the returned fields describe). The page walks
 *   `trace_list_mv` in sort-key order; filters it cannot express page over raw
 *   root spans instead.
 * - Otherwise filters match any span, through a TraceId semi-join.
 */
export function traceSummariesQuery(opts: TraceSummariesOpts) {
	const limit = opts.limit ?? 20
	const offset = opts.offset ?? 0
	const attributeFilters = [
		...(opts.attributeFilters ?? []),
		...(opts.httpMethod ? [{ key: "http.method", mode: "equals" as const, value: opts.httpMethod }] : []),
		...(opts.httpRoute ? [{ key: "http.route", mode: "equals" as const, value: opts.httpRoute }] : []),
		...(opts.httpStatusCode
			? [{ key: "http.status_code", mode: "equals" as const, value: opts.httpStatusCode }]
			: []),
	]
	const spanFilters: TracesBaseWhereOpts = {
		serviceName: opts.serviceName,
		spanName: opts.spanName,
		statusCode: opts.statusCode,
		errorsOnly: opts.hasError,
		environments: opts.environments ?? (opts.deploymentEnv ? [opts.deploymentEnv] : undefined),
		namespaces: opts.namespaces ?? (opts.namespace ? [opts.namespace] : undefined),
		minDurationMs: opts.minDurationMs,
		maxDurationMs: opts.maxDurationMs,
		attributeFilters,
		resourceAttributeFilters: opts.resourceAttributeFilters,
		matchModes: opts.matchModes,
	}
	// Match modes only shape the filters, so they never count as one.
	const hasSpanFilters = Arr.some(Rec.toEntries<string, unknown>({ ...spanFilters }), ([key, value]) =>
		key === "matchModes" ? false : Arr.isArray(value) ? value.length > 0 : value !== undefined,
	)
	// Keyset over (second, TraceId): the MV stores whole seconds, and the cursor is a page's last `startTime`.
	const afterCursor = (ts: CH.Expr<DateTime.Utc>, traceId: CH.Expr<string>) =>
		opts.cursor
			? ts
					.lt(opts.cursor.timestamp)
					.or(ts.eq(opts.cursor.timestamp).and(traceId.lt(opts.cursor.traceId)))
			: undefined

	// The MV stores display span names, which equal the raw name except for HTTP server spans
	// (`http.server GET` -> `GET /route`). `span_name` matches either, so a raw HTTP spelling,
	// or a substring of one, has to page over raw spans.
	const spanName = spanFilters.spanName
	const pagesOverMv =
		canUseTraceListMvStage1(spanFilters) &&
		(spanName === undefined ||
			(opts.matchModes?.spanName !== "contains" && !isRewrittenHttpSpanName(spanName)))
	const page =
		opts.spanScope === "root" || !hasSpanFilters
			? pagesOverMv
				? from(Datasources.traceListMv)
						.select(($) => ({ ts: $.Timestamp, traceId: $.TraceId }))
						.where(($) => [
							...traceListMvWhereConditions($, spanFilters),
							afterCursor($.Timestamp, $.TraceId),
						])
						.orderBy(["ts", "desc"], ["traceId", "desc"])
						.limit(Num.sum(limit, offset))
				: from(Datasources.traces)
						.select(($) => ({ ts: CH.toDateTime($.Timestamp), traceId: $.TraceId }))
						.where(($) => [
							...tracesBaseWhereConditions($, spanFilters),
							$.ParentSpanId.eq(""),
							afterCursor(CH.toDateTime($.Timestamp), $.TraceId),
						])
						.orderBy(["ts", "desc"], ["traceId", "desc"])
						.limit(Num.sum(limit, offset))
			: undefined
	const matchingTraceIds =
		page === undefined
			? from(Datasources.traces)
					.select(($) => ({ traceId: $.TraceId }))
					.where(($) => tracesBaseWhereConditions($, spanFilters))
					.groupBy("traceId")
			: undefined

	return from(Datasources.traceListMv)
		.select(($) => ({
			traceId: $.TraceId,
			startTime: CH.min_($.Timestamp),
			durationMs: argMin($.Duration, $.Timestamp).div(1000000),
			rootSpanName: argMin($.SpanName, $.Timestamp),
			rootSpanKind: argMin($.SpanKind, $.Timestamp),
			rootServiceName: argMin($.ServiceName, $.Timestamp),
			statusCode: argMin($.StatusCode, $.Timestamp),
			hasError: CH.max_($.HasError),
			deploymentEnvironment: argMin($.DeploymentEnv, $.Timestamp),
			serviceNamespace: argMin($.ServiceNamespace, $.Timestamp),
			httpMethod: argMin($.HttpMethod, $.Timestamp),
			httpRoute: argMin($.HttpRoute, $.Timestamp),
			httpStatusCode: argMin($.HttpStatusCode, $.Timestamp),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			// The (Timestamp, TraceId) tuple is the MV's sort key after OrgId, so the page is an index seek.
			page
				? subqueryCond(page, (sql) => `(Timestamp, TraceId) IN (SELECT ts, traceId FROM (${sql}))`)
				: undefined,
			matchingTraceIds ? subqueryCond(matchingTraceIds, (sql) => `TraceId IN (${sql})`) : undefined,
			matchingTraceIds ? afterCursor($.Timestamp, $.TraceId) : undefined,
		])
		.groupBy("traceId")
		.orderBy(["startTime", "desc"], ["traceId", "desc"])
		.limit(limit)
		.offset(offset)
		.format("JSON")
}

/**
 * Two-stage root-trace list query. Same OOM avoidance as `tracesListQuery`:
 * the `traces` sort key is `(OrgId, ServiceName, SpanName, toDateTime(Timestamp))`,
 * so `ORDER BY Timestamp DESC` can't read-in-order. The single-stage form
 * materializes `SpanAttributes['http.method']` / `['http.route']` /
 * `['http.status_code']` Map lookups for every matching span before `LIMIT`
 * discards them.
 *
 * Stage 1 scans only `Timestamp` under the same WHERE (including `rootOnly`)
 * to find the (limit+offset)-th newest cutoff. Stage 2 reads the heavy
 * Map-lookup columns only for rows at/after the cutoff.
 */
export function tracesRootListQuery(opts: TracesRootListOpts) {
	const limit = opts.limit ?? 25
	const offset = opts.offset ?? 0

	const cursor = opts.cursor

	const baseWhere = (
		$: ColumnAccessor<typeof Datasources.traces.columns>,
	): Array<CH.Condition | undefined> => [
		...buildWhereConditions($, { ...opts, rootOnly: true }),
		CH.when(cursor, (v: DateTime.Utc | CH.Expr<DateTime.Utc>) => $.Timestamp.lt(v)),
		CH.when(opts.traceId, (v: string) => $.TraceId.eq(v)),
		CH.when(opts.traceId, (v: string) => inTraces((id) => id.eq(v), paramTraceWindow())),
	]

	// Any-span predicates: the page is found first, over narrow columns, so each predicate's
	// trace set is built once. Its `(ServiceName, bucket, TraceId)` keys then seek the sort key.
	const anySpanFilters = opts.anySpanFilters ?? []
	const pageKeys = from(Datasources.traces)
		.select(($) => ({
			service: $.ServiceName,
			bucket: CH.compileTypedFnCall(Datasources.TRACE_BUCKET_FN, T.dateTime.schema, $.Timestamp),
			traceId: $.TraceId,
			spanId: $.SpanId,
			ts: $.Timestamp,
		}))
		.where(($) => [...baseWhere($), ...anySpanConditions(anySpanFilters, opts.attributeIndexMode)])
		// Span id last: two entry spans of one trace can share a timestamp, and a page must not split them at random.
		.orderBy(["ts", "desc"], ["traceId", "desc"], ["spanId", "desc"])
		.limit(limit)
	const page = anySpanFilters.length > 0 ? (offset > 0 ? pageKeys.offset(offset) : pageKeys) : undefined

	// Stage 1: cheap scan — only `Timestamp` is read, sharing the same WHERE
	// (rootOnly included) as the outer heavy query.
	const cutoffInner = from(Datasources.traces)
		.select(($) => ({ ts: $.Timestamp }))
		.where(baseWhere)
		.orderBy(["ts", "desc"])
		.limit(Num.sum(limit, offset))
	const cutoff = subqueryExpr(
		cutoffInner,
		T.nullable(T.dateTime64),
		(sql) => `(SELECT minOrNull(ts) FROM (${sql}))`,
	)

	// Stage 2: heavy SpanAttributes lookups read only for rows at/after the cutoff.
	let q = from(Datasources.traces)
		.select(($) => ({
			traceId: $.TraceId,
			startTime: $.Timestamp,
			endTime: $.Timestamp,
			durationMicros: CH.intDiv($.Duration, 1000),
			spanCount: CH.toUInt64(CH.lit(1)),
			services: CH.arrayOf($.ServiceName),
			rootSpanId: $.SpanId,
			rootSpanName: $.SpanName,
			rootSpanKind: $.SpanKind,
			rootSpanStatusCode: $.StatusCode,
			rootSpanStatusMessage: $.StatusMessage,
			rootHttpMethod: httpRequestMethodExpr($.SpanAttributes),
			rootHttpRoute: $.SpanAttributes.get("http.route"),
			rootHttpStatusCode: httpResponseStatusCodeExpr($.SpanAttributes),
			rootSpanAttributes: CH.toJSONString(buildProjectedMapExpr(ROOT_SPAN_ATTR_KEYS, "SpanAttributes")),
			rootDeploymentEnv: deploymentEnvExpr($.ResourceAttributes),
			rootServiceVersion: $.ResourceAttributes.get("service.version"),
			hasError: CH.if_($.StatusCode.eq("Error"), CH.lit(1), CH.lit(0)),
		}))
		.where(($) =>
			page === undefined
				? [...baseWhere($), $.Timestamp.gte(cutoff)]
				: [
						...tracesBaseWhereConditions($, {}),
						subqueryCond(
							page,
							(sql) =>
								`(traces.ServiceName, ${Datasources.TRACE_BUCKET_FN}(traces.Timestamp), traces.TraceId, traces.SpanId) IN (SELECT service, bucket, traceId, spanId FROM (${sql}))`,
						),
					],
		)
		.orderBy(["startTime", "desc"])
		.limit(limit)
		.format("JSON")

	// The page of an any-span search already carries the offset.
	if (offset > 0 && page === undefined) {
		q = q.offset(offset)
	}

	return q
}

/** Each any-span predicate is one more pass over the window's spans, so they are few. */
export const MAX_ANY_SPAN_FILTERS = 4

// Modes whose predicate has no index prefilter of its own.
const UNINDEXED_MODES: ReadonlyArray<AttributeFilter["mode"]> = ["contains", "in", "gt", "gte", "lt", "lte"]

const mapOf = (entry: AnySpanFilter) => (entry.scope === "resource" ? "ResourceAttributes" : "SpanAttributes")

/** Kind and status are column compares: no attribute index can find their spans. */
const readsSpanField = (entry: AnySpanFilter) =>
	entry.scope === "span" && Option.isSome(spanFieldOf(entry.filter.key))

/**
 * The spans one any-span predicate matches, in its positive form. A mode without an index
 * prefilter is AND-ed with `exists`, whose key candidate prunes granules for it.
 */
function anySpanMatch(entry: AnySpanFilter, indexMode: AttributeIndexMode | undefined): CH.Condition {
	const positive = Struct.omit(entry.filter, ["negated"])
	const exact = buildAttrFilterCondition(positive, mapOf(entry), indexMode)
	return positive.or === undefined && Arr.contains(UNINDEXED_MODES, positive.mode) && !readsSpanField(entry)
		? buildAttrFilterCondition({ key: positive.key, mode: "exists" }, mapOf(entry), indexMode).and(exact)
		: exact
}

/**
 * The traces with a span the predicate matches, among `within`'s traces when given. Spans are
 * read over the window padded by an hour each side, as they can start before or after the entry span.
 */
function anySpanTraces(
	entry: AnySpanFilter,
	indexMode: AttributeIndexMode | undefined,
	within?: AnySpanFilter,
): CHQuery<ColumnDefs, { readonly traceId: string }> {
	return from(Datasources.traces)
		.select(($) => ({ traceId: $.TraceId }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(paddedTraceWindow.start),
			$.Timestamp.lte(paddedTraceWindow.end),
			anySpanMatch(entry, indexMode),
			within === undefined
				? undefined
				: subqueryCond(anySpanTraces(within, indexMode), (sql) => `TraceId IN (${sql})`),
		])
}

/**
 * One `TraceId [NOT] IN` per predicate. A kind or status compare has no index and a negated
 * predicate's set can hold most traces, so both are matched only among the traces of a positive
 * attribute predicate, an exact one first, when there is one: same result, a set no larger.
 */
function anySpanConditions(
	filters: ReadonlyArray<AnySpanFilter>,
	indexMode: AttributeIndexMode | undefined,
): ReadonlyArray<CH.Condition> {
	const selective = Arr.filter(
		filters,
		(entry) => entry.filter.negated !== true && entry.filter.or === undefined && !readsSpanField(entry),
	)
	const narrowing = Option.orElse(
		Arr.findFirst(selective, (entry) => entry.filter.mode === "equals" || entry.filter.mode === "has"),
		() => Arr.head(selective),
	)
	return Arr.map(filters, (entry) => {
		const negated = entry.filter.negated === true
		const within = negated || readsSpanField(entry) ? Option.getOrUndefined(narrowing) : undefined
		return subqueryCond(
			anySpanTraces(entry, indexMode, within),
			(sql) => `TraceId ${negated ? "NOT IN" : "IN"} (${sql})`,
		)
	})
}

export interface TraceListOpts extends TracesQueryOpts {
	limit?: number
	offset?: number | undefined
	/**
	 * Keyset pagination cursor — the previous page's last row (`startTime`,
	 * `traceId`). Composite because root timestamps are not unique: a bare
	 * `Timestamp < cursor` silently drops every trace sharing the boundary
	 * timestamp. Strictly preferred over `offset` for deep pagination.
	 * Only valid with the default `timestamp` sort, and ignored by the index-paged
	 * list (`traceListReadsIndex`), which pages by `offset`: its order key has
	 * nanoseconds a `DateTime.Utc` cursor cannot carry.
	 */
	cursor?: { timestamp: DateTime.Utc; traceId: string } | undefined
	/**
	 * `durationMs` sorts by the ROOT span's own duration, not the trace's
	 * wall-clock extent — the wall clock only exists after stage 2 aggregates,
	 * while pagination must be decided in stage 1 over `traces`. For a root the
	 * two agree except when a child outlives its parent.
	 */
	sortBy?: TraceListSortKey | undefined
	sortDir?: TracesListSortDir | undefined
	/**
	 * Which traces to list by whether their root span is stored. `stored` (the default) is the
	 * roots-only list; `missing` lists traces with no stored root, `any` lists both. Anything
	 * but the default pages over `trace_index` (see `traceListReadsIndex`).
	 */
	root?: TraceListRoot | undefined
	/** Only traces with at least / at most this many spans. Pages over `trace_index`. */
	minSpanCount?: number | undefined
	maxSpanCount?: number | undefined
}

export type TraceListRoot = "stored" | "missing" | "any"
/** `spanCount` sorts by the trace's span count and pages over `trace_index`. */
export type TraceListSortKey = TracesListSortKey | "spanCount"

/**
 * Whether `traceListQuery` pages over `trace_index` instead of root spans. The index is sorted
 * by trace id, not time, so this page groups every index row of the padded window: it costs
 * more than the default list and grows with the window, which is why it is opt-in.
 */
export function traceListReadsIndex(opts: TraceListOpts): boolean {
	return (
		(opts.root !== undefined && opts.root !== "stored") ||
		opts.minSpanCount != null ||
		opts.maxSpanCount != null ||
		opts.sortBy === "spanCount"
	)
}

const hasValues = (values: ReadonlyArray<unknown> | undefined) => values !== undefined && values.length > 0

/**
 * The filters of `opts` an index-paged list of `missing` or `any` traces cannot apply: they
 * describe the root span, and a rootless trace has none. Service filters are not listed, they
 * match any span of the trace there. Empty when every filter applies.
 */
export function traceListRootOnlyFilters(opts: TraceListOpts): ReadonlyArray<string> {
	if (!traceListReadsIndex(opts) || opts.root === undefined || opts.root === "stored") return []
	const named: ReadonlyArray<readonly [string, boolean]> = [
		["spanName", opts.spanName !== undefined || hasValues(opts.spanNames)],
		["excludedSpanNames", hasValues(opts.excludedSpanNames)],
		["statusCode", opts.statusCode !== undefined],
		["errorsOnly", opts.errorsOnly === true],
		["minDurationMs", opts.minDurationMs != null],
		["maxDurationMs", opts.maxDurationMs != null],
		["environments", hasValues(opts.environments)],
		["excludedEnvironments", hasValues(opts.excludedEnvironments)],
		["namespaces", hasValues(opts.namespaces)],
		["excludedNamespaces", hasValues(opts.excludedNamespaces)],
		["commitShas", hasValues(opts.commitShas)],
		["excludedCommitShas", hasValues(opts.excludedCommitShas)],
		["attributeFilters", hasValues(opts.attributeFilters)],
		["resourceAttributeFilters", hasValues(opts.resourceAttributeFilters)],
	]
	return Arr.map(
		Arr.filter(named, ([, set]) => set),
		([name]) => name,
	)
}

export interface TraceListOutput {
	readonly traceId: string
	/**
	 * Root span timestamp, the keyset cursor field paired with `traceId`. On the index-paged
	 * list it is the first stored span's start, which is what that page orders by.
	 */
	readonly startTime: DateTime.Utc
	/** `startTime` truncated to the second: the page order on the `trace_list_mv` path. */
	readonly startSecond: DateTime.Utc
	/** When the last span finished, so `endTime - startTime` is the duration below. */
	readonly endTime: DateTime.Utc
	/** Wall-clock extent of the whole trace, not the root span's own duration. */
	readonly durationMicros: number
	/** The root span's own duration — the `durationMs` sort key (see `TraceListOpts.sortBy`). */
	readonly rootDurationMicros: number
	/** Every span in the trace, not just the ones matching the filters. */
	readonly spanCount: number
	/** Root service first, remaining participants sorted. */
	readonly services: readonly string[]
	readonly rootSpanName: string
	readonly rootSpanKind: string
	readonly rootSpanStatusCode: string
	readonly rootHttpMethod: string
	readonly rootHttpRoute: string
	readonly rootHttpStatusCode: string
	/** Projected HTTP attribute map (JSON string) for the root span — see `ROOT_SPAN_ATTR_KEYS`. */
	readonly rootSpanAttributes: string
	readonly hasError: number
	/** 1 when no root span is stored: the `root*` fields then describe the earliest span. */
	readonly rootless: number
}

// `arraySort` / `arrayPushFront` / `arrayDistinct` come from the builder now:
// they preserve their argument's element type, and the local copies here (plain
// `compileFnCall`) did not, which cost every query selecting one its row schema.

const fromUnixTimestamp64Nano = (nanos: CH.Expr<number>): CH.Expr<DateTime.Utc> =>
	CH.compileTypedFnCall("fromUnixTimestamp64Nano", T.dateTime64.schema, nanos)

const subtractHours = <Q>(d: CH.Expr<DateTime.Utc, Q>, hours: CH.Expr<number>) =>
	CH.compileTypedFnCall("subtractHours", T.dateTime.schema, d, hours)

const addHours = <Q>(d: CH.Expr<DateTime.Utc, Q>, hours: CH.Expr<number>) =>
	CH.compileTypedFnCall("addHours", T.dateTime.schema, d, hours)

/** How far outside the list window a trace's other spans are read, each side. */
export const TRACE_WINDOW_PAD_HOURS = 1

/** The list window padded ±1h: a trace's children can start before or outlive its root. */
const paddedTraceWindow = {
	start: subtractHours(CH.toDateTime(utcSecondsParam("startTime")), CH.lit(TRACE_WINDOW_PAD_HOURS)),
	end: addHours(CH.toDateTime(utcSecondsParam("endTime")), CH.lit(TRACE_WINDOW_PAD_HOURS)),
}

/**
 * Attribute-filter keys the trace-list MV pre-extracts into columns. The MV
 * coalesces both semconv spellings at write time, so either key lands on the
 * same column.
 */
const TRACE_LIST_MV_ATTR_COLUMNS = new Map<
	string,
	"HttpMethod" | "HttpStatusCode" | "SpanKind" | "StatusCode"
>([
	["http.method", "HttpMethod"],
	["http.request.method", "HttpMethod"],
	["http.status_code", "HttpStatusCode"],
	["http.response.status_code", "HttpStatusCode"],
	// The root span's own kind and status; `status.message` is not in the MV.
	["span.kind", "SpanKind"],
	["status.code", "StatusCode"],
])

/**
 * Whether `traceListQuery`'s paging stage can run over `trace_list_mv` instead
 * of raw `traces`. The MV's sort key is `(OrgId, Timestamp, TraceId)`, so
 * "newest N roots" is a read-in-order index walk instead of a full window scan
 * — the raw table's `(OrgId, ServiceName, SpanName, Timestamp)` key cannot
 * serve a time-ordered scan without reading the whole window.
 *
 * The MV stores roots only (exactly this query's population) but has no
 * attribute maps: only HTTP method/status filters that map onto its
 * pre-extracted columns are expressible; anything else falls back to raw.
 */
export function canUseTraceListMvStage1(opts: TraceListOpts): boolean {
	if (opts.resourceAttributeFilters !== undefined && opts.resourceAttributeFilters.length > 0) return false
	if (opts.commitShas !== undefined && opts.commitShas.length > 0) return false
	for (const af of opts.attributeFilters ?? []) {
		if (af.or !== undefined && af.or.length > 0) return false
		if (!TRACE_LIST_MV_ATTR_COLUMNS.has(af.key)) return false
		const expressible =
			(af.mode === "equals" && af.value !== undefined) ||
			(af.mode === "in" && af.values !== undefined && af.values.length > 0)
		if (!expressible) return false
	}
	return true
}

/**
 * `tracesBaseWhereConditions` re-expressed over the MV's pre-extracted columns.
 * `SpanName` here is already the display spelling the facet sidebar shows
 * (the MV normalizes `http.server GET` → `GET /route` at write time), so a
 * facet click matches without the raw-or-display OR the base builder needs.
 */
function traceListMvWhereConditions(
	$: ColumnAccessor<typeof Datasources.traceListMv.columns>,
	opts: TraceListOpts,
): Array<CH.Condition | undefined> {
	const mm = opts.matchModes
	const services = inclusionValues(opts.serviceName, opts.serviceNames)
	const spanNames = inclusionValues(opts.spanName, opts.spanNames)
	const conditions: Array<CH.Condition | undefined> = [
		$.OrgId.eq(orgIdParam),
		$.Timestamp.gte(utcSecondsParam("startTime")),
		$.Timestamp.lte(utcSecondsParam("endTime")),
		CH.when(services, (v: readonly string[]) =>
			matchOrIn($.ServiceName, v, mm?.serviceName === "contains"),
		),
		CH.when(spanNames, (v: readonly string[]) => matchOrIn($.SpanName, v, mm?.spanName === "contains")),
		CH.when(opts.statusCode, (v: string) => $.StatusCode.eq(v)),
		errorsOnlyCondition($.StatusCode, opts.errorsOnly),
	]

	if (opts.minDurationMs != null) {
		conditions.push($.Duration.gte(Num.multiply(opts.minDurationMs, 1000000)))
	}
	if (opts.maxDurationMs != null) {
		conditions.push($.Duration.lte(Num.multiply(opts.maxDurationMs, 1000000)))
	}
	if (opts.environments !== undefined && opts.environments.length > 0) {
		conditions.push(
			matchOrIn(
				$.DeploymentEnv,
				opts.environments,
				mm?.deploymentEnv === "contains" && opts.environments.length === 1,
			),
		)
	}
	if (opts.namespaces !== undefined && opts.namespaces.length > 0) {
		conditions.push(
			matchOrIn(
				$.ServiceNamespace,
				opts.namespaces,
				mm?.serviceNamespace === "contains" && opts.namespaces.length === 1,
			),
		)
	}
	for (const typed of opts.attributeFilters ?? []) {
		const af = storedSpanFilter(typed)
		const column = TRACE_LIST_MV_ATTR_COLUMNS.get(af.key)
		if (!column) continue // unreachable behind canUseTraceListMvStage1
		const col = $[column]
		if (af.mode === "equals" && af.value !== undefined) {
			conditions.push(af.negated ? col.neq(af.value) : col.eq(af.value))
		} else if (af.mode === "in" && af.values !== undefined && af.values.length > 0) {
			const inCond = CH.inList(col, af.values)
			conditions.push(af.negated ? CH.not(inCond) : inCond)
		}
	}
	if (opts.excludedServiceNames !== undefined && opts.excludedServiceNames.length > 0) {
		conditions.push(CH.notInList($.ServiceName, opts.excludedServiceNames))
	}
	if (opts.excludedSpanNames !== undefined && opts.excludedSpanNames.length > 0) {
		conditions.push(CH.notInList($.SpanName, opts.excludedSpanNames))
	}
	if (opts.excludedEnvironments !== undefined && opts.excludedEnvironments.length > 0) {
		conditions.push(CH.notInList($.DeploymentEnv, opts.excludedEnvironments))
	}
	if (opts.excludedNamespaces !== undefined && opts.excludedNamespaces.length > 0) {
		conditions.push(CH.notInList($.ServiceNamespace, opts.excludedNamespaces))
	}

	return conditions
}

/**
 * Two-stage **trace**-level list: exactly one row per TraceId, carrying the real
 * span count, every participating service, and the trace's wall-clock duration.
 *
 * Distinct from `tracesRootListQuery`, which lists *entry-point spans*
 * (`SpanKind IN ('Server','Consumer') OR ParentSpanId = ''`). A trace crossing N
 * services has N entry points, so that query emits N rows for it — correct for a
 * span list, wrong for anything whose columns say "Trace" and "Spans".
 *
 * Stage 1 pages over true roots (`ParentSpanId = ''`, one per trace by
 * construction) in `traces`, reading only TraceId + Timestamp under the caller's
 * filters — so filtering, ordering and the cursor stay root-scoped, matching the
 * `trace_list_mv`-backed sidebar facets. Stage 2 aggregates that page's traces in
 * `traces`, seeked through `trace_index`; the heavy SpanAttributes lookups are
 * materialized only there, for at most one page of traces.
 *
 * Stage 2 is bounded by the requested window padded by ±1h, not the exact
 * window: a trace's children can outlive it, and clipping them exactly would
 * undercount `spanCount` at the window edge. The pad has to exist at all
 * because an unbounded stage 2 defeats partition pruning — the PK analysis
 * touches every retained partition and times out on prod-sized retention.
 */
export function traceListQuery(opts: TraceListOpts) {
	const limit = opts.limit ?? 25
	const offset = opts.offset ?? 0
	const cursor = opts.cursor
	const sortBy = opts.sortBy ?? "timestamp"
	const sortDir = opts.sortDir ?? "desc"

	// The root spans the filters select, over `trace_list_mv` when it can express them.
	// One function per table rather than a `let` widened to `CHQuery<any, any, any>`:
	// both read the same three columns, and inferring their union keeps the splices typed.
	const pagesOverMv = canUseTraceListMvStage1(opts)
	const mvRoots = (at: TraceListOpts["cursor"]) =>
		// `trace_list_mv` is sorted `(OrgId, Timestamp, TraceId)`, so this pages
		// read-in-order instead of scanning the window. Its Timestamp is
		// second-granularity (`toDateTime`): the column's codec floors the
		// stage-2 `startTime` cursor to the second, and the `(ts, traceId)` tuple
		// ordering is what keeps pages disjoint despite the truncation ties.
		from(Datasources.traceListMv)
			.select(($) => ({ traceId: $.TraceId, ts: $.Timestamp, d: $.Duration }))
			.where(($) => [
				...traceListMvWhereConditions($, opts),
				at
					? $.Timestamp.lt(at.timestamp).or(
							$.Timestamp.eq(at.timestamp).and($.TraceId.lt(at.traceId)),
						)
					: undefined,
			])
	const rawRoots = (at: TraceListOpts["cursor"]) =>
		from(Datasources.traces)
			.select(($) => ({ traceId: $.TraceId, ts: $.Timestamp, d: $.Duration }))
			.where(($) => [
				...buildWhereConditions($, opts),
				$.ParentSpanId.eq(""),
				at
					? $.Timestamp.lt(at.timestamp).or(
							$.Timestamp.eq(at.timestamp).and($.TraceId.lt(at.traceId)),
						)
					: undefined,
			])

	const overIndex = traceListReadsIndex(opts)
	const pageQuery = overIndex
		? traceIndexPage(opts, () =>
				subqueryCond(
					pagesOverMv ? mvRoots(undefined) : rawRoots(undefined),
					(sql) => `TraceId IN (SELECT traceId FROM (${sql}))`,
				),
			)
		: pagesOverMv
			? (() => {
					const mvBase = mvRoots(cursor)
					let page = (
						sortBy === "durationMs"
							? mvBase.orderBy(["d", sortDir], ["ts", sortDir], ["traceId", "desc"])
							: mvBase.orderBy(["ts", sortDir], ["traceId", "desc"])
					).limit(limit)
					if (offset > 0) {
						page = page.offset(offset)
					}
					return page
				})()
			: (() => {
					const pageBase = rawRoots(cursor)
					let page = (
						sortBy === "durationMs"
							? pageBase.orderBy(["d", sortDir], ["ts", sortDir], ["traceId", "desc"])
							: pageBase.orderBy(["ts", sortDir], ["traceId", "desc"])
					).limit(limit)
					if (offset > 0) {
						page = page.offset(offset)
					}
					return page
				})()

	// Lexicographic tuple ordering: true root first, earliest span as the
	// tiebreaker for the (malformed) traces that ship no root at all.
	const rootOrder = CH.untypedExpr("(if(ParentSpanId = '', 0, 1), Timestamp)")

	const aggregated = from(Datasources.traces)
		.select(($) => {
			const rootServiceName = argMin($.ServiceName, rootOrder)
			const startNanos = CH.toUnixTimestamp64Nano($.Timestamp)
			const endNanos = CH.max_(startNanos.add(CH.toInt64($.Duration)))
			// The index page orders by the first stored span, so its rows report that instant.
			const startTime = overIndex ? CH.min_($.Timestamp) : argMin($.Timestamp, rootOrder)
			return {
				traceId: $.TraceId,
				startTime,
				startSecond: CH.toDateTime(startTime),
				endTime: fromUnixTimestamp64Nano(endNanos),
				durationMicros: CH.intDiv(endNanos.sub(CH.min_(startNanos)), 1000),
				// Stage 1's duration sort key, re-derived so stage 2 can return the
				// page in the same order (the wall-clock extent above only exists
				// after this aggregation, so it cannot drive pagination).
				rootDurationMicros: CH.intDiv(argMin($.Duration, rootOrder), 1000),
				spanCount: CH.count(),
				services: CH.arrayDistinct(
					CH.arrayPushFront(CH.arraySort(CH.groupUniqArray($.ServiceName)), rootServiceName),
				),
				rootSpanName: argMin($.SpanName, rootOrder),
				rootSpanKind: argMin($.SpanKind, rootOrder),
				rootSpanStatusCode: argMin($.StatusCode, rootOrder),
				rootHttpMethod: argMin(httpRequestMethodExpr($.SpanAttributes), rootOrder),
				rootHttpRoute: argMin($.SpanAttributes.get("http.route"), rootOrder),
				rootHttpStatusCode: argMin(httpResponseStatusCodeExpr($.SpanAttributes), rootOrder),
				rootSpanAttributes: argMin(
					CH.toJSONString(buildProjectedMapExpr(ROOT_SPAN_ATTR_KEYS, "SpanAttributes")),
					rootOrder,
				),
				// Root-scoped, matching the `errorsOnly` filter stage 1 applies and
				// the sidebar's trace_list_mv error count — not "any span errored".
				hasError: CH.if_(argMin($.StatusCode, rootOrder).eq("Error"), CH.lit(1), CH.lit(0)),
				// Counted from the spans read here, so it also holds for rows the index cannot mark.
				rootless: CH.if_(CH.countIf($.ParentSpanId.eq("")).eq(0), CH.lit(1), CH.lit(0)),
			}
		})
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			// Padded, not exact: children can start slightly before their root
			// (clock skew) or outlive the window, but they cannot drift a full
			// hour — the same ±1h convention as the trace-detail partition hint
			// (`computeTraceTimeWindow`). Without any bound this scans every
			// retained partition for the PK analysis and times out on prod
			// (measured: 12h window, unbounded >10s; bounded <10s).
			$.Timestamp.gte(paddedTraceWindow.start),
			$.Timestamp.lte(paddedTraceWindow.end),
			inTraces(
				() =>
					subqueryCond(pageQuery, (sql) => `trace_index.TraceId IN (SELECT traceId FROM (${sql}))`),
				paddedTraceWindow,
			),
		])
		.groupBy("traceId")

	// The page must come back in stage 1's order, or its last row is not the
	// stage-1 cut and the next cursor repeats traces. The MV pages whole seconds
	// by TraceId, so within a second this orders by TraceId, not nanoseconds.
	const startKey = pagesOverMv && !overIndex ? "startSecond" : "startTime"
	const ordered = overIndex
		? sortBy === "spanCount"
			? aggregated.orderBy(["spanCount", sortDir], ["startTime", "desc"], ["traceId", "desc"])
			: aggregated.orderBy(["startTime", sortDir], ["traceId", "desc"])
		: sortBy === "durationMs"
			? aggregated.orderBy(["rootDurationMicros", sortDir], [startKey, sortDir], ["traceId", "desc"])
			: aggregated.orderBy([startKey, sortDir], ["traceId", "desc"])
	return ordered.limit(limit).format("JSON")
}

/** Whether `opts` narrows the list by anything a root span answers. */
const hasRootFilters = (opts: TraceListOpts): boolean =>
	opts.serviceName !== undefined ||
	hasValues(opts.serviceNames) ||
	hasValues(opts.excludedServiceNames) ||
	opts.spanName !== undefined ||
	hasValues(opts.spanNames) ||
	hasValues(opts.excludedSpanNames) ||
	opts.statusCode !== undefined ||
	opts.errorsOnly === true ||
	opts.minDurationMs != null ||
	opts.maxDurationMs != null ||
	hasValues(opts.environments) ||
	hasValues(opts.excludedEnvironments) ||
	hasValues(opts.namespaces) ||
	hasValues(opts.excludedNamespaces) ||
	hasValues(opts.commitShas) ||
	hasValues(opts.excludedCommitShas) ||
	hasValues(opts.attributeFilters) ||
	hasValues(opts.resourceAttributeFilters)

/** A trace of `trace_index` has a span of one of the services `opts` names, and none it excludes. */
const indexServiceConditions = (
	$: ColumnAccessor<typeof Datasources.traceIndex.columns>,
	opts: TracesBaseWhereOpts,
): Array<CH.Condition | undefined> => [
	CH.when(inclusionValues(opts.serviceName, opts.serviceNames), (v: readonly string[]) =>
		CH.countIf(matchOrIn($.ServiceName, v, opts.matchModes?.serviceName === "contains")).gt(0),
	),
	CH.when(Arr.isReadonlyArrayNonEmpty(opts.excludedServiceNames ?? []), () =>
		CH.countIf(CH.inList($.ServiceName, opts.excludedServiceNames ?? [])).eq(0),
	),
]

/**
 * Stage 1 of `traceListQuery` over `trace_index`: one row per trace whose first stored span
 * starts in the window, carrying its span count and whether a root is stored.
 *
 * `trace_index` is sorted by trace id, so this groups every index row of the padded window
 * (bounded by the day partitions the window touches). Rows written before `SpanCount`
 * existed read 0: a trace holding one is of unknown size and rootedness, so it is skipped
 * whenever the page depends on either, and listed only by `root: "any"` in time order.
 *
 * With `root: "stored"`, `roots` keeps the traces whose root span passes the filters. Otherwise only the service
 * filters apply, to any span of the trace (see `traceListRootOnlyFilters`).
 */
function traceIndexPage<Q>(opts: TraceListOpts, roots: () => CH.Condition<Q>) {
	const root = opts.root ?? "stored"
	const sortBy = opts.sortBy ?? "timestamp"
	const sortDir = opts.sortDir ?? "desc"
	const offset = opts.offset ?? 0
	const dependsOnCounts = root !== "any" || opts.minSpanCount != null || opts.maxSpanCount != null
	const page = from(Datasources.traceIndex)
		.select(($) => ({
			traceId: $.TraceId,
			ts: CH.min_($.MinTimestamp),
			spans: CH.sum($.SpanCount),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			...traceIndexBucketBounds($.Bucket, paddedTraceWindow),
			root === "stored" && hasRootFilters(opts) ? roots() : undefined,
		])
		.groupBy("traceId")
		.having(($) => {
			const ts = CH.min_($.MinTimestamp)
			const spans = CH.sum($.SpanCount)
			return [
				ts.gte(utcSecondsParam("startTime")),
				ts.lte(utcSecondsParam("endTime")),
				dependsOnCounts || sortBy === "spanCount" ? CH.min_($.SpanCount).gt(0) : undefined,
				root === "stored" ? CH.max_($.HasRoot).eq(1) : undefined,
				root === "missing" ? CH.max_($.HasRoot).eq(0) : undefined,
				opts.minSpanCount != null ? spans.gte(opts.minSpanCount) : undefined,
				opts.maxSpanCount != null ? spans.lte(opts.maxSpanCount) : undefined,
				...(root === "stored" ? [] : indexServiceConditions($, opts)),
			]
		})
	const ordered = (
		sortBy === "spanCount"
			? page.orderBy(["spans", sortDir], ["ts", "desc"], ["traceId", "desc"])
			: page.orderBy(["ts", sortDir], ["traceId", "desc"])
	).limit(opts.limit ?? 25)
	return offset > 0 ? ordered.offset(offset) : ordered
}

export interface TraceServicesByTraceIdsOpts {
	readonly traceIds: readonly string[]
}

export interface TraceServicesByTraceIdsOutput {
	readonly traceId: string
	/** True root first when present, then the remaining observed services sorted. */
	readonly services: readonly string[]
}

/**
 * Batch-load the services touched by one already-paged set of traces.
 *
 * `service_map_spans` is the light projection of the dependency-bearing kinds
 * (Client/Producer/Server/Consumer), sorted by the same 5-minute bucket as
 * `traces`, so the page's ids are seeked through `trace_index`. The caller
 * passes the page's own time span; it is padded ±1h as in `traceListQuery`.
 *
 * The list mapper always preserves its row service as a fallback, covering
 * Internal/unset single-service roots and MV propagation lag.
 */
export function traceServicesByTraceIdsQuery(opts: TraceServicesByTraceIdsOpts) {
	return from(Datasources.serviceMapSpans)
		.select(($) => {
			const rootOrder = CH.untypedExpr("(if(ParentSpanId = '', 0, 1), Timestamp)")
			const rootServiceName = argMin($.ServiceName, rootOrder)
			return {
				traceId: $.TraceId,
				services: CH.arrayDistinct(
					CH.arrayPushFront(CH.arraySort(CH.groupUniqArray($.ServiceName)), rootServiceName),
				),
			}
		})
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			inServiceMapSpans((id) => id.in_(...opts.traceIds), paddedTraceWindow),
			$.Timestamp.gte(paddedTraceWindow.start),
			$.Timestamp.lte(paddedTraceWindow.end),
		])
		.groupBy("traceId")
		.limit(opts.traceIds.length)
		.format("JSON")
}

export interface TraceSpanStatsByTraceIdsOpts {
	readonly traceIds: readonly string[]
}

export interface TraceSpanStatsByTraceIdsOutput {
	readonly traceId: string
	/** Every span in the trace, as `traceListQuery` counts them. */
	readonly spanCount: number
	/** True root first when present, then the remaining services sorted. */
	readonly services: readonly string[]
}

/**
 * Span count and services for one already-paged set of traces, for lists whose
 * page query reads the roots-only `trace_list_mv` and so cannot count spans.
 * The page's ids are seeked through `trace_index`; the window is padded ±1h as
 * in `traceListQuery`.
 */
export function traceSpanStatsByTraceIdsQuery(opts: TraceSpanStatsByTraceIdsOpts) {
	return from(Datasources.traces)
		.select(($) => {
			const rootOrder = CH.untypedExpr("(if(ParentSpanId = '', 0, 1), Timestamp)")
			const rootServiceName = argMin($.ServiceName, rootOrder)
			return {
				traceId: $.TraceId,
				spanCount: CH.count(),
				services: CH.arrayDistinct(
					CH.arrayPushFront(CH.arraySort(CH.groupUniqArray($.ServiceName)), rootServiceName),
				),
			}
		})
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			inTraces((id) => id.in_(...opts.traceIds), paddedTraceWindow),
			$.Timestamp.gte(paddedTraceWindow.start),
			$.Timestamp.lte(paddedTraceWindow.end),
		])
		.groupBy("traceId")
		.limit(opts.traceIds.length)
		.format("JSON")
}

export type TraceRootState = "stored" | "missing" | "unknown"

export interface TraceRootFacetOpts extends Pick<
	TracesBaseWhereOpts,
	"serviceName" | "serviceNames" | "excludedServiceNames" | "matchModes"
> {}

export interface TraceRootFacetOutput {
	readonly name: TraceRootState
	readonly count: number
}

/**
 * How many traces of the window have a stored root span, how many have none, and how many
 * cannot be told: `unknown` counts traces holding an index row written before `SpanCount` and
 * `HasRoot` existed. A trace is counted once, in the window its first stored span starts in,
 * so `stored` and `missing` never overlap. Groups `trace_index` like the index-paged list.
 */
export function traceRootFacetQuery(opts: TraceRootFacetOpts) {
	const perTrace = from(Datasources.traceIndex)
		.select(($) => ({
			traceId: $.TraceId,
			root: CH.multiIf(
				[
					[CH.min_($.SpanCount).eq(0), CH.lit("unknown")],
					[CH.max_($.HasRoot).eq(1), CH.lit("stored")],
				],
				CH.lit("missing"),
			),
		}))
		.where(($) => [$.OrgId.eq(orgIdParam), ...traceIndexBucketBounds($.Bucket, paddedTraceWindow)])
		.groupBy("traceId")
		.having(($) => [
			CH.min_($.MinTimestamp).gte(utcSecondsParam("startTime")),
			CH.min_($.MinTimestamp).lte(utcSecondsParam("endTime")),
			...indexServiceConditions($, opts),
		])
	return T.fromQuery(perTrace, "trace_roots")
		.select(($) => ({ name: $.root, count: CH.count() }))
		.groupBy("name")
		.orderBy(["count", "desc"], ["name", "asc"])
		.format("JSON")
}

export interface SpanLinkedFromOpts {
	/** The trace the links point at. */
	readonly traceId: string
	/** Only links that point at this span of it. */
	readonly spanId?: string | undefined
	readonly limit?: number | undefined
}

/** A span that carries a link to the asked trace: the reverse of a span's own `links`. */
export interface SpanLinkedFromOutput {
	readonly traceId: string
	readonly spanId: string
	readonly serviceName: string
	readonly spanName: string
	readonly spanKind: string
	readonly timestamp: DateTime.Utc
	/** The span of the asked trace the link points at; empty when the link names none. */
	readonly linkedSpanId: string
}

/**
 * The spans whose links point at a trace (optionally one span of it), newest first. Reads
 * `span_links`, sorted `(OrgId, LinkedTraceId, LinkedSpanId, Timestamp)`, so it seeks instead
 * of scanning link arrays. `startTime`/`endTime` bound the linking span's start, not the
 * linked trace's.
 */
export function spanLinkedFromQuery(opts: SpanLinkedFromOpts) {
	return from(Datasources.spanLinks)
		.select(($) => ({
			traceId: $.TraceId,
			spanId: $.SpanId,
			serviceName: $.ServiceName,
			spanName: $.SpanName,
			spanKind: $.SpanKind,
			timestamp: $.Timestamp,
			linkedSpanId: $.LinkedSpanId,
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.LinkedTraceId.eq(opts.traceId),
			CH.when(opts.spanId, (spanId: string) => $.LinkedSpanId.eq(spanId)),
			$.Timestamp.gte(T.param.dateTime("startTime")),
			$.Timestamp.lte(T.param.dateTime("endTime")),
		])
		.orderBy(["timestamp", "desc"], ["traceId", "asc"], ["spanId", "asc"])
		.limit(opts.limit ?? 50)
		.format("JSON")
}
