// Typed Service Map Queries
//
// `*Query` exports return a `CHQuery` for the caller to compile; `*SQL` exports
// compile it themselves and attach a row schema. Both go through the DSL, so
// every query's tenant scope is derived from its predicates rather than
// asserted — see `serviceMapEdgeJoinQuery` for why that distinction earned its
// own paragraph.

import { SERVICE_EDGE_ROW_LIMIT } from "@maple/domain/query-engine"
import { finiteOrZero } from "./format"
import { utcHourCeil, utcHourFloor } from "./query-helpers"
import {
	canonicalDbSystem,
	canonicalDbSystemSql,
	DB_QUERY_KEY_LAZY_SQL,
	DB_QUERY_KEY_SQL,
	DB_QUERY_LABEL_SQL,
	DB_STATEMENT_SQL,
	DB_SYSTEM_ATTR_SQL,
	HYPERDRIVE_DB_NAMESPACE,
	OPAQUE_DB_NAMESPACE_RE,
	presentableStatementSql,
} from "@maple/domain/tinybird/db-query-shape-sql"
import {
	canonicalRpcSystemSql,
	EXTERNAL_TARGET_NAME_SQL,
	EXTERNAL_TARGET_PRESENT_SQL,
	EXTERNAL_TARGET_SYSTEM_SQL,
	EXTERNAL_TARGET_TYPE_SQL,
} from "@maple/domain/tinybird/external-edge-sql"
import { deploymentEnvExpr } from "@maple/domain/tinybird/semconv-renames"
import { Number as Num, type DateTime, Schema, Effect, Option } from "effect"
import { utcAsWireString } from "./utc-bridge"
import { compile, type CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import { defineCondFn, defineFn } from "@maple-dev/effect-orm/clickhouse"
import * as CH from "@maple-dev/effect-orm/expr"
// From the root, not `/expr`: this overload takes a `CHQuery`, so the subquery
// keeps its params, table names and column types checked.
import { inSubquery, subqueryExpr } from "@maple-dev/effect-orm/clickhouse"
import { param } from "@maple-dev/effect-orm/clickhouse"
import { from, fromQuery, fromUnion } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { type StringMap, orgIdParam, utcSecondsParam } from "../tables"
import { unionAll } from "@maple-dev/effect-orm/clickhouse"
import { edgeCondition, hourGrain, minuteGrain, utcInteriorConditions } from "./rollup-splice"
import { CHNumber, CHNumberOrZero } from "../schema"
import { DateTimeUtcFromWarehouse } from "../../datetime"
import * as T from "@maple-dev/effect-orm/clickhouse"
import type { QueryBuilderError } from "@maple-dev/effect-orm/clickhouse"
import type { OrgId } from "@maple/domain"
import { classifyServiceIdentity, type ServiceIdentity } from "@maple/domain/service-identity"
import { UPTIME_SERVICE_NAME } from "@maple/domain/uptime"

// Local CH function declarations used by the live topology-join branch's
// sample-weighting math. Kept here (not promoted to ch/functions/) because
// they're niche and only this builder uses them; promote later if reused.
const _toFloat64 = defineFn<[CH.Expr<unknown>], number>("toFloat64", T.float64)
const _matchRegex = defineCondFn<[CH.Expr<string>, string]>("match")

/**
 * Synthetic callers kept off the service map. Uptime checks are Client spans into the
 * user's services, so without this the map grows a `maple-uptime` node and its edges.
 */
const SERVICE_MAP_EXCLUDED_SERVICES: ReadonlyArray<string> = [UPTIME_SERVICE_NAME]

/**
 * Platform proxies whose Server span is the direct parent of the next service's Server span, with
 * no Client span between. Vercel's edge request span parents the project's `Invoke Function`.
 */
const PROXY_SERVICES: ReadonlyArray<string> = ["vercel.edge-network"]

export interface ServiceDependenciesOpts {
	deploymentEnv?: string | undefined
}

const ServiceDependenciesOutputSchema = Schema.Struct({
	sourceService: Schema.String,
	targetService: Schema.String,
	callCount: CHNumber,
	errorCount: CHNumber,
	avgDurationMs: CHNumberOrZero,
	/**
	 * The window's slowest call, NOT a percentile — and unlike the database and
	 * external edges, this one has no `p95DurationMs` beside it.
	 *
	 * `service_map_edges_hourly` is filled by the scheduled rollup shipping rows
	 * through the Events API as JSON, and Tinybird rejects AggregateFunction
	 * columns in a datasource carrying JSONPaths (see `serviceMapEdgesHourlyIngest`).
	 * A t-digest is not JSON-serializable and the forwarding view cannot rebuild
	 * one from a sum and a max, so a real p95 here needs the rollup to stop going
	 * through that bridge — a larger change than migration 0022 was.
	 *
	 * It renders nowhere on the map: service nodes take their p95 from
	 * `serviceOverview`, which is a real merged tDigest. This value reaches only
	 * the MCP table and the chat renderer, both of which label it "Max Duration".
	 */
	maxDurationMs: CHNumber,
	estimatedSpanCount: CHNumber,
})

export type ServiceDependenciesOutput = typeof ServiceDependenciesOutputSchema.Type

/** The `th:` TraceState marker for a consistent-probability sampling decision. */
const SAMPLED_TRACE_STATE_RE = "th:[0-9a-f]+"

/**
 * Sample-weight expression: `1 / (1 - acceptanceProbability)` for spans carrying
 * a `th:` TraceState threshold, else `1.0` (unsampled).
 *
 * The bit math stays raw — `reinterpretAsUInt64`/`unhex`/`rightPad`/`pow`/
 * `reverse` aren't worth promoting to first-class DSL helpers for one call site.
 */
const sampleWeightExpr = (traceState: CH.Expr<string>) =>
	CH.multiIf(
		[
			[
				_matchRegex(traceState, SAMPLED_TRACE_STATE_RE),
				CH.rawExpr(
					"1.0 / greatest(1.0 - reinterpretAsUInt64(reverse(unhex(rightPad(extract(c.TraceState, 'th:([0-9a-f]+)'), 16, '0')))) / pow(2.0, 64), 0.0001)",
					T.float64,
				),
			],
		],
		CH.rawExpr("1.0", T.float64),
	)

/**
 * The parent(Client/Producer) ⋈ child(Server/Consumer) span join that every
 * service-map edge builder is a projection of.
 *
 * Returns the joined query with `p` as the main source and `c` as the joined
 * alias, before any SELECT — callers pick the output shape. Both sides filter
 * `OrgId`, so anything built on this derives `tenantScope: "single-tenant"` without the
 * outer query having to repeat the predicate.
 *
 * `parentServiceName` is pushed into the parent subquery rather than the outer
 * WHERE, so ClickHouse skips the full Client/Producer scan and shrinks the
 * join's left side to one service's outbound spans. The rollup omits it to
 * cover every service.
 */
function serviceMapEdgeJoinSource(opts: {
	rangeStart: CH.Expr<DateTime.Utc>
	rangeEnd: CH.Expr<DateTime.Utc>
	deploymentEnv?: string | undefined
	parentServiceName?: string | undefined
	/**
	 * Restrict both sides to the two PARTIAL hours at the ends of the range —
	 * the read path's live branch, complementing whatever the hourly rollup
	 * already sealed. The rollup's own caller leaves this off: it aggregates one
	 * whole hour, which has no partial ends.
	 *
	 * Applied to parent and child alike, so an edge is counted only when both
	 * spans fall in the same slice. That is already how the rollup defines an
	 * hourly edge, so the live branch and the sealed buckets agree.
	 */
	edgeHoursOnly?: boolean
}) {
	const envFilter = (deploymentEnv: CH.Expr<string>) =>
		opts.deploymentEnv ? deploymentEnv.eq(opts.deploymentEnv) : undefined
	const edgeOnly = opts.edgeHoursOnly ? edgeCondition("Timestamp") : undefined

	const parentSpans = from(Datasources.serviceMapSpans)
		.select(($) => ({
			OrgId: $.OrgId,
			Timestamp: $.Timestamp,
			TraceId: $.TraceId,
			SpanId: $.SpanId,
			ServiceName: $.ServiceName,
			DeploymentEnv: $.DeploymentEnv,
		}))
		.where(($) => [
			$.SpanKind.in_("Client", "Producer").or(
				$.SpanKind.eq("Server").and(CH.inList($.ServiceName, PROXY_SERVICES)),
			),
			$.Timestamp.gte(opts.rangeStart),
			$.Timestamp.lt(opts.rangeEnd),
			$.OrgId.eq(orgIdParam),
			envFilter($.DeploymentEnv),
			edgeOnly,
			opts.parentServiceName ? $.ServiceName.eq(opts.parentServiceName) : undefined,
			// Here rather than per caller, so the rollup stops sealing these edges too.
			CH.notInList($.ServiceName, SERVICE_MAP_EXCLUDED_SERVICES),
		])

	const childSpans = from(Datasources.serviceMapChildren)
		.select(($) => ({
			TraceId: $.TraceId,
			ParentSpanId: $.ParentSpanId,
			ServiceName: $.ServiceName,
			Duration: $.Duration,
			StatusCode: $.StatusCode,
			TraceState: $.TraceState,
		}))
		.where(($) => [
			$.Timestamp.gte(opts.rangeStart),
			$.Timestamp.lt(opts.rangeEnd),
			$.OrgId.eq(orgIdParam),
			envFilter($.DeploymentEnv),
			edgeOnly,
		])

	// In a join the main subquery's columns auto-qualify with its alias
	// (`p.ServiceName`); joined columns are reached via `$.c.Column`.
	return fromQuery(parentSpans, "p").innerJoinQuery(childSpans, "c", (p, c) =>
		p.SpanId.eq(c.ParentSpanId).and(p.TraceId.eq(c.TraceId)),
	)
}

/**
 * Service-to-service edges for `[rangeStart, rangeEnd)`, projected with the
 * exact column shape of the `service_map_edges_hourly` table so the rollup can
 * `ingest` the rows unchanged.
 *
 * The downstream service name is recovered by joining each Client/Producer span
 * to its child Server/Consumer span: modern OTEL instrumentation no longer
 * emits `peer.service` (only `server.address`, a hostname), so the parent→child
 * span join is the only reliable source of the *logical* downstream service. A
 * materialized view cannot express a cross-span join, which is why
 * `service_map_edges_hourly` is filled by the scheduled
 * `ServiceMapRollupService` rather than an MV.
 *
 * `SampleRateSum` is computed inline from the child span's `th:` TraceState
 * threshold because `service_map_children` carries no `SampleRate` column.
 *
 * This used to be a SQL-string builder taking an optional `orgId` that degraded
 * to an empty filter for a backfill script — i.e. a join across every tenant's
 * spans, wrapped by both callers in `rawCompiledQuery({ tenantScope: "single-tenant" })`
 * so an omitted org id would have been positively ASSERTED as scoped and sailed
 * through the executor's gate. The org filter is now structural: it comes from
 * `param.string("orgId")` inside the join source, and the scope is derived. A
 * cross-org backfill needs its own explicitly-named entry point.
 */
export function serviceMapEdgeJoinQuery(opts: {
	rangeStart: CH.Expr<DateTime.Utc>
	rangeEnd: CH.Expr<DateTime.Utc>
	deploymentEnv?: string | undefined
	parentServiceName?: string | undefined
}) {
	return serviceMapEdgeJoinSource(opts)
		.select(($) => ({
			OrgId: $.OrgId,
			// Stays the wire string: the rollup ingests these rows unchanged.
			Hour: utcAsWireString(CH.toStartOfHour($.Timestamp)),
			SourceService: $.ServiceName,
			TargetService: $.c.ServiceName,
			DeploymentEnv: $.DeploymentEnv,
			CallCount: CH.count(),
			ErrorCount: CH.countIf($.c.StatusCode.eq("Error")),
			DurationSumMs: CH.sum($.c.Duration.div(1000000)),
			MaxDurationMs: CH.max_($.c.Duration.div(1000000)),
			SampledSpanCount: CH.countIf(_matchRegex($.c.TraceState, SAMPLED_TRACE_STATE_RE)),
			UnsampledSpanCount: CH.countIf(CH.not(_matchRegex($.c.TraceState, SAMPLED_TRACE_STATE_RE))),
			SampleRateSum: CH.sum(sampleWeightExpr($.c.TraceState)),
		}))
		.where(($) => [$.ServiceName.neq($.c.ServiceName)])
		.groupBy("OrgId", "Hour", "SourceService", "TargetService", "DeploymentEnv")
}

/**
 * Org-wide service dependencies — every edge, for the global services map.
 *
 * Same builder as the service-scoped variant with the `serviceName` filter
 * dropped; see {@link serviceDependenciesQueryBase} for the branch structure.
 */
export function serviceDependenciesSQL(
	opts: ServiceDependenciesOpts,
	params: { orgId: OrgId; startTime: string; endTime: string },
): Effect.Effect<CompiledQuery<ServiceDependenciesOutput>, QueryBuilderError> {
	return compile(
		serviceDependenciesQueryBase({ deploymentEnv: opts.deploymentEnv }),
		{
			orgId: params.orgId,
			startTime: params.startTime,
			endTime: params.endTime,
		},
		{ rowSchema: ServiceDependenciesOutputSchema },
	)
}

// The service-detail page's Dependencies tab only needs outbound edges for the
// currently-displayed service. The org-wide variant above is kept for the
// global Services map (which renders every edge). This variant pushes the
// `SourceService` filter into both branches so:
//   - the hourly branch reads only rows tagged with this service (cheap), and
//   - the live topology JOIN's left side (Client/Producer spans) shrinks to a
//     single service's outbound spans instead of every span in the org.
// Output shape matches `ServiceDependenciesOutput` so callers can reuse the
// same row-transform code.

export { SERVICE_EDGE_ROW_LIMIT }

export interface ServiceDependenciesForServiceOpts {
	serviceName: string
	deploymentEnv?: string | undefined
}

/**
 * Service dependency edges: hourly MV branch (sealed buckets) UNION ALL a live
 * topology JOIN per partial hour, re-aggregated through `fromUnion()` so the
 * outer SELECT computes properly-weighted averages across both sources.
 *
 * Omit `serviceName` for the org-wide global services map; pass it for the
 * service-detail page, which pushes the filter into both branches so the hourly
 * branch reads only rows tagged with that service and the join's left side
 * shrinks to one service's outbound spans.
 *
 * Returns a `CHQuery`; the caller passes `{orgId, startTime, endTime}` to
 * `CH.compile(q, params)`.
 *
 * ## Why the inner branches use `bucket*` aliases
 *
 * The outer SELECT's `sum(...) AS callCount` must not collide with an inner
 * `sum(CallCount) AS callCount`. ClickHouse's UNION-ALL + GROUP-BY optimizer
 * otherwise rewrites the outer as `sum(sum(CallCount))` and rejects the query
 * with "found inside another aggregate function". The disjoint alias sets are
 * load-bearing, not stylistic — `service-map.test.ts` asserts it.
 *
 * `bucketDurationSumMs` is carried separately from `bucketCallCount` so the
 * outer computes `sum(durations) / sum(calls)` rather than `avg(avgDurationMs)`
 * — averaging averages would ignore each branch's relative call count.
 *
 * Only complete interior hours come from the hourly rollup; the two partial
 * hours at the ends are read from raw spans. Both predicates come from
 * `./rollup-splice`, so the tiers tile the window exactly once by construction
 * rather than by two hand-written inequalities agreeing. A window inside a
 * single hour has an empty interior and is served entirely by the raw branch.
 */
export function serviceDependenciesQueryBase(opts: {
	serviceName?: string | undefined
	/** Edges with this service on either end; applied before the limit, unlike a caller-side filter. */
	involvingService?: string | undefined
	/** Edges into this service only, so its callers get the whole limit to themselves. */
	calledService?: string | undefined
	deploymentEnv?: string | undefined
}) {
	const involving = opts.involvingService
	const called = opts.calledService
	const envFilterMv = (deploymentEnv: CH.Expr<string>) =>
		opts.deploymentEnv ? deploymentEnv.eq(opts.deploymentEnv) : undefined

	const startDateTime = CH.toDateTime(utcSecondsParam("startTime"))
	const endDateTime = CH.toDateTime(utcSecondsParam("endTime"))

	// Hourly branch — only sealed, complete buckets inside the requested window.
	const hourlyBranch = from(Datasources.serviceMapEdgesHourly)
		.select(($) => ({
			sourceService: $.SourceService,
			targetService: $.TargetService,
			bucketCallCount: CH.sum($.CallCount),
			bucketErrorCount: CH.sum($.ErrorCount),
			bucketDurationSumMs: CH.sum($.DurationSumMs),
			bucketMaxDurationMs: CH.max_($.MaxDurationMs),
			// Historical buckets pre-date the SampleRateSum column (it was added
			// later) — fall back to CallCount for those rows so they count as
			// unsampled (degraded but safe).
			bucketEstimatedSpanCount: CH.sum(
				CH.if_($.SampleRateSum.gt(0), $.SampleRateSum, _toFloat64($.CallCount)),
			),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			opts.serviceName ? $.SourceService.eq(opts.serviceName) : undefined,
			// Hours sealed before the join source dropped them still hold these edges.
			CH.notInList($.SourceService, SERVICE_MAP_EXCLUDED_SERVICES),
			involving ? $.SourceService.eq(involving).or($.TargetService.eq(involving)) : undefined,
			called ? $.TargetService.eq(called) : undefined,
			...utcInteriorConditions($.Hour),
			envFilterMv($.DeploymentEnv),
		])
		.groupBy("sourceService", "targetService")

	// Raw topology JOIN for the two partial hours the rollup has not sealed into
	// `service_map_edges_hourly`. Shares its join source with the rollup's own
	// builder so the two stay in lockstep, then re-aggregates dropping `Hour`
	// into the `bucket*` shape.
	//
	// One branch over the whole window rather than a start-edge and an end-edge
	// branch: `edgeHoursOnly` is the exact complement of the hourly interior, so
	// a single pass covers both ends. That also runs the join once instead of
	// twice, and stops dropping the rare pair whose parent lands in the leading
	// partial hour and whose child lands in the trailing one.
	const liveJoinBranch = () =>
		serviceMapEdgeJoinSource({
			rangeStart: startDateTime,
			rangeEnd: endDateTime,
			deploymentEnv: opts.deploymentEnv,
			parentServiceName: opts.serviceName,
			edgeHoursOnly: true,
		})
			.select(($) => ({
				sourceService: $.ServiceName,
				targetService: $.c.ServiceName,
				bucketCallCount: CH.count(),
				bucketErrorCount: CH.countIf($.c.StatusCode.eq("Error")),
				bucketDurationSumMs: CH.sum($.c.Duration.div(1000000)),
				bucketMaxDurationMs: CH.max_($.c.Duration.div(1000000)),
				bucketEstimatedSpanCount: CH.sum(sampleWeightExpr($.c.TraceState)),
			}))
			.where(($) => [
				$.ServiceName.neq($.c.ServiceName),
				involving ? $.ServiceName.eq(involving).or($.c.ServiceName.eq(involving)) : undefined,
				called ? $.c.ServiceName.eq(called) : undefined,
			])
			.groupBy("sourceService", "targetService")

	// Outer wrap: re-aggregate across both branches so avg duration uses
	// branch-summed numerators/denominators (avoids averaging averages). With
	// no further joins, columns from the union are accessed bare.
	return fromUnion(unionAll(hourlyBranch, liveJoinBranch()), "edges")
		.select(($) => ({
			sourceService: $.sourceService,
			targetService: $.targetService,
			callCount: CH.sum($.bucketCallCount),
			errorCount: CH.sum($.bucketErrorCount),
			avgDurationMs: finiteOrZero(
				CH.sum($.bucketDurationSumMs).div(CH.nullIf(CH.sum($.bucketCallCount), CH.lit(0))),
			),
			maxDurationMs: CH.max_($.bucketMaxDurationMs),
			estimatedSpanCount: CH.sum($.bucketEstimatedSpanCount),
		}))
		.groupBy("sourceService", "targetService")
		.orderBy(["callCount", "desc"])
		.limit(SERVICE_EDGE_ROW_LIMIT)
		.format("JSON")
}

/**
 * Outbound dependency edges for one service — the service-detail page's
 * "Services" panel. See {@link serviceDependenciesQueryBase}.
 */
export function serviceDependenciesForServiceQuery(opts: ServiceDependenciesForServiceOpts) {
	return serviceDependenciesQueryBase(opts)
}

/** The services that call one service: its inbound edges, with the limit to themselves. */
export function serviceDependenciesCallingServiceQuery(opts: ServiceDependenciesForServiceOpts) {
	return serviceDependenciesQueryBase({
		calledService: opts.serviceName,
		deploymentEnv: opts.deploymentEnv,
	})
}

/** Inbound and outbound edges of one service, for `maple service-map -s`. */
export function serviceDependenciesInvolvingServiceQuery(opts: ServiceDependenciesForServiceOpts) {
	return serviceDependenciesQueryBase({
		involvingService: opts.serviceName,
		deploymentEnv: opts.deploymentEnv,
	})
}

// Surfaces DB calls (Client/Producer spans with `db.system.name` or `db.system`) as a separate
// dependency relation so the service map can reify databases as nodes.
// One row per (sourceService, dbSystem).
//
// Reads pre-aggregated hourly buckets from `service_map_db_edges_hourly`
// (populated by `service_map_db_edges_hourly_mv`), and unions in the trailing
// hour from raw `traces` so the most recent in-flight bucket is included even
// before the MV finalizes it. Mirrors the dual-source pattern used by
// `serviceDependenciesSQL` for `service_map_edges_hourly`.

export interface ServiceDbEdgesOpts {
	deploymentEnv?: string | undefined
	/**
	 * Read the partial hours from `service_map_db_edges_minutely` (default). Pass
	 * `false` for a cluster that has not applied migration 0049: the partial hours
	 * then come from raw `traces`, exact but slow on a heavy org.
	 */
	minuteTier?: boolean
}

const ServiceDbEdgesOutputSchema = Schema.Struct({
	sourceService: Schema.String,
	dbSystem: Schema.String,
	dbNamespace: Schema.String,
	callCount: CHNumber,
	errorCount: CHNumber,
	avgDurationMs: CHNumberOrZero,
	/**
	 * The window's slowest call. Kept beside `p95DurationMs` rather than replaced:
	 * it is the only latency figure available for buckets sealed before migration
	 * 0022, and it is a genuinely useful outlier signal in its own right. Present
	 * it AS a max wherever it is shown.
	 */
	maxDurationMs: CHNumber,
	/**
	 * Sample-weighted p95 in ms, merged from the edge rollup's t-digest.
	 *
	 * 0 when the window has no digest to merge — buckets sealed before migration
	 * 0022 hold an empty state and are not backfilled. Callers fall back to
	 * `maxDurationMs` and must present it AS a max; substituting one for the other
	 * under a "p95" label is the bug this pair replaced.
	 */
	p95DurationMs: CHNumberOrZero,
	estimatedSpanCount: CHNumber,
})

export type ServiceDbEdgesOutput = typeof ServiceDbEdgesOutputSchema.Type

export function serviceDbEdgesSQL(
	opts: ServiceDbEdgesOpts,
	params: { orgId: OrgId; startTime: string; endTime: string },
): Effect.Effect<CompiledQuery<ServiceDbEdgesOutput>, QueryBuilderError> {
	return compile(serviceDbEdgesQueryBase(opts), params, {
		rowSchema: ServiceDbEdgesOutputSchema,
	})
}

/**
 * The edge rollups' sample-weighted t-digest, and its raw-branch twin.
 *
 * Byte-identical to the state `service_map_db_query_shapes_hourly_mv` writes, so
 * a database node and the detail panel that opens on top of it finalize the same
 * statistic over the same spans and cannot disagree. The strings stay raw: the
 * DSL has no notion of ClickHouse's `-State` / `-Merge` combinators, and the
 * sealed and live branches must agree on the type exactly to UNION-merge.
 */
const EDGE_TDIGEST_MERGE_STATE_EXPR = "quantilesTDigestWeightedMergeState(0.5, 0.95)(DurationQuantiles)"
const EDGE_TDIGEST_RAW_STATE_EXPR =
	"quantilesTDigestWeightedState(0.5, 0.95)(Duration, toUInt32(greatest(SampleRate, 1.0)))"
const EDGE_DURATION_STATE = T.aggregateState("quantilesTDigestWeighted(0.5, 0.95)", "UInt64", "UInt32")

/**
 * Finalize the merged edge digest to milliseconds, or 0 when there is nothing to
 * merge.
 *
 * Zero is a real answer here rather than a null: buckets sealed before migration
 * 0022 hold an empty state, and the UI is expected to fall back to
 * `maxDurationMs` — shown as a max — for those windows. Reporting a fabricated
 * quantile off an empty digest is precisely the failure this replaced.
 */
const edgeP95Expr = CH.rawExpr(
	"if(sum(bucketCallCount) > 0, arrayElement(quantilesTDigestWeightedMerge(0.5, 0.95)(bucketDurationQuantiles), 2) / 1000000, 0)",
	T.float64,
)

// Shared expressions for identifying the database a Client/Producer span
// talks to, mirroring the write-side `DB_SYSTEM_ATTR_SQL` /
// `DB_NAMESPACE_ATTR_SQL` fragments so raw-branch keys merge with the MV's.

/** The system as the span spells it: for "is this a database span", never for identity. */
const dbSystemRawExpr = ($: { SpanAttributes: CH.ColumnRef<"SpanAttributes", StringMap> }) =>
	CH.coalesce(CH.nullIf($.SpanAttributes.get("db.system.name"), ""), $.SpanAttributes.get("db.system"))

/** A raw span's canonical system: the write side's text, so both tiers key the same node. */
const dbSystemExpr = () => CH.rawExpr(DB_SYSTEM_ATTR_SQL, T.string)

/**
 * A rollup row's canonical system. The views alias `db.system` since migration 0083, and rows
 * sealed before it hold whatever the span sent (`postgres`, `mssql`): mapped again here, the two
 * merge into one node instead of sitting side by side until the old rows expire.
 */
const storedDbSystemExpr = () => CH.rawExpr(canonicalDbSystemSql("DbSystem"), T.string)
const dbNamespaceCoalesce = ($: { SpanAttributes: CH.ColumnRef<"SpanAttributes", StringMap> }) =>
	CH.coalesce(
		CH.nullIf($.SpanAttributes.get("db.namespace"), ""),
		CH.nullIf($.SpanAttributes.get("db.name"), ""),
		CH.nullIf($.SpanAttributes.get("server.address"), ""),
		$.SpanAttributes.get("net.peer.name"),
	)

// Collapse an *opaque* database namespace (a Cloudflare Hyperdrive config ID, or a
// `*.hyperdrive.local` host) to the `HYPERDRIVE_DB_NAMESPACE` sentinel so all of an
// org's per-binding/per-env Hyperdrive hashes merge into one map node the UI brands
// as "Hyperdrive". Idempotent (the sentinel doesn't match the pattern) so it is safe
// to apply on already-collapsed sealed rows. Compiles byte-identically to the write
// side's `DB_NAMESPACE_ATTR_SQL` when the argument is `dbNamespaceCoalesce`.
const collapseHyperdriveNs = (ns: CH.Expr<string>): CH.Expr<string> =>
	CH.if_(_matchRegex(ns, OPAQUE_DB_NAMESPACE_RE), CH.lit(HYPERDRIVE_DB_NAMESPACE), ns)

const dbNamespaceExpr = ($: { SpanAttributes: CH.ColumnRef<"SpanAttributes", StringMap> }) =>
	collapseHyperdriveNs(dbNamespaceCoalesce($))

/**
 * Shared builder behind `serviceDbEdgesSQL` (org-wide) and
 * `serviceDbEdgesForServiceQuery` (service-scoped) — identical dual-source
 * shape, the scoped variant just adds a `ServiceName = ?` filter to both
 * branches.
 *
 * Inner branches expose `bucket*` aliases so the outer `sum(...) AS callCount`
 * can't collide with an inner `sum(CallCount) AS callCount` — same fix as
 * `serviceDependenciesSQL` for the same nested-aggregate optimizer error.
 * Historical buckets that pre-date the SampleRateSum column have it set to
 * 0, so we fall back to CallCount per-row (treats those buckets as
 * unsampled — degraded but safe).
 */
function serviceDbEdgesQueryBase(opts: {
	serviceName?: string | undefined
	deploymentEnv?: string | undefined
	minuteTier?: boolean | undefined
}) {
	const minuteTier = opts.minuteTier ?? true

	// Hourly branch — sealed buckets from service_map_db_edges_hourly_mv.
	const hourlyBranch = from(Datasources.serviceMapDbEdgesHourly)
		.select(($) => ({
			sourceService: $.ServiceName,
			dbSystem: storedDbSystemExpr(),
			// Collapse pre-migration sealed rows that still carry the raw Hyperdrive
			// hex namespace, so they merge with the recent branch's collapsed value.
			dbNamespace: collapseHyperdriveNs($.DbNamespace),
			bucketCallCount: CH.sum($.CallCount),
			bucketErrorCount: CH.sum($.ErrorCount),
			bucketDurationSumMs: CH.sum($.DurationSumMs),
			bucketMaxDurationMs: CH.max_($.MaxDurationMs),
			bucketEstimatedSpanCount: CH.sum(
				CH.if_($.SampleRateSum.gt(0), $.SampleRateSum, _toFloat64($.CallCount)),
			),
			bucketDurationQuantiles: CH.rawExpr(EDGE_TDIGEST_MERGE_STATE_EXPR, EDGE_DURATION_STATE),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			opts.serviceName ? $.ServiceName.eq(opts.serviceName) : undefined,
			...utcInteriorConditions($.Hour),
			$.DbSystem.neq(""),
			opts.deploymentEnv ? $.DeploymentEnv.eq(opts.deploymentEnv) : undefined,
		])
		.groupBy("sourceService", "dbSystem", "dbNamespace")

	// The two PARTIAL hours at the ends of the window, the exact complement of the
	// hourly interior. Whole minutes inside them come from the minute rollup; raw
	// `traces` keeps only what the rollup cannot answer: the partial minutes at each
	// end, and anything before the rollup's coverage starts (it was created empty).
	// Raw used to cover both partial hours outright, decoding both attribute maps of
	// every Client span: 24s and 30 GB for one heavy org's 12h map.
	//
	// Coverage starts the minute after the view first wrote this org's rows (insert
	// time, so a late span with an old timestamp cannot pull it back over minutes the
	// table only partly holds). No rows yet means no coverage. Coverage is a whole
	// minute, so `Timestamp < coverage` and `Minute >= coverage` split exactly.
	// Only a day before the window is consulted, not the org's whole 30 days: an org
	// with rows that day gets the same coverage, one without starts coverage later,
	// which shifts minutes to raw but never double-counts.
	const coverageStart = subqueryExpr(
		from(Datasources.serviceMapDbEdgesMinutely)
			.select(($) => ({ insertedAt: $.FirstInsertedAt }))
			.where(($) => [
				$.OrgId.eq(orgIdParam),
				$.Minute.gte(CH.rawExpr(`${minuteGrain.startFloor} - INTERVAL 1 DAY`, T.dateTime)),
				$.Minute.lte(CH.rawExpr(minuteGrain.endDt, T.dateTime)),
			]),
		T.dateTime,
		(sql) =>
			`(SELECT if(count() = 0, ${hourGrain.endDt}, toStartOfMinute(min(insertedAt)) + INTERVAL 1 MINUTE) FROM (${sql}))`,
	)

	const minutelyBranch = from(Datasources.serviceMapDbEdgesMinutely)
		.select(($) => ({
			sourceService: $.ServiceName,
			dbSystem: storedDbSystemExpr(),
			dbNamespace: $.DbNamespace,
			bucketCallCount: CH.sum($.CallCount),
			bucketErrorCount: CH.sum($.ErrorCount),
			bucketDurationSumMs: CH.sum($.DurationSumMs),
			bucketMaxDurationMs: CH.max_($.MaxDurationMs),
			bucketEstimatedSpanCount: CH.sum($.SampleRateSum),
			bucketDurationQuantiles: CH.rawExpr(EDGE_TDIGEST_MERGE_STATE_EXPR, EDGE_DURATION_STATE),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			opts.serviceName ? $.ServiceName.eq(opts.serviceName) : undefined,
			...utcInteriorConditions($.Minute, minuteGrain),
			edgeCondition("Minute", hourGrain),
			$.Minute.gte(coverageStart),
			$.DbSystem.neq(""),
			opts.deploymentEnv ? $.DeploymentEnv.eq(opts.deploymentEnv) : undefined,
		])
		.groupBy("sourceService", "dbSystem", "dbNamespace")

	// Reads per-row `SampleRate` directly so no inline weight math is needed, and
	// carries `bucketDurationSumMs` separately so the outer can do a
	// properly-weighted average.
	const recentBranch = from(Datasources.traces)
		.select(($) => ({
			sourceService: $.ServiceName,
			dbSystem: dbSystemExpr(),
			dbNamespace: dbNamespaceExpr($),
			bucketCallCount: CH.count(),
			bucketErrorCount: CH.countIf($.StatusCode.eq("Error")),
			bucketDurationSumMs: CH.sum($.Duration.div(1000000)),
			bucketMaxDurationMs: CH.max_($.Duration.div(1000000)),
			bucketEstimatedSpanCount: CH.sum($.SampleRate),
			bucketDurationQuantiles: CH.rawExpr(EDGE_TDIGEST_RAW_STATE_EXPR, EDGE_DURATION_STATE),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			// Scoped to a service (implies non-empty) or, org-wide, require a named
			// service — the hourly MV already filters `ServiceName != ''` at write
			// time, so this keeps the raw in-progress-hour branch consistent and
			// avoids phantom edges from unnamed spans.
			opts.serviceName ? $.ServiceName.eq(opts.serviceName) : $.ServiceName.neq(""),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			edgeCondition("Timestamp"),
			minuteTier
				? edgeCondition("Timestamp", minuteGrain).or($.Timestamp.lt(coverageStart))
				: undefined,
			$.SpanKind.in_("Client", "Producer"),
			dbSystemRawExpr($).neq(""),
			opts.deploymentEnv ? deploymentEnvExpr($.ResourceAttributes).eq(opts.deploymentEnv) : undefined,
		])
		.groupBy("sourceService", "dbSystem", "dbNamespace")

	const branches = minuteTier
		? unionAll(hourlyBranch, minutelyBranch, recentBranch)
		: unionAll(hourlyBranch, recentBranch)
	return fromUnion(branches, "edges")
		.select(($) => ({
			sourceService: $.sourceService,
			dbSystem: $.dbSystem,
			dbNamespace: $.dbNamespace,
			callCount: CH.sum($.bucketCallCount),
			errorCount: CH.sum($.bucketErrorCount),
			avgDurationMs: finiteOrZero(
				CH.sum($.bucketDurationSumMs).div(CH.nullIf(CH.sum($.bucketCallCount), CH.lit(0))),
			),
			maxDurationMs: CH.max_($.bucketMaxDurationMs),
			p95DurationMs: edgeP95Expr,
			estimatedSpanCount: CH.sum($.bucketEstimatedSpanCount),
		}))
		.groupBy("sourceService", "dbSystem", "dbNamespace")
		.orderBy(["callCount", "desc"])
		.limit(SERVICE_EDGE_ROW_LIMIT)
		.format("JSON")
}

// Same shape as `serviceDbEdgesSQL` but pre-filters both branches by
// `ServiceName = ?`. Mirrors the `serviceExternalEdgesSQL` pattern (which is
// already service-scoped).

export interface ServiceDbEdgesForServiceOpts {
	serviceName: string
	deploymentEnv?: string | undefined
	/** See {@link ServiceDbEdgesOpts.minuteTier}. */
	minuteTier?: boolean
}

/**
 * Typesafe-DSL builder for the service-detail page's "Databases" dependency
 * panel. Same dual-source pattern as `serviceDependenciesForServiceQuery` —
 * hourly MV + raw-traces fallback — but no topology JOIN (DB system is
 * already on the parent span as `db.system.name`).
 */
export function serviceDbEdgesForServiceQuery(opts: ServiceDbEdgesForServiceOpts) {
	return serviceDbEdgesQueryBase(opts)
}

// Selected database drill-down ("Query Activity" + "Top Query Shapes"). Reads
// the `service_map_db_query_shapes_hourly` rollup for sealed hours and UNIONs
// raw `traces` for the in-progress hour — same dual-source pattern as
// `serviceDbEdgesSQL` — so the panel keeps true sample-weighted P50/P95 (via a
// t-digest state) without scanning raw spans + fingerprinting over the whole
// window. The query SHAPE (label + normalized key) is derived by the SQL
// fragments in `@maple/domain/tinybird/db-query-shape-sql`, shared byte-for-byte
// with the rollup MV so a shape's key is stable across the sealed/live boundary.

export interface ServiceDbQuerySummaryParams {
	readonly orgId: OrgId
	readonly dbSystem: string
	/**
	 * Scope to one database identity (`DbNamespace`). `undefined` = unscoped
	 * (all databases of the system); `""` = the legacy/unknown node (spans that
	 * carry no identifying attribute + pre-migration rollup rows).
	 */
	readonly dbNamespace?: string | undefined
	readonly startTime: string
	readonly endTime: string
	readonly sourceService?: string | undefined
	readonly deploymentEnv?: string | undefined
	readonly bucketSeconds?: number | undefined
	readonly topN?: number | undefined
}

const ServiceDbQuerySummaryOutputSchema = Schema.Struct({
	queryCount: CHNumber,
	estimatedQueryCount: CHNumber,
	errorCount: CHNumber,
	estimatedErrorCount: CHNumber,
	errorRate: CHNumber,
	avgDurationMs: CHNumberOrZero,
	p50DurationMs: CHNumber,
	p95DurationMs: CHNumber,
	activeServiceCount: CHNumber,
})

export type ServiceDbQuerySummaryOutput = typeof ServiceDbQuerySummaryOutputSchema.Type

const ServiceDbQueryTimeseriesOutputSchema = Schema.Struct({
	bucket: DateTimeUtcFromWarehouse,
	queryCount: CHNumber,
	estimatedQueryCount: CHNumber,
	errorCount: CHNumber,
	errorRate: CHNumber,
	avgDurationMs: CHNumberOrZero,
	p50DurationMs: CHNumber,
	p95DurationMs: CHNumber,
})

export type ServiceDbQueryTimeseriesOutput = typeof ServiceDbQueryTimeseriesOutputSchema.Type

const ServiceDbTopQueryOutputSchema = Schema.Struct({
	queryKey: Schema.String,
	queryLabel: Schema.String,
	sampleStatement: Schema.String,
	sampleService: Schema.String,
	serviceCount: CHNumber,
	queryCount: CHNumber,
	estimatedQueryCount: CHNumber,
	errorCount: CHNumber,
	errorRate: CHNumber,
	avgDurationMs: CHNumberOrZero,
	p50DurationMs: CHNumber,
	p95DurationMs: CHNumber,
	lastSeen: DateTimeUtcFromWarehouse,
})

export type ServiceDbTopQueryOutput = typeof ServiceDbTopQueryOutputSchema.Type

// Finalized sample-weighted quantiles over raw rows — used by the sub-hour
// timeseries path (which can't be served by the hourly rollup).
const DB_DURATION_QUANTILES_EXPR =
	"quantilesTDigestWeighted(0.5, 0.95)(Duration, toUInt32(greatest(SampleRate, 1.0)))"
// The matching t-digest STATE over raw rows — its output type is identical to
// the rollup's stored `DurationQuantiles`, so the two UNION-merge cleanly.
const DB_DURATION_TDIGEST_STATE_EXPR =
	"quantilesTDigestWeightedState(0.5, 0.95)(Duration, toUInt32(greatest(SampleRate, 1.0)))"

const clampBucketSeconds = (value: number | undefined): number => {
	if (!Number.isFinite(value)) return 3600
	const rounded = Num.round(value ?? 3600, 0)
	return Num.ReducerMin.combine(Num.multiply(Num.multiply(24, 60), 60), Num.ReducerMax.combine(60, rounded))
}

const clampTopN = (value: number | undefined): number => {
	if (!Number.isFinite(value)) return 10
	const rounded = Num.round(value ?? 10, 0)
	return Num.ReducerMin.combine(50, Num.ReducerMax.combine(1, rounded))
}

// Filters for the sealed hourly-rollup branch (service_map_db_query_shapes_hourly).
// Covers only complete hours: [startHour, endHour) — the in-progress hour comes
// from the raw branch below.
const signaturesHourlyFilters = (
	$: {
		OrgId: CH.Expr<string>
		Hour: CH.Expr<DateTime.Utc>
		DbSystem: CH.Expr<string>
		DbNamespace: CH.Expr<string>
		ServiceName: CH.Expr<string>
		DeploymentEnv: CH.Expr<string>
	},
	params: ServiceDbQuerySummaryParams,
) => [
	$.OrgId.eq(orgIdParam),
	...utcInteriorConditions($.Hour),
	// Canonical on both sides: a sealed `postgres` row and a `postgres` filter both mean `postgresql`.
	storedDbSystemExpr().eq(canonicalDbSystem(params.dbSystem)),
	// `undefined` = unscoped; `''` is a real value (the legacy/unknown node).
	// Collapse sealed hex → sentinel so a `dbNamespace: "hyperdrive"` filter also
	// matches pre-migration rows that still carry the raw Hyperdrive config ID.
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(params.dbNamespace), (dbNamespace) =>
			collapseHyperdriveNs($.DbNamespace).eq(dbNamespace),
		),
	),
	params.sourceService ? $.ServiceName.eq(params.sourceService) : undefined,
	params.deploymentEnv ? $.DeploymentEnv.eq(params.deploymentEnv) : undefined,
]

// Filters for the raw `traces` branch. `scope` selects the time window:
//  - "edge":       the two PARTIAL hours at the ends of the window, the exact
//                  complement of `signaturesHourlyFilters`' interior (UNION-ed
//                  with the sealed rollup branch)
//  - "fullWindow": the whole [start, end] window (sub-hour timeseries, which
//                  the hourly rollup can't express)
// DbSystem/DbNamespace equality goes through the shared write-side coalesce
// expressions so raw-hour rows land on the same identity as sealed ones.
const serviceDbRawFilters = (
	$: {
		OrgId: CH.Expr<string>
		Timestamp: CH.Expr<DateTime.Utc>
		SpanKind: CH.Expr<string>
		ServiceName: CH.Expr<string>
		SpanAttributes: CH.ColumnRef<"SpanAttributes", StringMap>
		ResourceAttributes: CH.ColumnRef<"ResourceAttributes", StringMap>
	},
	params: Pick<ServiceDbQuerySummaryParams, "dbSystem" | "dbNamespace" | "sourceService" | "deploymentEnv">,
	scope: "edge" | "fullWindow",
) => [
	$.OrgId.eq(orgIdParam),
	$.Timestamp.gte(CH.toDateTime(utcSecondsParam("startTime"))),
	$.Timestamp.lte(CH.toDateTime(utcSecondsParam("endTime"))),
	scope === "edge" ? edgeCondition("Timestamp") : undefined,
	$.SpanKind.in_("Client", "Producer"),
	$.ServiceName.neq(""),
	dbSystemExpr().eq(canonicalDbSystem(params.dbSystem)),
	// Same undefined-vs-'' semantics as `signaturesHourlyFilters`.
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(params.dbNamespace), (dbNamespace) =>
			dbNamespaceExpr($).eq(dbNamespace),
		),
	),
	params.sourceService ? $.ServiceName.eq(params.sourceService) : undefined,
	params.deploymentEnv ? deploymentEnvExpr($.ResourceAttributes).eq(params.deploymentEnv) : undefined,
]

// Aggregate-state expressions shared by the summary/timeseries/top-queries
// builders. These stay raw: the DSL has no notion of ClickHouse `-State` /
// `-Merge` combinators, and the strings must match the rollup's stored state
// type exactly.
const UNIQ_SERVICE_STATE_EXPR = "uniqState(toString(ServiceName))"
const TDIGEST_MERGE_STATE_EXPR = "quantilesTDigestWeightedMergeState(0.5, 0.95)(DurationQuantiles)"

/** The two aggregate-state types the sealed and recent branches must agree on —
 *  opaque values an outer `-Merge` reads, never rows anyone decodes. */
const UNIQ_SERVICE_STATE = T.aggregateState("uniq", "String")
const DB_DURATION_STATE = T.aggregateState("quantilesTDigestWeighted(0.5, 0.95)", "UInt64", "UInt32")
const mergedQuantileExpr = (index: 1 | 2) =>
	CH.rawExpr(
		`if(sum(bCount) > 0, arrayElement(quantilesTDigestWeightedMerge(0.5, 0.95)(bQ), ${index}) / 1000000, 0)`,
		T.float64,
	)

export function serviceDbQuerySummarySQL(
	params: ServiceDbQuerySummaryParams,
): Effect.Effect<CompiledQuery<ServiceDbQuerySummaryOutput>, QueryBuilderError> {
	// Sealed hours from the rollup; ServiceName/DurationQuantiles re-aggregated at
	// read time (the table is queried without FINAL).
	const sealed = from(Datasources.serviceMapDbQuerySignaturesHourly)
		.select(($) => ({
			bCount: CH.sum($.CallCount),
			bEst: CH.sum($.EstimatedCount),
			bErr: CH.sum($.ErrorCount),
			bEstErr: CH.sum($.EstimatedErrorCount),
			bWDur: CH.sum($.WeightedDurationSumMs),
			bSvc: CH.rawExpr(UNIQ_SERVICE_STATE_EXPR, UNIQ_SERVICE_STATE),
			bQ: CH.rawExpr(TDIGEST_MERGE_STATE_EXPR, DB_DURATION_STATE),
		}))
		.where(($) => signaturesHourlyFilters($, params))
	const recent = from(Datasources.traces)
		.select(($) => ({
			bCount: CH.count(),
			bEst: CH.sum($.SampleRate),
			bErr: CH.countIf($.StatusCode.eq("Error")),
			bEstErr: CH.sumIf($.SampleRate, $.StatusCode.eq("Error")),
			bWDur: CH.sum(_toFloat64($.Duration).mul($.SampleRate).div(1000000)),
			bSvc: CH.rawExpr(UNIQ_SERVICE_STATE_EXPR, UNIQ_SERVICE_STATE),
			bQ: CH.rawExpr(DB_DURATION_TDIGEST_STATE_EXPR, DB_DURATION_STATE),
		}))
		.where(($) => serviceDbRawFilters($, params, "edge"))

	const query = fromUnion(unionAll(sealed, recent), "branches")
		.select(($) => ({
			queryCount: CH.sum($.bCount),
			estimatedQueryCount: CH.sum($.bEst),
			errorCount: CH.sum($.bErr),
			estimatedErrorCount: CH.sum($.bEstErr),
			errorRate: CH.if_(CH.sum($.bEst).gt(0), CH.sum($.bEstErr).div(CH.sum($.bEst)), CH.lit(0)),
			avgDurationMs: CH.if_(CH.sum($.bEst).gt(0), CH.sum($.bWDur).div(CH.sum($.bEst)), CH.lit(0)),
			p50DurationMs: mergedQuantileExpr(1),
			p95DurationMs: mergedQuantileExpr(2),
			activeServiceCount: CH.rawExpr("uniqMerge(bSvc)", T.uint64),
		}))
		.format("JSON")

	return compile(query, params, { rowSchema: ServiceDbQuerySummaryOutputSchema })
}

export function serviceDbQueryTimeseriesSQL(
	params: ServiceDbQuerySummaryParams,
): Effect.Effect<CompiledQuery<ServiceDbQueryTimeseriesOutput>, QueryBuilderError> {
	const bucketSeconds = clampBucketSeconds(params.bucketSeconds)

	// Sub-hour buckets (short windows — pickDbSummaryBucketSeconds gives 5/15 min
	// for ≤24h) can't be served by the hourly rollup, but those scans are cheap;
	// read raw `traces` directly for the full window.
	if (bucketSeconds < 3600) {
		const query = from(Datasources.traces)
			.select(($) => ({
				bucket: CH.toStartOfInterval(CH.toDateTime($.Timestamp), bucketSeconds),
				queryCount: CH.count(),
				estimatedQueryCount: CH.sum($.SampleRate),
				errorCount: CH.countIf($.StatusCode.eq("Error")),
				errorRate: CH.if_(
					CH.sum($.SampleRate).gt(0),
					CH.sumIf($.SampleRate, $.StatusCode.eq("Error")).div(CH.sum($.SampleRate)),
					CH.lit(0),
				),
				avgDurationMs: CH.if_(
					CH.sum($.SampleRate).gt(0),
					CH.sum(_toFloat64($.Duration).mul($.SampleRate)).div(CH.sum($.SampleRate)).div(1000000),
					CH.lit(0),
				),
				p50DurationMs: CH.rawExpr(
					`if(count() > 0, arrayElement(${DB_DURATION_QUANTILES_EXPR}, 1) / 1000000, 0)`,
					T.float64,
				),
				p95DurationMs: CH.rawExpr(
					`if(count() > 0, arrayElement(${DB_DURATION_QUANTILES_EXPR}, 2) / 1000000, 0)`,
					T.float64,
				),
			}))
			.where(($) => serviceDbRawFilters($, params, "fullWindow"))
			.groupBy("bucket")
			.orderBy(["bucket", "asc"])
			.limit(2000)
			.format("JSON")
		return compile(query, params, { rowSchema: ServiceDbQueryTimeseriesOutputSchema })
	}

	// Hour-aligned buckets (≥1h — pickDbSummaryBucketSeconds gives 1h/6h for >24h):
	// sealed rollup hours UNION the in-progress hour from raw traces.
	const sealed = from(Datasources.serviceMapDbQuerySignaturesHourly)
		.select(($) => ({
			bucket: CH.toStartOfInterval($.Hour, bucketSeconds),
			bCount: CH.sum($.CallCount),
			bEst: CH.sum($.EstimatedCount),
			bErr: CH.sum($.ErrorCount),
			bEstErr: CH.sum($.EstimatedErrorCount),
			bWDur: CH.sum($.WeightedDurationSumMs),
			bQ: CH.rawExpr(TDIGEST_MERGE_STATE_EXPR, DB_DURATION_STATE),
		}))
		.where(($) => signaturesHourlyFilters($, params))
		.groupBy("bucket")
	const recent = from(Datasources.traces)
		.select(($) => ({
			bucket: CH.toStartOfInterval(CH.toDateTime($.Timestamp), bucketSeconds),
			bCount: CH.count(),
			bEst: CH.sum($.SampleRate),
			bErr: CH.countIf($.StatusCode.eq("Error")),
			bEstErr: CH.sumIf($.SampleRate, $.StatusCode.eq("Error")),
			bWDur: CH.sum(_toFloat64($.Duration).mul($.SampleRate).div(1000000)),
			bQ: CH.rawExpr(DB_DURATION_TDIGEST_STATE_EXPR, DB_DURATION_STATE),
		}))
		.where(($) => serviceDbRawFilters($, params, "edge"))
		.groupBy("bucket")

	const query = fromUnion(unionAll(sealed, recent), "buckets")
		.select(($) => ({
			bucket: $.bucket,
			queryCount: CH.sum($.bCount),
			estimatedQueryCount: CH.sum($.bEst),
			errorCount: CH.sum($.bErr),
			errorRate: CH.if_(CH.sum($.bEst).gt(0), CH.sum($.bEstErr).div(CH.sum($.bEst)), CH.lit(0)),
			avgDurationMs: CH.if_(CH.sum($.bEst).gt(0), CH.sum($.bWDur).div(CH.sum($.bEst)), CH.lit(0)),
			p50DurationMs: mergedQuantileExpr(1),
			p95DurationMs: mergedQuantileExpr(2),
		}))
		.groupBy("bucket")
		.orderBy(["bucket", "asc"])
		.limit(2000)
		.format("JSON")

	return compile(query, params, { rowSchema: ServiceDbQueryTimeseriesOutputSchema })
}

export function serviceDbTopQueriesSQL(
	params: ServiceDbQuerySummaryParams,
): Effect.Effect<CompiledQuery<ServiceDbTopQueryOutput>, QueryBuilderError> {
	const topN = clampTopN(params.topN)

	// Sealed rollup shapes — pre-computed QueryKey/QueryLabel, so no per-row
	// fingerprinting on this branch.
	const sealed = from(Datasources.serviceMapDbQuerySignaturesHourly)
		.select(($) => ({
			queryKey: $.QueryKey,
			bLabel: CH.any_($.QueryLabel),
			bStatement: CH.any_($.SampleStatement),
			bSampleService: CH.any_(CH.toString_($.ServiceName)),
			bServices: CH.rawExpr(UNIQ_SERVICE_STATE_EXPR, UNIQ_SERVICE_STATE),
			bCount: CH.sum($.CallCount),
			bEst: CH.sum($.EstimatedCount),
			bErr: CH.sum($.ErrorCount),
			bEstErr: CH.sum($.EstimatedErrorCount),
			bWDur: CH.sum($.WeightedDurationSumMs),
			bQ: CH.rawExpr(TDIGEST_MERGE_STATE_EXPR, DB_DURATION_STATE),
			bLastSeen: CH.max_($.Hour),
		}))
		.where(($) => signaturesHourlyFilters($, params))
		.groupBy("queryKey")
	// In-progress hour — derives QueryKey/QueryLabel from the SAME shared SQL the
	// rollup MV uses (raw exprs, no DSL equivalent), so a shape's key matches
	// across the sealed/live boundary.
	const recent = from(Datasources.traces)
		.select(($) => ({
			queryKey: CH.rawExpr(DB_QUERY_KEY_SQL, T.string),
			bLabel: CH.rawExpr(`any(substring(${DB_QUERY_LABEL_SQL}, 1, 220))`, T.string),
			bStatement: CH.rawExpr(`any(substring(${DB_STATEMENT_SQL}, 1, 1000))`, T.string),
			bSampleService: CH.any_(CH.toString_($.ServiceName)),
			bServices: CH.rawExpr(UNIQ_SERVICE_STATE_EXPR, UNIQ_SERVICE_STATE),
			bCount: CH.count(),
			bEst: CH.sum($.SampleRate),
			bErr: CH.countIf($.StatusCode.eq("Error")),
			bEstErr: CH.sumIf($.SampleRate, $.StatusCode.eq("Error")),
			bWDur: CH.sum(_toFloat64($.Duration).mul($.SampleRate).div(1000000)),
			bQ: CH.rawExpr(DB_DURATION_TDIGEST_STATE_EXPR, DB_DURATION_STATE),
			bLastSeen: CH.max_(CH.toDateTime($.Timestamp)),
		}))
		.where(($) => serviceDbRawFilters($, params, "edge"))
		.groupBy("queryKey")

	// Re-aggregate the two branches per shape.
	const merged = fromUnion(unionAll(sealed, recent), "shapes")
		.select(($) => ({
			queryKey: $.queryKey,
			fallbackLabel: CH.any_($.bLabel),
			sampleStatement: CH.anyIf($.bStatement, $.bStatement.neq("")),
			sampleService: CH.any_($.bSampleService),
			serviceCount: CH.rawExpr("uniqMerge(bServices)", T.uint64),
			queryCount: CH.sum($.bCount),
			estimatedQueryCount: CH.sum($.bEst),
			errorCount: CH.sum($.bErr),
			errorRate: CH.if_(CH.sum($.bEst).gt(0), CH.sum($.bEstErr).div(CH.sum($.bEst)), CH.lit(0)),
			avgDurationMs: CH.if_(CH.sum($.bEst).gt(0), CH.sum($.bWDur).div(CH.sum($.bEst)), CH.lit(0)),
			p50DurationMs: mergedQuantileExpr(1),
			p95DurationMs: mergedQuantileExpr(2),
			lastSeen: CH.max_($.bLastSeen),
		}))
		.groupBy("queryKey")

	// Outer wrapper derives the display label from the (literal-stripped) sample
	// statement when present, so co-located shapes — e.g. several different
	// queries that all carry the generic db.operation.name="execute" +
	// db.collection.name="subscriptions" — show their distinct SQL instead of one
	// indistinct "execute subscriptions" row. Falls back to the derived label for
	// shapes that carry no statement text (Redis ops, connection spans). Done at
	// read time off the rollup's stored SampleStatement, so this needs no MV change.
	const query = fromQuery(merged, "shape")
		.select(($) => ({
			queryKey: $.queryKey,
			queryLabel: CH.rawExpr(
				`if(sampleStatement != '', substring(${presentableStatementSql("sampleStatement")}, 1, 220), fallbackLabel)`,
				T.string,
			),
			sampleStatement: $.sampleStatement,
			sampleService: $.sampleService,
			serviceCount: $.serviceCount,
			queryCount: $.queryCount,
			estimatedQueryCount: $.estimatedQueryCount,
			errorCount: $.errorCount,
			errorRate: $.errorRate,
			avgDurationMs: $.avgDurationMs,
			p50DurationMs: $.p50DurationMs,
			p95DurationMs: $.p95DurationMs,
			lastSeen: $.lastSeen,
		}))
		.orderBy(["estimatedQueryCount", "desc"])
		.limit(topN)
		.format("JSON")

	return compile(query, params, { rowSchema: ServiceDbTopQueryOutputSchema })
}

/**
 * The slowest client spans of some query keys (`ServiceDbTopQueryOutput.queryKey`) against some
 * databases over the window, each a link to its trace. Raw `traces` over the whole window: the
 * rollup keeps no span ids. The key is `serviceDbTopQueriesSQL`'s, derived lazily.
 */
export function serviceDbQuerySpansQuery(params: {
	dbSystem: string
	dbNamespaces: ReadonlyArray<string>
	queryKeys: ReadonlyArray<string>
	limit: number
}) {
	return from(Datasources.traces)
		.select(($) => ({
			traceId: $.TraceId,
			spanId: $.SpanId,
			serviceName: CH.toString_($.ServiceName),
			timestamp: $.Timestamp,
			durationMs: _toFloat64($.Duration).div(1000000),
		}))
		.where(($) => [
			...serviceDbRawFilters($, { dbSystem: params.dbSystem }, "fullWindow"),
			CH.inList(dbNamespaceExpr($), params.dbNamespaces),
			CH.inList(CH.rawExpr(DB_QUERY_KEY_LAZY_SQL, T.string), params.queryKeys),
		])
		.orderBy(["durationMs", "desc"], ["traceId", "asc"], ["spanId", "asc"])
		.limit(params.limit)
		.format("JSON")
}

// Surfaces non-DB Client/Producer outbound calls — HTTP endpoints, message
// queues, RPC targets — as a unified inventory for the service-detail page's
// "Dependencies" tab. Mirrors the DB-edges pattern: hourly MV (sealed buckets)
// UNION ALL with raw-traces fallback (in-progress hour), then de-duplicated
// against `service_address_resolutions_hourly` so HTTP targets whose address
// resolves to a known internal service (in the same window) drop out — those
// already appear under "Services" via `serviceDependenciesSQL`.

export interface ServiceExternalEdgesOpts {
	deploymentEnv?: string | undefined
	serviceName: string
}

const ServiceExternalEdgesOutputSchema = Schema.Struct({
	sourceService: Schema.String,
	targetType: Schema.Literals(["http", "messaging", "rpc"]),
	targetSystem: Schema.String,
	targetName: Schema.String,
	callCount: CHNumber,
	errorCount: CHNumber,
	avgDurationMs: CHNumberOrZero,
	/**
	 * The window's slowest call. Kept beside `p95DurationMs` rather than replaced:
	 * it is the only latency figure available for buckets sealed before migration
	 * 0022, and it is a genuinely useful outlier signal in its own right. Present
	 * it AS a max wherever it is shown.
	 */
	maxDurationMs: CHNumber,
	/** See `ServiceDbEdgesOutput.p95DurationMs` — same state, same 0-means-absent. */
	p95DurationMs: CHNumberOrZero,
	estimatedSpanCount: CHNumber,
})

export type ServiceExternalEdgesOutput = typeof ServiceExternalEdgesOutputSchema.Type

export function serviceExternalEdgesSQL(
	opts: ServiceExternalEdgesOpts,
	params: { orgId: OrgId; startTime: string; endTime: string },
): Effect.Effect<CompiledQuery<ServiceExternalEdgesOutput>, QueryBuilderError> {
	// Bounds of the two presence lookups below: every hour bucket the window touches, the one it
	// ends in included. A window ending 14:15 reads the 14:00 bucket, or a short window reads none.
	const startHour = utcHourFloor("startTime")
	const endHour = utcHourCeil("endTime")

	// Hourly branch: sealed buckets from the MV-fed table. Carries `bucket*`
	// aliases so the outer aggregate can't collide with inner ones (same
	// nested-aggregate optimizer gotcha as `serviceDbEdgesSQL`).
	const hourlyEdges = from(Datasources.serviceExternalEdgesHourly)
		.select(($) => ({
			sourceService: $.ServiceName,
			targetType: $.TargetType,
			// Rows sealed before migration 0083 hold a renamed rpc system under its old value.
			targetSystem: CH.rawExpr(canonicalRpcSystemSql("TargetSystem"), T.string),
			targetName: $.TargetName,
			bucketCallCount: CH.sum($.CallCount),
			bucketErrorCount: CH.sum($.ErrorCount),
			bucketDurationSumMs: CH.sum($.DurationSumMs),
			bucketMaxDurationMs: CH.max_($.MaxDurationMs),
			bucketEstimatedSpanCount: CH.sum(
				CH.if_($.SampleRateSum.gt(0), $.SampleRateSum, _toFloat64($.CallCount)),
			),
			bucketDurationQuantiles: CH.rawExpr(EDGE_TDIGEST_MERGE_STATE_EXPR, EDGE_DURATION_STATE),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.eq(opts.serviceName),
			...utcInteriorConditions($.Hour),
			$.TargetName.neq(""),
			opts.deploymentEnv ? $.DeploymentEnv.eq(opts.deploymentEnv) : undefined,
		])
		.groupBy("sourceService", "targetType", "targetSystem", "targetName")

	// Recent branch: raw `traces` for the two PARTIAL hours at the ends of the
	// window, the exact complement of the hourly interior above. Type, system and
	// name are the view's own SQL text (`external-edge-sql.ts`), so both branches
	// produce identical row shapes for the same span.
	const recentEdges = from(Datasources.traces)
		.select(($) => ({
			sourceService: $.ServiceName,
			targetType: CH.rawExpr(EXTERNAL_TARGET_TYPE_SQL, T.string),
			targetSystem: CH.rawExpr(EXTERNAL_TARGET_SYSTEM_SQL, T.string),
			targetName: CH.rawExpr(EXTERNAL_TARGET_NAME_SQL, T.string),
			bucketCallCount: CH.count(),
			bucketErrorCount: CH.countIf($.StatusCode.eq("Error")),
			bucketDurationSumMs: CH.sum($.Duration.div(1000000)),
			bucketMaxDurationMs: CH.max_($.Duration.div(1000000)),
			bucketEstimatedSpanCount: CH.sum($.SampleRate),
			bucketDurationQuantiles: CH.rawExpr(EDGE_TDIGEST_RAW_STATE_EXPR, EDGE_DURATION_STATE),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.eq(opts.serviceName),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			edgeCondition("Timestamp"),
			CH.inList($.SpanKind, ["Client", "Producer"]),
			dbSystemRawExpr($).eq(""),
			CH.rawCond(EXTERNAL_TARGET_PRESENT_SQL),
			opts.deploymentEnv ? deploymentEnvExpr($.ResourceAttributes).eq(opts.deploymentEnv) : undefined,
		])
		.groupBy("sourceService", "targetType", "targetSystem", "targetName")
		// Deliberately HAVING, not WHERE: `targetName` is a computed output alias,
		// and although it happens to be a pure function of grouped columns today,
		// a future editor shouldn't have to re-derive that to know this is safe.
		.having(() => [CH.dynamicColumn("targetName").neq("")])

	// Hosts this service was observed calling that resolve to a known internal
	// service in the same window. The rollup derives the host with the SQL that
	// names an `http` target (`EXTERNAL_TARGET_HOST_SQL`), so the two compare equal
	// whichever attribute carried it. `GROUP BY` is the DSL's SELECT DISTINCT.
	const internalResolutions = from(Datasources.serviceAddressResolutionsHourly)
		.select(($) => ({ ParentServerAddress: $.ParentServerAddress }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.SourceService.eq(opts.serviceName),
			$.Hour.gte(startHour),
			$.Hour.lt(endHour),
			$.ParentServerAddress.neq(""),
			opts.deploymentEnv ? $.DeploymentEnv.eq(opts.deploymentEnv) : undefined,
		])
		.groupBy("ParentServerAddress")

	// Services this one has a traced edge to in the window. `peer.service` is meant to hold the
	// callee's `service.name`, so a target with such a name is that service, already under
	// "Services". Same hour bounds as the address lookup above: a presence check.
	const tracedCallees = from(Datasources.serviceMapEdgesHourly)
		.select(($) => ({ TargetService: $.TargetService }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.SourceService.eq(opts.serviceName),
			$.Hour.gte(startHour),
			$.Hour.lt(endHour),
			opts.deploymentEnv ? $.DeploymentEnv.eq(opts.deploymentEnv) : undefined,
		])
		.groupBy("TargetService")

	// Internal-service overlap suppression: drop HTTP rows whose `targetName`
	// resolves to a known internal service in the same window, by address or by
	// name: those already appear under "Services" via `serviceDependenciesSQL`.
	// A matched server span is the strongest signal a call has. Messaging and RPC
	// pass through unchanged. For RPC that is a known gap, not a rule: an internal
	// gRPC call with a traced callee lists `rpc shop.Cart` beside the service edge,
	// since the rollup row carries neither the host nor a matched-callee marker.
	//
	// The outer query carries no `OrgId` predicate: its scope is derived from
	// both union branches being scoped. The anti-join subquery contributes
	// nothing to that — see `inSubquery`.
	const query = fromUnion(unionAll(hourlyEdges, recentEdges), "edges")
		.select(($) => ({
			sourceService: $.sourceService,
			targetType: $.targetType,
			targetSystem: $.targetSystem,
			targetName: $.targetName,
			callCount: CH.sum($.bucketCallCount),
			errorCount: CH.sum($.bucketErrorCount),
			avgDurationMs: finiteOrZero(
				CH.sum($.bucketDurationSumMs).div(CH.nullIf(CH.sum($.bucketCallCount), CH.lit(0))),
			),
			maxDurationMs: CH.max_($.bucketMaxDurationMs),
			p95DurationMs: edgeP95Expr,
			estimatedSpanCount: CH.sum($.bucketEstimatedSpanCount),
		}))
		.where(($) => [
			CH.not(
				$.targetType
					.eq("http")
					.and(
						inSubquery($.targetName, internalResolutions).or(
							inSubquery($.targetName, tracedCallees),
						),
					),
			),
		])
		.groupBy("sourceService", "targetType", "targetSystem", "targetName")
		.orderBy(["callCount", "desc"])
		.limit(SERVICE_EDGE_ROW_LIMIT)
		.format("JSON")

	return compile(query, params, { rowSchema: ServiceExternalEdgesOutputSchema })
}

// Per-service rollup of the OTel resource attributes that identify where a
// service runs. The caller derives a single `Platform` label from these raw
// values (see `toServicePlatformRow` in apps/api/src/routes/internal/query-engine.http.ts).
//
// Reads from `service_platforms_hourly` (populated by
// `service_platforms_hourly_mv`). The MV uses SimpleAggregateFunction("max")
// on each attribute string, so empty strings sort first and any non-empty
// value wins on merge — exactly the "did any span in this window carry this
// attribute" semantics the platform classifier needs. `k8s.pod.name` /
// `k8s.deployment.name` are required for the kubernetes signal because
// `k8s.cluster.name` can leak onto in-transit spans via the otel-gateway.

export interface ServicePlatformsOpts {
	deploymentEnv?: string | undefined
	/** False for a cluster without migration 0074: the identity inputs read as empty. */
	identity?: boolean
}

const _arraySlice = defineFn<
	[CH.Expr<ReadonlyArray<string>>, CH.Expr<number>, CH.Expr<number>],
	ReadonlyArray<string>
>("arraySlice", T.array(T.string))
/** Scope names are capped per insert, not after merges; the read caps what one service can bring. */
const MAX_SCOPE_NAMES = 64

const ServicePlatformsOutputSchema = Schema.Struct({
	serviceName: Schema.String,
	k8sCluster: Schema.String,
	k8sPodName: Schema.String,
	k8sDeploymentName: Schema.String,
	cloudPlatform: Schema.String,
	cloudProvider: Schema.String,
	faasName: Schema.String,
	mapleSdkType: Schema.String,
	processRuntimeName: Schema.String,
	scopeNames: Schema.Array(Schema.String),
	telemetrySdkName: Schema.String,
	telemetrySdkLanguage: Schema.String,
	osName: Schema.String,
	classifiedSpanCount: CHNumber,
	serverSpanCount: CHNumber,
	consumerSpanCount: CHNumber,
	rootSpanCount: CHNumber,
})

export type ServicePlatformsOutput = typeof ServicePlatformsOutputSchema.Type

export function servicePlatformsSQL(
	opts: ServicePlatformsOpts,
	params: { orgId: OrgId; startTime: string; endTime: string },
): Effect.Effect<CompiledQuery<ServicePlatformsOutput>, QueryBuilderError> {
	const query = from(Datasources.servicePlatformsHourly)
		.select(($) => ({
			serviceName: $.ServiceName,
			// `max()` on a SimpleAggregateFunction(max, String) column merges
			// non-empty strings to win over empty ones — the "did any span in
			// this window carry this attribute" semantics the platform
			// classifier needs.
			k8sCluster: CH.max_($.K8sCluster),
			k8sPodName: CH.max_($.K8sPodName),
			k8sDeploymentName: CH.max_($.K8sDeploymentName),
			cloudPlatform: CH.max_($.CloudPlatform),
			cloudProvider: CH.max_($.CloudProvider),
			faasName: CH.max_($.FaasName),
			mapleSdkType: CH.max_($.MapleSdkType),
			processRuntimeName: CH.max_($.ProcessRuntimeName),
			// Service identity inputs (see `classifyServiceIdentity`).
			...(opts.identity === false
				? {
						scopeNames: CH.rawExpr("emptyArrayString()", T.array(T.string)),
						telemetrySdkName: CH.lit(""),
						telemetrySdkLanguage: CH.lit(""),
						osName: CH.lit(""),
						classifiedSpanCount: CH.rawExpr("toUInt64(0)", T.uint64),
						serverSpanCount: CH.rawExpr("toUInt64(0)", T.uint64),
						consumerSpanCount: CH.rawExpr("toUInt64(0)", T.uint64),
						rootSpanCount: CH.rawExpr("toUInt64(0)", T.uint64),
					}
				: {
						scopeNames: _arraySlice(
							CH.groupUniqArrayArray($.ScopeNames),
							CH.lit(1),
							CH.lit(MAX_SCOPE_NAMES),
						),
						telemetrySdkName: CH.max_($.TelemetrySdkName),
						telemetrySdkLanguage: CH.max_($.TelemetrySdkLanguage),
						osName: CH.max_($.OsName),
						classifiedSpanCount: CH.sum($.ClassifiedSpanCount),
						serverSpanCount: CH.sum($.ServerSpanCount),
						consumerSpanCount: CH.sum($.ConsumerSpanCount),
						rootSpanCount: CH.sum($.RootSpanCount),
					}),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Hour.gte(utcHourFloor("startTime")),
			$.Hour.lte(utcSecondsParam("endTime")),
			$.ServiceName.neq(""),
			opts.deploymentEnv ? $.DeploymentEnv.eq(opts.deploymentEnv) : undefined,
		])
		.groupBy("serviceName")
		.limit(500)
		.format("JSON")

	return compile(
		query,
		{ orgId: params.orgId, startTime: params.startTime, endTime: params.endTime },
		{ rowSchema: ServicePlatformsOutputSchema },
	)
}

/**
 * The service's kind and framework from its platforms row; shared by the API and Maple Local.
 * Undefined when the row carries no identity signals (a cluster or window before migration 0074),
 * so nothing claims the telemetry named no framework when it was never read.
 */
export const servicePlatformIdentity = (row: ServicePlatformsOutput): ServiceIdentity | undefined =>
	row.classifiedSpanCount === 0 && row.scopeNames.length === 0
		? undefined
		: classifyServiceIdentity({
				scopeNames: row.scopeNames,
				sdkName: row.telemetrySdkName,
				sdkLanguage: row.telemetrySdkLanguage,
				mapleSdkType: row.mapleSdkType,
				runtimeName: row.processRuntimeName,
				osName: row.osName,
				serverSpans: row.serverSpanCount,
				consumerSpans: row.consumerSpanCount,
				rootSpans: row.rootSpanCount,
				classifiedSpans: row.classifiedSpanCount,
			})

// Query shapes across every service and database, not one db system's detail
// panel: the same sealed-rollup + raw-edge splice as `serviceDbTopQueriesSQL`,
// keyed per (service, db system, namespace, shape). The raw edge mirrors the
// MV's write filter (`DbSystem != ''`) so both tiers count the same spans.

export interface DbQueryVolumeOpts {
	readonly dbSystem?: string
	readonly serviceName?: string
	readonly deploymentEnv?: string
	readonly limit?: number
}

export const dbQueryVolumeRowSchema = Schema.Struct({
	serviceName: Schema.String,
	dbSystem: Schema.String,
	dbNamespace: Schema.String,
	queryLabel: Schema.String,
	queryCount: CHNumber,
	estimatedQueryCount: CHNumber,
	errorCount: CHNumber,
	avgDurationMs: CHNumberOrZero,
	p95DurationMs: CHNumber,
	lastSeen: DateTimeUtcFromWarehouse,
})

export type DbQueryVolumeOutput = typeof dbQueryVolumeRowSchema.Type

export function dbQueryVolumeQuery(opts: DbQueryVolumeOpts) {
	const sealed = from(Datasources.serviceMapDbQuerySignaturesHourly)
		.select(($) => ({
			bService: $.ServiceName,
			bSystem: storedDbSystemExpr(),
			bNamespace: collapseHyperdriveNs($.DbNamespace),
			queryKey: $.QueryKey,
			bLabel: CH.any_($.QueryLabel),
			bStatement: CH.any_($.SampleStatement),
			bCount: CH.sum($.CallCount),
			bEst: CH.sum($.EstimatedCount),
			bErr: CH.sum($.ErrorCount),
			bWDur: CH.sum($.WeightedDurationSumMs),
			bQ: CH.rawExpr(TDIGEST_MERGE_STATE_EXPR, DB_DURATION_STATE),
			bLastSeen: CH.max_($.Hour),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			...utcInteriorConditions($.Hour),
			opts.dbSystem ? storedDbSystemExpr().eq(canonicalDbSystem(opts.dbSystem)) : undefined,
			opts.serviceName ? $.ServiceName.eq(opts.serviceName) : undefined,
			opts.deploymentEnv ? $.DeploymentEnv.eq(opts.deploymentEnv) : undefined,
		])
		.groupBy("bService", "bSystem", "bNamespace", "queryKey")

	const recent = from(Datasources.traces)
		.select(($) => ({
			bService: $.ServiceName,
			bSystem: dbSystemExpr(),
			bNamespace: dbNamespaceExpr($),
			queryKey: CH.rawExpr(DB_QUERY_KEY_SQL, T.string),
			bLabel: CH.rawExpr(`any(substring(${DB_QUERY_LABEL_SQL}, 1, 220))`, T.string),
			bStatement: CH.rawExpr(`any(substring(${DB_STATEMENT_SQL}, 1, 1000))`, T.string),
			bCount: CH.count(),
			bEst: CH.sum($.SampleRate),
			bErr: CH.countIf($.StatusCode.eq("Error")),
			bWDur: CH.sum(_toFloat64($.Duration).mul($.SampleRate).div(1000000)),
			bQ: CH.rawExpr(DB_DURATION_TDIGEST_STATE_EXPR, DB_DURATION_STATE),
			bLastSeen: CH.max_(CH.toDateTime($.Timestamp)),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(CH.toDateTime(utcSecondsParam("startTime"))),
			$.Timestamp.lte(CH.toDateTime(utcSecondsParam("endTime"))),
			edgeCondition("Timestamp"),
			$.SpanKind.in_("Client", "Producer"),
			$.ServiceName.neq(""),
			opts.dbSystem ? dbSystemExpr().eq(canonicalDbSystem(opts.dbSystem)) : dbSystemRawExpr($).neq(""),
			opts.serviceName ? $.ServiceName.eq(opts.serviceName) : undefined,
			opts.deploymentEnv ? deploymentEnvExpr($.ResourceAttributes).eq(opts.deploymentEnv) : undefined,
		])
		.groupBy("bService", "bSystem", "bNamespace", "queryKey")

	const merged = fromUnion(unionAll(sealed, recent), "shapes")
		.select(($) => ({
			serviceName: $.bService,
			dbSystem: $.bSystem,
			dbNamespace: $.bNamespace,
			queryKey: $.queryKey,
			fallbackLabel: CH.any_($.bLabel),
			sampleStatement: CH.anyIf($.bStatement, $.bStatement.neq("")),
			queryCount: CH.sum($.bCount),
			estimatedQueryCount: CH.sum($.bEst),
			errorCount: CH.sum($.bErr),
			avgDurationMs: CH.if_(CH.sum($.bEst).gt(0), CH.sum($.bWDur).div(CH.sum($.bEst)), CH.lit(0)),
			p95DurationMs: mergedQuantileExpr(2),
			lastSeen: CH.max_($.bLastSeen),
		}))
		.groupBy("serviceName", "dbSystem", "dbNamespace", "queryKey")

	return fromQuery(merged, "shape")
		.select(($) => ({
			serviceName: $.serviceName,
			dbSystem: $.dbSystem,
			dbNamespace: $.dbNamespace,
			queryLabel: CH.rawExpr(
				`if(sampleStatement != '', substring(${presentableStatementSql("sampleStatement")}, 1, 220), fallbackLabel)`,
				T.string,
			),
			queryCount: $.queryCount,
			estimatedQueryCount: $.estimatedQueryCount,
			errorCount: $.errorCount,
			avgDurationMs: $.avgDurationMs,
			p95DurationMs: $.p95DurationMs,
			lastSeen: $.lastSeen,
		}))
		.orderBy(["estimatedQueryCount", "desc"])
		.limit(opts.limit ?? 50)
		.format("JSON")
}
