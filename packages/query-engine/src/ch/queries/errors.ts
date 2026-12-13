// Typed Error Queries
//
// DSL-based query definitions for error aggregation and timeseries.

import { finiteOrZero } from "./format"
import { likeLiteral } from "../like"
import { edgeCondition, hourGrain, utcInteriorConditions } from "./rollup-splice"
import * as CH from "@maple-dev/effect-orm/expr"
// From the root, not `/expr`: these overloads take a `CHQuery`, keeping the
// subquery's params, table names and column types checked.
import { inSubquery } from "@maple-dev/effect-orm/clickhouse"
import { defineCondFn, param } from "@maple-dev/effect-orm/clickhouse"
import {
	from,
	fromQuery,
	fromUnion,
	type CHQuery,
	type ColumnAccessor,
} from "@maple-dev/effect-orm/clickhouse"
import type { ColumnDefs } from "@maple-dev/effect-orm/clickhouse"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { unionAll, type CHUnionQuery } from "@maple-dev/effect-orm/clickhouse"
import type { SpanId, TraceId } from "@maple/domain"
import { Number as Num, Option, Schema, type DateTime, Array as Arr, Record as Rec } from "effect"
import * as Datasources from "@maple/domain/tinybird/datasources"
import {
	asDateTime64,
	inTraces,
	paramTraceWindow,
	orgIdParam,
	traceBucketOf,
	utcSecondsParam,
} from "../tables"
import {
	buildProjectedMapExpr,
	inclusionValues,
	inclusionCondition,
	matchOrIn,
	type FacetOutput,
} from "./query-helpers"
import { deploymentEnvExpr } from "@maple/domain/tinybird/semconv-renames"
import type { AttributeFilter } from "@maple/domain/query-engine"
import { spanFieldOf } from "@maple/domain/where-clause"
import type { AttributeIndexMode } from "../../capabilities"
import { buildAttrFilterCondition, httpDisplaySpanName } from "../../traces-shared"
import { CHNumber } from "../schema"
import { DateTimeUtcFromWarehouse } from "../../datetime"
import { optionalSpanId, optionalTraceId } from "./optional-id"

function errorEventsTableForRecentScan(opts: {
	fingerprintHashes?: readonly string[] | undefined
}): typeof Datasources.errorEvents | typeof Datasources.errorEventsByTime {
	// Fingerprint-filtered lookups align with error_events' key
	// (OrgId, FingerprintHash, Timestamp). Broad recent-window scans align with
	// error_events_by_time's key (OrgId, Timestamp, FingerprintHash).
	return opts.fingerprintHashes !== undefined && opts.fingerprintHashes.length > 0
		? Datasources.errorEvents
		: Datasources.errorEventsByTime
}

const fingerprintHashLiteral = (hash: string) => CH.toUInt64(CH.lit(hash))
const fingerprintHashEq = (expr: CH.Expr<number>, hash: string) => expr.eq(fingerprintHashLiteral(hash))

/**
 * Whether a fingerprint is one the warehouse could hold.
 *
 * `error_issues.fingerprint_hash` is shared by three issue kinds: "error" rows
 * hold the decimal UInt64 that ClickHouse computed, while "alert" and
 * "integration" rows reuse the column for a synthetic key
 * (`alert:{ruleId}:{groupKey}`, `planetscale:{database}:{event}`). Only the
 * first kind ever appears in `error_events`.
 *
 * The failure this prevents is not a wrong row, it is a dead request:
 * `toUInt64('alert:…')` does not skip that value, it aborts the whole query, so
 * a single alert-backed issue in a batch of twenty 500s the lot. It did — the
 * errors hub's sparklines, 83 times in three days, until #573 filtered the list
 * client-side. This is the same guard on the side that cannot be bypassed by a
 * different caller.
 */
const isWarehouseFingerprint = (hash: string) => /^[0-9]+$/.test(hash)

const fingerprintHashIn = (expr: CH.Expr<number>, hashes: readonly string[]) => {
	const usable = Arr.filter(hashes, isWarehouseFingerprint)
	// Dropping every hash is a real answer, not an error: the caller asked about
	// fingerprints that cannot exist here, and the answer is no rows. Emitted as
	// a false literal because `IN ()` is a ClickHouse syntax error.
	if (usable.length === 0) return CH.rawCond("1 = 0")
	return CH.inExprList(expr, Arr.map(usable, fingerprintHashLiteral))
}

/**
 * Filters every errors surface shares. `errorLabels` and `serviceVersions` are
 * the sidebar's "Error Type" and "Version" facets; both are plain string
 * columns on the error-events tables, so they lower to a straight IN list.
 */
export interface ErrorsSharedFilters {
	services?: readonly string[] | undefined
	deploymentEnvs?: readonly string[] | undefined
	errorLabels?: readonly string[] | undefined
	serviceVersions?: readonly string[] | undefined
	excludedServices?: readonly string[] | undefined
	excludedDeploymentEnvs?: readonly string[] | undefined
	excludedErrorLabels?: readonly string[] | undefined
	excludedServiceVersions?: readonly string[] | undefined
}

/**
 * A facet dimension, named by its *inclusion* field. Both polarities of one dimension share a name
 * here on purpose: `except` has to drop a section's exclusions along with its inclusions, or the
 * value you just excluded would count zero in the very section you excluded it from.
 */
type ErrorsFilterDimension = "services" | "deploymentEnvs" | "errorLabels" | "serviceVersions"

const sharedFilterConditions = (
	$: {
		ServiceName: CH.Expr<string>
		DeploymentEnv: CH.Expr<string>
		ErrorLabel: CH.Expr<string>
		ServiceVersion: CH.Expr<string>
	},
	opts: ErrorsSharedFilters,
	/**
	 * The one dimension to leave unfiltered. A facet section conditions its
	 * counts on every OTHER active filter but not its own, or ticking one option
	 * would zero every alternative in the same section and leave no way back.
	 */
	except?: ErrorsFilterDimension,
): Array<CH.Condition | undefined> => [
	opts.services !== undefined && opts.services.length > 0 && except !== "services"
		? CH.inList($.ServiceName, opts.services)
		: undefined,
	opts.deploymentEnvs !== undefined && opts.deploymentEnvs.length > 0 && except !== "deploymentEnvs"
		? CH.inList($.DeploymentEnv, opts.deploymentEnvs)
		: undefined,
	opts.errorLabels !== undefined && opts.errorLabels.length > 0 && except !== "errorLabels"
		? CH.inList($.ErrorLabel, opts.errorLabels)
		: undefined,
	opts.serviceVersions !== undefined && opts.serviceVersions.length > 0 && except !== "serviceVersions"
		? CH.inList($.ServiceVersion, opts.serviceVersions)
		: undefined,
	opts.excludedServices !== undefined && opts.excludedServices.length > 0 && except !== "services"
		? CH.notInList($.ServiceName, opts.excludedServices)
		: undefined,
	opts.excludedDeploymentEnvs !== undefined &&
	opts.excludedDeploymentEnvs.length > 0 &&
	except !== "deploymentEnvs"
		? CH.notInList($.DeploymentEnv, opts.excludedDeploymentEnvs)
		: undefined,
	opts.excludedErrorLabels !== undefined && opts.excludedErrorLabels.length > 0 && except !== "errorLabels"
		? CH.notInList($.ErrorLabel, opts.excludedErrorLabels)
		: undefined,
	opts.excludedServiceVersions !== undefined &&
	opts.excludedServiceVersions.length > 0 &&
	except !== "serviceVersions"
		? CH.notInList($.ServiceVersion, opts.excludedServiceVersions)
		: undefined,
]

// Top Errors groups the canonical `error_events` rows by the ingest-computed
// `FingerprintHash` (the same identity the Issues system uses) and labels them
// with the stored `ErrorLabel`. The error identity is the stable fingerprint
// hash (string), not a query-time heuristic — see materializations.ts /
// fingerprint.ts for how the hash + label are derived.

/**
 * Error identities that violate the "every failure is a namespaced tagged error" policy: labels
 * outside the org's own namespace (library tags such as `AI.Error`, bare `Error`), plus the
 * markers Maple emits when a request ended in a 5xx or the unexpected-error envelope.
 */
export interface UnexpectedIdentityFilter {
	readonly namespacePrefix: string
	readonly markerLabels: readonly string[]
}

export const DEFAULT_ERROR_NAMESPACE_PREFIX = "@maple/"

export const UNEXPECTED_IDENTITY_MARKERS: readonly string[] = [
	// The SDK's marker for a server span whose handler rendered a 5xx (the
	// Worker bridge answers a defect that way); the api's own marker before it.
	"HttpServerErrorResponse",
	"@maple/api/http/Http5xxResponseError",
	"@maple/http/v2/UnexpectedError",
	"@maple/http/v1/V1UnexpectedError",
]

export interface ErrorsByTypeOpts extends ErrorsSharedFilters {
	rootOnly?: boolean | undefined
	fingerprintHashes?: readonly string[] | undefined
	unexpectedIdentity?: UnexpectedIdentityFilter | undefined
	limit?: number | undefined
}

export interface ErrorsByTypeOutput {
	readonly fingerprintHash: string
	readonly errorLabel: string
	readonly sampleMessage: string
	readonly count: number
	readonly affectedServicesCount: number
	/** Up to three of the services that raised it, sorted; `affectedServicesCount` has the total. */
	readonly serviceNames: readonly string[]
	readonly firstSeen: DateTime.Utc
	readonly lastSeen: DateTime.Utc
}

/** How many service names a by-type row carries; enough to name a small blast radius. */
const ERRORS_BY_TYPE_SERVICE_NAMES = 3

export function errorsByTypeQuery(opts: ErrorsByTypeOpts) {
	return from(errorEventsTableForRecentScan(opts))
		.select(($) => ({
			fingerprintHash: CH.toString_($.FingerprintHash),
			errorLabel: CH.any_($.ErrorLabel),
			sampleMessage: CH.any_($.StatusMessage),
			count: CH.count(),
			affectedServicesCount: CH.uniq($.ServiceName),
			serviceNames: CH.arraySort(
				CH.groupUniqArrayIf(ERRORS_BY_TYPE_SERVICE_NAMES)($.ServiceName, $.ServiceName.neq("")),
			),
			firstSeen: CH.min_($.Timestamp),
			lastSeen: CH.max_($.Timestamp),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			CH.whenTrue(!!opts.rootOnly, () => $.ParentSpanId.eq("")),
			...sharedFilterConditions($, opts),
			opts.fingerprintHashes !== undefined && opts.fingerprintHashes.length > 0
				? fingerprintHashIn($.FingerprintHash, opts.fingerprintHashes)
				: undefined,
			opts.unexpectedIdentity
				? $.ErrorLabel.notLike(`${likeLiteral(opts.unexpectedIdentity.namespacePrefix)}%`).or(
						CH.inList($.ErrorLabel, opts.unexpectedIdentity.markerLabels),
					)
				: undefined,
		])
		.groupBy("fingerprintHash")
		.orderBy(["count", "desc"])
		.limit(opts.limit ?? 50)
		.format("JSON")
}

export interface ErrorsTimeseriesOpts {
	fingerprintHash: string
	services?: readonly string[] | undefined
}

export interface ErrorsTimeseriesOutput {
	readonly bucket: DateTime.Utc
	readonly count: number
}

export function errorsTimeseriesQuery(opts: ErrorsTimeseriesOpts) {
	return from(Datasources.errorEvents)
		.select(($) => ({
			bucket: CH.toStartOfInterval($.Timestamp, param.int("bucketSeconds")),
			count: CH.count(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			fingerprintHashEq($.FingerprintHash, opts.fingerprintHash),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			opts.services !== undefined && opts.services.length > 0
				? CH.inList($.ServiceName, opts.services)
				: undefined,
		])
		.groupBy("bucket")
		.orderBy(["bucket", "asc"])
		.format("JSON")
}

// `errorsTimeseriesQuery` answers "how did this one fingerprint behave"; the
// unified errors list needs the same shape for every row it is about to draw,
// and one request per row would be 50 round trips. Rows come back tall
// (fingerprint x bucket) and are pivoted client-side — a wide `groupArray` of
// pairs would have to be re-sorted there anyway, since aggregate state merge
// order is not the input order.
//
// Fingerprint-filtered, so this rides `error_events`' (OrgId, FingerprintHash,
// Timestamp) key rather than scanning the window.

export interface ErrorsSparkOpts extends ErrorsSharedFilters {
	fingerprintHashes: readonly string[]
}

export const ErrorsSparkOutputSchema = Schema.Struct({
	fingerprintHash: Schema.String,
	bucket: DateTimeUtcFromWarehouse,
	count: CHNumber,
})
export type ErrorsSparkOutput = typeof ErrorsSparkOutputSchema.Type

export function errorsSparkQuery(opts: ErrorsSparkOpts) {
	return from(Datasources.errorEvents)
		.select(($) => ({
			// Identity UInt64: unwrapped it corrupts above 2^53.
			fingerprintHash: CH.toString_($.FingerprintHash),
			bucket: CH.toStartOfInterval($.Timestamp, param.int("bucketSeconds")),
			count: CH.count(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			fingerprintHashIn($.FingerprintHash, opts.fingerprintHashes),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			...sharedFilterConditions($, opts),
		])
		.groupBy("fingerprintHash", "bucket")
		.orderBy(["bucket", "asc"])
		.format("JSON")
}

/**
 * Span attribute keys the waterfall / timeline / flow views actually read
 * (via `getHttpInfo` + `getCacheInfo`). The hierarchy query projects only
 * these instead of the full `SpanAttributes` map — selecting the full map for
 * every span in a wide trace materializes hundreds of MB of JSON and blows the
 * query memory limit. The full map is loaded lazily per-span by `spanDetailQuery`.
 */
const TREE_SPAN_ATTR_KEYS = [
	"http.method",
	"http.request.method",
	"http.route",
	"url.full",
	"http.url",
	"server.address",
	"net.peer.name",
	"url.path",
	"url.template",
	"http.target",
	// What the sender hid: the header says "path redacted" instead of showing a bare host.
	"maple.redacted.keys",
	"http.status_code",
	"http.response.status_code",
	"cache.system",
	"cache.result",
	"cache.name",
	"cache.operation",
	"cache.lookup_performed",
	// Generic OpenTelemetry database-client spans — the `db.system.name` signal
	// (with the legacy `db.system` fallback) lets the trace views detect a DB
	// span and render its summary badge without waiting for the per-span lazy
	// detail fetch. The full `db.*` field set (namespace, operation, rows,
	// server, …) is loaded lazily by `spanDetailQuery` for the detail panel.
	"db.system.name",
	"db.system",
	// Cloudflare Workers Observability, read by `detectPlatform` (domain) to mark
	// Worker spans and render the edge-location + outcome badges in the tree
	// views. The full set (ray id, cpu/wall time, script version, geo city) is
	// lazy-loaded per-span by `spanDetailQuery` for the detail panel.
	"cloud.platform",
	"cloudflare.colo",
	"faas.invoked_region",
	"cloudflare.outcome",
	// The waterfall's technology icon: what the span called, beyond `db.system`.
	"messaging.system",
	"rpc.system",
	"gen_ai.provider.name",
	"gen_ai.system",
] as const

/**
 * Resource attribute keys the trace detail reads: the header's env and commit, and the
 * runtime, SDK and platform behind each service's mark in the waterfall. Everything else in
 * `ResourceAttributes` is loaded lazily by `spanDetailQuery`.
 */
const TREE_RESOURCE_ATTR_KEYS = [
	"deployment.environment",
	"vcs.ref.head.revision",
	"process.runtime.name",
	"telemetry.sdk.language",
	"telemetry.sdk.name",
	"cloud.platform",
] as const

/**
 * Hard cap on spans returned for one trace. A waterfall with more than a few
 * thousand rows is unrenderable, and pathological traces (hundreds of thousands
 * of spans) otherwise produce a response large enough to stall the API. The cap
 * keeps the earliest spans (ORDER BY StartTime ASC) so the root and its subtree
 * stay connected.
 */
export const SPAN_HIERARCHY_MAX_SPANS = 5_000

export interface SpanHierarchyOpts {
	traceId: string
	spanId?: string | undefined
	/**
	 * When true, the generated SQL adds `Timestamp BETWEEN startTime AND endTime`
	 * filters using parameter placeholders. Callers must then pass `startTime`
	 * and `endTime` to `compile()`. Without this, ClickHouse cannot prune
	 * partitions and scans the full retention window for the trace ID.
	 */
	narrowByTime?: boolean
}

export interface SpanHierarchyOutput {
	readonly traceId: string
	readonly spanId: string
	readonly parentSpanId: string
	readonly spanName: string
	readonly serviceName: string
	readonly spanKind: string
	readonly durationMs: number
	readonly startTime: DateTime.Utc
	readonly statusCode: string
	readonly statusMessage: string
	readonly spanAttributes: string
	readonly resourceAttributes: string
	readonly relationship: string
}

export function spanHierarchyQuery(opts: SpanHierarchyOpts) {
	return (
		from(Datasources.traces)
			.select(($) => {
				// HTTP span name rewriting: "http.server GET" + route → "GET /api/users".
				// Shared with the materialized view and the trace-list span-name filter.
				const httpRewriteExpr = httpDisplaySpanName(
					$.SpanName,
					$.SpanAttributes.get("http.route"),
					$.SpanAttributes.get("url.path"),
				)

				const relationshipExpr = opts.spanId
					? CH.if_($.SpanId.eq(opts.spanId), CH.lit("target"), CH.lit("related"))
					: CH.lit("related")

				return {
					traceId: $.TraceId,
					spanId: $.SpanId,
					parentSpanId: $.ParentSpanId,
					spanName: httpRewriteExpr,
					// The stored name, which span-name filters match; `spanName` may be rewritten.
					rawSpanName: $.SpanName,
					serviceName: $.ServiceName,
					spanKind: $.SpanKind,
					durationMs: $.Duration.div(1000000),
					startTime: $.Timestamp,
					statusCode: $.StatusCode,
					statusMessage: $.StatusMessage,
					// Trimmed maps — only the keys the tree views render. Full maps are
					// fetched per-span on demand via spanDetailQuery.
					spanAttributes: CH.toJSONString(
						buildProjectedMapExpr(TREE_SPAN_ATTR_KEYS, "SpanAttributes"),
					),
					resourceAttributes: CH.toJSONString(
						buildProjectedMapExpr(TREE_RESOURCE_ATTR_KEYS, "ResourceAttributes"),
					),
					relationship: relationshipExpr,
				}
			})
			.where(($) => [
				$.TraceId.eq(opts.traceId),
				$.OrgId.eq(orgIdParam),
				inTraces((id) => id.eq(opts.traceId), opts.narrowByTime ? paramTraceWindow() : undefined),
				CH.whenTrue(!!opts.narrowByTime, () => $.Timestamp.gte(param.dateTime("startTime"))),
				CH.whenTrue(!!opts.narrowByTime, () => $.Timestamp.lte(param.dateTime("endTime"))),
			])
			// ORDER BY + LIMIT bounds pathological traces — the earliest spans keep
			// the root subtree connected. buildSpanTree (web) re-sorts children anyway.
			.orderBy(["startTime", "asc"])
			// One sentinel row past the cap: a reader that gets it trims it and knows the trace was cut.
			.limit(Num.increment(SPAN_HIERARCHY_MAX_SPANS))
			.format("JSON")
	)
}

export interface TraceSpanCountOutput {
	readonly spanCount: number
}

/**
 * How many spans a trace stores, for a hierarchy read that hit `SPAN_HIERARCHY_MAX_SPANS`.
 * Seeked like `spanHierarchyQuery` and reads only key columns, so it stays cheap on a
 * trace too wide to return.
 */
export function traceSpanCountQuery(opts: Pick<SpanHierarchyOpts, "traceId" | "narrowByTime">) {
	return from(Datasources.traces)
		.select(() => ({ spanCount: CH.count() }))
		.where(($) => [
			$.TraceId.eq(opts.traceId),
			$.OrgId.eq(orgIdParam),
			inTraces((id) => id.eq(opts.traceId), opts.narrowByTime ? paramTraceWindow() : undefined),
			CH.whenTrue(!!opts.narrowByTime, () => $.Timestamp.gte(param.dateTime("startTime"))),
			CH.whenTrue(!!opts.narrowByTime, () => $.Timestamp.lte(param.dateTime("endTime"))),
		])
		.format("JSON")
}

export interface SpanDetailOpts {
	traceId: string
	spanId: string
	/**
	 * When true, adds `Timestamp BETWEEN startTime AND endTime` filters so
	 * ClickHouse can prune partitions. Callers must then pass `startTime` /
	 * `endTime` to `compile()`.
	 */
	narrowByTime?: boolean
}

export interface SpanDetailOutput {
	readonly traceId: string
	readonly spanId: string
	readonly parentSpanId: string
	readonly spanName: string
	/** The stored `SpanName`, before the HTTP display rewrite. */
	readonly rawSpanName: string
	readonly serviceName: string
	readonly spanKind: string
	readonly durationMs: number
	readonly startTime: DateTime.Utc
	readonly statusCode: string
	readonly statusMessage: string
	readonly spanAttributes: string
	readonly resourceAttributes: string
	/** W3C `tracestate` of the span's own context. */
	readonly traceState: string
	/** How many population spans this stored row stands for (1 when unsampled). */
	readonly sampleRate: number
	readonly resourceSchemaUrl: string
	readonly scopeSchemaUrl: string
	readonly scopeName: string
	readonly scopeVersion: string
	readonly scopeAttributes: string
	/** The span's own start, rendered like the event timestamps so offsets keep ns precision. */
	readonly spanStart: string
	/** Parallel JSON arrays, one entry per event: zip with `parseSpanEvents`. */
	readonly eventsTimestamp: string
	readonly eventsName: string
	readonly eventsAttributes: string
	/** Parallel JSON arrays, one entry per link: zip with `parseSpanLinks`. */
	readonly linksTraceId: string
	readonly linksSpanId: string
	readonly linksTraceState: string
	readonly linksAttributes: string
}

/**
 * Point lookup for everything one span stores that the trimmed `spanHierarchyQuery`
 * leaves out: the full attribute maps, its events and links, scope and sampling.
 * Seeked through `trace_index` like the hierarchy, so the row is read once.
 */
export function spanDetailQuery(opts: SpanDetailOpts) {
	return from(Datasources.traces)
		.select(($) => ({
			traceId: $.TraceId,
			spanId: $.SpanId,
			parentSpanId: $.ParentSpanId,
			spanName: httpDisplaySpanName(
				$.SpanName,
				$.SpanAttributes.get("http.route"),
				$.SpanAttributes.get("url.path"),
			),
			rawSpanName: $.SpanName,
			serviceName: $.ServiceName,
			spanKind: $.SpanKind,
			durationMs: $.Duration.div(1000000),
			startTime: $.Timestamp,
			statusCode: $.StatusCode,
			statusMessage: $.StatusMessage,
			spanAttributes: CH.toJSONString($.SpanAttributes),
			resourceAttributes: CH.toJSONString($.ResourceAttributes),
			traceState: $.TraceState,
			sampleRate: $.SampleRate,
			resourceSchemaUrl: $.ResourceSchemaUrl,
			scopeSchemaUrl: $.ScopeSchemaUrl,
			scopeName: $.ScopeName,
			scopeVersion: $.ScopeVersion,
			scopeAttributes: CH.toJSONString($.ScopeAttributes),
			spanStart: CH.toString_($.Timestamp),
			eventsTimestamp: CH.toJSONString($.EventsTimestamp),
			eventsName: CH.toJSONString($.EventsName),
			eventsAttributes: CH.toJSONString($.EventsAttributes),
			linksTraceId: CH.toJSONString($.LinksTraceId),
			linksSpanId: CH.toJSONString($.LinksSpanId),
			linksTraceState: CH.toJSONString($.LinksTraceState),
			linksAttributes: CH.toJSONString($.LinksAttributes),
		}))
		.where(($) => [
			$.TraceId.eq(opts.traceId),
			$.SpanId.eq(opts.spanId),
			$.OrgId.eq(orgIdParam),
			inTraces((id) => id.eq(opts.traceId), opts.narrowByTime ? paramTraceWindow() : undefined),
			CH.whenTrue(!!opts.narrowByTime, () => $.Timestamp.gte(param.dateTime("startTime"))),
			CH.whenTrue(!!opts.narrowByTime, () => $.Timestamp.lte(param.dateTime("endTime"))),
		])
		.limit(1)
		.format("JSON")
}

export interface SpanEventsByTraceOutput {
	readonly spanId: string
	/** The span's own start, rendered like the event timestamps so offsets keep ns precision. */
	readonly spanStart: string
	readonly eventsTimestamp: string
	readonly eventsName: string
}

const notEmpty = defineCondFn<[CH.Expr<ReadonlyArray<string>>]>("notEmpty")

/**
 * Event times and names for the spans of one trace that recorded any, for the
 * timeline markers. Attributes stay on `spanDetailQuery`, loaded per span.
 * Seeked through `trace_index`; the trace's own `startTime`/`endTime` window
 * also prunes partitions.
 */
export function spanEventsByTraceQuery(opts: { traceId: string; limit?: number }) {
	return (
		from(Datasources.traces)
			.select(($) => ({
				spanId: $.SpanId,
				spanStart: CH.toString_($.Timestamp),
				eventsTimestamp: CH.toJSONString($.EventsTimestamp),
				eventsName: CH.toJSONString($.EventsName),
			}))
			.where(($) => [
				$.OrgId.eq(orgIdParam),
				$.Timestamp.gte(param.dateTime("startTime")),
				$.Timestamp.lte(param.dateTime("endTime")),
				$.TraceId.eq(opts.traceId),
				inTraces((id) => id.eq(opts.traceId), paramTraceWindow()),
				notEmpty($.EventsName),
			])
			// Earliest first, like `spanHierarchyQuery`, so the cap keeps the spans the timeline shows.
			// `spanStart` is fixed-width DateTime64 text, so it sorts in time order.
			.orderBy(["spanStart", "asc"])
			.limit(opts.limit ?? SPAN_HIERARCHY_MAX_SPANS)
			.format("JSON")
	)
}

/** Event names kept per span by {@link traceSpanSignalsQuery}; `eventCount` still counts all. */
export const TRACE_SIGNALS_EVENT_NAMES = 8
/** Characters kept of each of those names. */
export const TRACE_SIGNALS_EVENT_NAME_CHARS = 120
/** Characters kept of an exception event's type and message. */
export const TRACE_SIGNALS_EXCEPTION_CHARS = 300

export interface TraceSpanSignalsOutput {
	readonly spanId: string
	/** The span's own start; only orders the rows like `spanHierarchyQuery`. */
	readonly spanStart: string
	/** How many population spans the stored row stands for; 1 when unsampled. */
	readonly sampleRate: number
	readonly eventCount: number
	/** JSON array of the first {@link TRACE_SIGNALS_EVENT_NAMES} event names, in stored order. */
	readonly eventNames: string
	readonly exceptionCount: number
	/** `exception.type` and `exception.message` of the first exception event, clipped; empty when none. */
	readonly exceptionType: string
	readonly exceptionMessage: string
}

const firstExceptionAttribute = (key: string) =>
	CH.rawExpr<string>(
		`substring(arrayFirst((a, n) -> n = 'exception', EventsAttributes, EventsName)['${key}'], 1, ${TRACE_SIGNALS_EXCEPTION_CHARS})`,
		T.string,
	)

/**
 * What the trimmed `spanHierarchyQuery` leaves out and an agent needs per span: how many
 * events it recorded, its first exception, and its sampling weight. One row per span that
 * has events or was sampled, seeked, ordered and capped like the hierarchy.
 */
export function traceSpanSignalsQuery(opts: Pick<SpanHierarchyOpts, "traceId" | "narrowByTime">) {
	return from(Datasources.traces)
		.select(($) => ({
			spanId: $.SpanId,
			spanStart: CH.toString_($.Timestamp),
			sampleRate: $.SampleRate,
			eventCount: CH.rawExpr<number>("toUInt32(length(EventsName))", T.uint32),
			eventNames: CH.rawExpr<string>(
				`toJSONString(arrayMap(n -> substring(n, 1, ${TRACE_SIGNALS_EVENT_NAME_CHARS}), arraySlice(EventsName, 1, ${TRACE_SIGNALS_EVENT_NAMES})))`,
				T.string,
			),
			exceptionCount: CH.rawExpr<number>("toUInt32(countEqual(EventsName, 'exception'))", T.uint32),
			exceptionType: firstExceptionAttribute("exception.type"),
			exceptionMessage: firstExceptionAttribute("exception.message"),
		}))
		.where(($) => [
			$.TraceId.eq(opts.traceId),
			$.OrgId.eq(orgIdParam),
			inTraces((id) => id.eq(opts.traceId), opts.narrowByTime ? paramTraceWindow() : undefined),
			CH.whenTrue(!!opts.narrowByTime, () => $.Timestamp.gte(param.dateTime("startTime"))),
			CH.whenTrue(!!opts.narrowByTime, () => $.Timestamp.lte(param.dateTime("endTime"))),
			CH.or(notEmpty($.EventsName), $.SampleRate.gt(1)),
		])
		.orderBy(["spanStart", "asc"])
		.limit(Num.increment(SPAN_HIERARCHY_MAX_SPANS))
		.format("JSON")
}

export interface TraceTimeProbeOutput {
	readonly traceId: string
	/** The trace's first span start. */
	readonly timestamp: DateTime.Utc
	/** The trace's last span start, so a window can cover a trace longer than its padding. */
	readonly endTimestamp: DateTime.Utc
}

/**
 * First and last span start of a trace, aggregated over its `trace_index` rows (one per
 * service and 5-minute bucket; sorted `(OrgId, TraceId, ...)`, one granule per daily
 * partition). No row when the trace is unknown.
 */
export function traceTimeProbeQuery(opts: { traceId: string }) {
	return from(Datasources.traceIndex)
		.select(($) => ({
			traceId: $.TraceId,
			timestamp: CH.min_($.MinTimestamp),
			endTimestamp: CH.max_($.MaxTimestamp),
		}))
		.where(($) => [$.TraceId.eq(opts.traceId), $.OrgId.eq(orgIdParam)])
		.groupBy("traceId")
		.limit(1)
		.format("JSON")
}

/**
 * {@link traceTimeProbeQuery} over the rows whose last span is at or after the `startTime`
 * param (with `endBounded`, whose first is before `endTime`), so tiered probes never overlap.
 * Rows before the bound are not seen, so `timestamp` is a lower bound only past it.
 * The `Bucket` bounds are implied by those and let the read skip the other days' partitions.
 */
export function recentTraceTimeProbeQuery(opts: { traceId: string; endBounded?: boolean }) {
	return traceTimeProbeQuery(opts).where(($) => [
		$.MaxTimestamp.gte(param.dateTime("startTime")),
		$.Bucket.gte(traceBucketOf(param.dateTime("startTime"))),
		CH.whenTrue(opts.endBounded === true, () =>
			$.MinTimestamp.lt(param.dateTime("endTime")).and(
				$.Bucket.lt(asDateTime64(param.dateTime("endTime"))),
			),
		),
	])
}

// Both count root spans over the window. When `trace_facets_hourly` carries the
// filters, its whole hours answer the interior and `trace_list_mv` only the
// partial hour at each end (`rollup-splice`); otherwise `trace_list_mv` answers
// the whole window through the same union.

export interface TracesDurationStatsOpts {
	serviceName?: string | undefined
	spanName?: string | undefined
	hasError?: boolean | undefined
	minDurationMs?: number | undefined
	maxDurationMs?: number | undefined
	httpMethod?: string | undefined
	httpStatusCode?: string | undefined
	deploymentEnv?: string | undefined
	namespace?: string
	/**
	 * Multi-value spellings, compiled to `IN (...)` against trace_list_mv's
	 * pre-extracted columns. Each wins over its scalar counterpart when non-empty.
	 */
	serviceNames?: readonly string[] | undefined
	spanNames?: readonly string[] | undefined
	httpMethods?: readonly string[] | undefined
	httpStatusCodes?: readonly string[] | undefined
	deploymentEnvs?: readonly string[] | undefined
	namespaces?: readonly string[] | undefined
	matchModes?:
		| {
				serviceName?: "contains" | undefined
				spanName?: "contains" | undefined
				deploymentEnv?: "contains" | undefined
				serviceNamespace?: "contains" | undefined
		  }
		| undefined
	/** Read only `trace_list_mv`: for clusters that have not applied migration 0034. */
	rawOnly?: boolean
	/** The root span's kind and status code, in the stored spelling (`Client`, `Error`). */
	rootSpanKind?: string | undefined
	rootStatusCode?: string | undefined
}

/** The facet dimensions, spelled the same on `trace_list_mv` and `trace_facets_hourly`. */
type TraceFacetColumns = Pick<
	typeof Datasources.traceListMv.columns,
	| "ServiceName"
	| "SpanName"
	| "HttpMethod"
	| "HttpStatusCode"
	| "DeploymentEnv"
	| "ServiceNamespace"
	| "HasError"
>

function traceFacetDimensionConditions(
	$: ColumnAccessor<TraceFacetColumns>,
	opts: TracesDurationStatsOpts,
): Array<CH.Condition | undefined> {
	const mm = opts.matchModes
	const services = inclusionValues(opts.serviceName, opts.serviceNames)
	const spanNames = inclusionValues(opts.spanName, opts.spanNames)
	const httpMethods = inclusionValues(opts.httpMethod, opts.httpMethods)
	const httpStatusCodes = inclusionValues(opts.httpStatusCode, opts.httpStatusCodes)
	const envs = inclusionValues(opts.deploymentEnv, opts.deploymentEnvs)
	const namespaces = inclusionValues(opts.namespace, opts.namespaces)

	return [
		CH.when(services, (v: readonly string[]) =>
			matchOrIn($.ServiceName, v, mm?.serviceName === "contains"),
		),
		CH.when(spanNames, (v: readonly string[]) => matchOrIn($.SpanName, v, mm?.spanName === "contains")),
		CH.whenTrue(!!opts.hasError, () => $.HasError.eq(1)),
		CH.when(httpMethods, (v: readonly string[]) => inclusionCondition($.HttpMethod, v)),
		CH.when(httpStatusCodes, (v: readonly string[]) => inclusionCondition($.HttpStatusCode, v)),
		CH.when(envs, (v: readonly string[]) =>
			matchOrIn($.DeploymentEnv, v, mm?.deploymentEnv === "contains"),
		),
		CH.when(namespaces, (v: readonly string[]) =>
			matchOrIn($.ServiceNamespace, v, mm?.serviceNamespace === "contains"),
		),
	]
}

/**
 * Whether `trace_facets_hourly` can answer the whole-hour interior. It keeps the
 * facet dimensions and nothing finer, so a duration bound or an attribute
 * filter, which each need the individual root span, reads `trace_list_mv` for
 * the whole window.
 */
export function canUseTraceFacetsRollup(
	opts: TracesDurationStatsOpts & {
		readonly attributeFilterKey?: string | undefined
		readonly resourceFilterKey?: string | undefined
	},
): boolean {
	return (
		!opts.rawOnly &&
		// The rollup keeps neither the root's kind nor its status code.
		opts.rootSpanKind === undefined &&
		opts.rootStatusCode === undefined &&
		opts.minDurationMs == null &&
		opts.maxDurationMs == null &&
		!opts.attributeFilterKey &&
		!opts.resourceFilterKey
	)
}

/**
 * The first hour `trace_facets_hourly` answers: the window's first whole hour, or the oldest
 * day the rollup's TTL surely still holds, whichever is later. Epoch arithmetic keeps it in UTC.
 */
const TRACE_FACETS_ROLLUP_START = `greatest(${hourGrain.firstFullBucket}, toDateTime(intDiv(toUnixTimestamp(now()), 86400) * 86400 - ${Num.multiply(Num.decrement(Datasources.TRACE_FACETS_HOURLY_RETENTION_DAYS), 86400)}))`

/** `trace_list_mv` rows the rollup does not answer: its expired hours and the partial end hours. */
const traceFacetsRawEdgeCondition = (): CH.Condition =>
	CH.rawCond(`(Timestamp < ${TRACE_FACETS_ROLLUP_START} OR Timestamp >= ${hourGrain.endFloor})`)

/** `trace_list_mv` rows in the window, narrowed to the partial end hours when the rollup has the rest. */
function traceListWindowConditions(
	$: ColumnAccessor<typeof Datasources.traceListMv.columns>,
	opts: TracesFacetsOpts,
) {
	return [
		$.OrgId.eq(orgIdParam),
		$.Timestamp.gte(utcSecondsParam("startTime")),
		$.Timestamp.lte(utcSecondsParam("endTime")),
		...traceFacetDimensionConditions($, opts),
		CH.when(opts.minDurationMs, (v: number) => $.Duration.gte(Num.multiply(v, 1000000))),
		CH.when(opts.maxDurationMs, (v: number) => $.Duration.lte(Num.multiply(v, 1000000))),
		CH.when(opts.rootSpanKind, (v: string) => $.SpanKind.eq(v)),
		CH.when(opts.rootStatusCode, (v: string) => $.StatusCode.eq(v)),
		CH.whenTrue(canUseTraceFacetsRollup(opts), traceFacetsRawEdgeCondition),
	]
}

function traceFacetsHourlyInteriorConditions(
	$: ColumnAccessor<typeof Datasources.traceFacetsHourly.columns>,
	opts: TracesDurationStatsOpts,
) {
	return [
		$.OrgId.eq(orgIdParam),
		// The exact complement of `traceFacetsRawEdgeCondition`.
		$.Hour.gte(CH.rawExpr(TRACE_FACETS_ROLLUP_START, T.dateTime)),
		$.Hour.lt(CH.rawExpr(hourGrain.endFloor, T.dateTime)),
		...traceFacetDimensionConditions($, opts),
	]
}

export interface TracesDurationStatsOutput {
	readonly minDurationMs: number
	readonly maxDurationMs: number
	readonly p50DurationMs: number
	readonly p95DurationMs: number
}

export function tracesDurationStatsQuery(
	opts: TracesDurationStatsOpts,
): CHQuery<ColumnDefs, TracesDurationStatsOutput> {
	// Each tier reports its row count beside its extremes: an aggregate over an
	// empty tier returns 0 rather than nothing, and that 0 must not win the
	// outer `min`. The t-digest states merge across tiers; an empty one is inert.
	const raw = from(Datasources.traceListMv)
		.select(($) => ({
			traceCount: CH.count(),
			durationMin: CH.min_($.Duration),
			durationMax: CH.max_($.Duration),
			durationQuantiles: CH.rawExpr("quantilesTDigestState(0.5, 0.95)(Duration)", T.string),
		}))
		.where(($) => traceListWindowConditions($, opts))
	const hourly = () =>
		from(Datasources.traceFacetsHourly)
			.select(($) => ({
				traceCount: CH.sum($.TraceCount),
				durationMin: CH.min_($.DurationMin),
				durationMax: CH.max_($.DurationMax),
				durationQuantiles: CH.rawExpr(
					"quantilesTDigestMergeState(0.5, 0.95)(DurationQuantiles)",
					T.string,
				),
			}))
			.where(($) => traceFacetsHourlyInteriorConditions($, opts))

	const quantiles = "quantilesTDigestMerge(0.5, 0.95)(durationQuantiles)"
	return fromUnion(
		canUseTraceFacetsRollup(opts) ? unionAll(raw, hourly()) : unionAll(raw),
		"duration_tiers",
	)
		.select(() => ({
			minDurationMs: CH.rawExpr("minIf(durationMin, traceCount > 0) / 1000000", T.float64),
			maxDurationMs: CH.rawExpr("maxIf(durationMax, traceCount > 0) / 1000000", T.float64),
			p50DurationMs: finiteOrZero(CH.rawExpr(`arrayElement(${quantiles}, 1) / 1000000`, T.float64)),
			p95DurationMs: finiteOrZero(CH.rawExpr(`arrayElement(${quantiles}, 2) / 1000000`, T.float64)),
		}))
		.format("JSON")
}

export type TracesFacetDimension =
	| "service"
	| "spanName"
	| "httpMethod"
	| "httpStatus"
	| "deploymentEnv"
	| "serviceNamespace"

export interface TracesFacetsOpts extends TracesDurationStatsOpts {
	attributeFilterKey?: string | undefined
	attributeFilterValue?: string | undefined
	attributeFilterValueMatchMode?: "contains" | undefined
	resourceFilterKey?: string | undefined
	resourceFilterValue?: string | undefined
	resourceFilterValueMatchMode?: "contains" | undefined
	attributeIndexMode?: AttributeIndexMode
	/** When set, compile only this dimension's UNION branch (single-list consumers). */
	facet?: TracesFacetDimension | undefined
}

export type TracesFacetsOutput = FacetOutput

/** The String-typed columns of a table — a facet name is one of those, and a
 *  facet over a `UInt64` would be a number in a field the wire calls a string. */
type StringColumn<Cols extends ColumnDefs> = {
	// Both ways, so a branded id (`OrgId`) is not a plain string column.
	[K in keyof Cols & string]: Cols[K] extends T.CHString ? (T.CHString extends Cols[K] ? K : never) : never
}[keyof Cols & string]

const traceFacetDimensions = {
	service: "ServiceName",
	spanName: "SpanName",
	httpMethod: "HttpMethod",
	httpStatus: "HttpStatusCode",
	deploymentEnv: "DeploymentEnv",
	serviceNamespace: "ServiceNamespace",
} as const satisfies Record<
	TracesFacetDimension,
	StringColumn<typeof Datasources.traceListMv.columns> &
		StringColumn<typeof Datasources.traceFacetsHourly.columns>
>

const traceFacetLimit = (facet: TracesFacetDimension) => (facet === "service" ? 50 : 20)

/** One exact frequency map per dimension, truncated only after all matching roots have been counted. */
function filteredFacetValues(facet: TracesFacetDimension) {
	const counts = `sumMap([${traceFacetDimensions[facet]}], [toUInt64(1)])`
	const pairs = `arrayZip(${counts}.1, ${counts}.2)`
	const values = facet === "service" ? pairs : `arrayFilter(x -> x.1 != '', ${pairs})`
	const limit = traceFacetLimit(facet)
	const top = `arraySlice(arrayPartialReverseSort(x -> x.2, ${limit}, ${values}), 1, ${limit})`
	return `arrayMap(x -> ('${facet}', x.1, x.2), ${top})`
}

export function tracesFacetsQuery(opts: TracesFacetsOpts): CHUnionQuery<TracesFacetsOutput> {
	// Either attribute can match a downstream span. Intersect by trace id, keeping
	// the typically selective resource lookup inside the span lookup so a broad
	// span match does not build a second large set of unrelated ids.
	const attributeIds = (
		map: "SpanAttributes" | "ResourceAttributes",
		filter: AttributeFilter,
		resourceIds?: CHQuery<ColumnDefs, { traceId: string }>,
	) => {
		// A span field (kind, status) is the root's, as in the trace list the counts sit above.
		const rootField = map === "SpanAttributes" && Option.isSome(spanFieldOf(filter.key))
		return from(Datasources.traces)
			.select((t) => ({ traceId: t.TraceId }))
			.where((t) => [
				t.OrgId.eq(orgIdParam),
				t.Timestamp.gte(param.dateTime("startTime")),
				t.Timestamp.lte(param.dateTime("endTime")),
				buildAttrFilterCondition(filter, map, opts.attributeIndexMode),
				rootField ? t.ParentSpanId.eq("") : undefined,
				resourceIds && inSubquery(t.TraceId, resourceIds),
			])
	}

	const resourceIds = opts.resourceFilterKey
		? attributeIds("ResourceAttributes", {
				key: opts.resourceFilterKey,
				value: opts.resourceFilterValue ?? "",
				mode: opts.resourceFilterValueMatchMode ?? "equals",
			})
		: undefined

	const ids = opts.attributeFilterKey
		? attributeIds(
				"SpanAttributes",
				{
					key: opts.attributeFilterKey,
					value: opts.attributeFilterValue ?? "",
					mode: opts.attributeFilterValueMatchMode ?? "equals",
				},
				resourceIds,
			)
		: resourceIds
	const rawWhere = ($: ColumnAccessor<typeof Datasources.traceListMv.columns>) => [
		...traceListWindowConditions($, opts),
		ids && inSubquery($.TraceId, ids),
	]

	// An attribute lookup can scan the entire span window. Repeating it in seven
	// UNION branches dominates this query. Expand only the bounded result arrays,
	// including the single error count even when there were no matching roots.
	if (ids && !opts.facet) {
		const arrays = Arr.map(Rec.keys(traceFacetDimensions), filteredFacetValues)
		const rows = from(Datasources.traceListMv)
			.select(() => ({
				facet: CH.untypedExpr(
					`arrayJoin(arrayConcat(${Arr.join(arrays, ", ")}, [('errorCount', 'error', countIf(HasError = 1))]))`,
				),
			}))
			.where(rawWhere)
		return unionAll(
			fromQuery(rows, "trace_facets").select(() => ({
				name: CH.rawExpr<string>("facet.2", T.string),
				count: CH.rawExpr<number>("facet.3", T.uint64),
				facetType: CH.rawExpr<string>("facet.1", T.string),
			})),
		).format("JSON")
	}

	// `colName` is a real column of both tiers, so the accessor already knows how
	// it decodes — naming it as a `dynamicColumn` threw that away and cost every
	// facet branch its row schema.
	const makeFacetQuery = (facetType: TracesFacetDimension) => {
		const colName = traceFacetDimensions[facetType]
		const dropEmpty = facetType !== "service"
		const raw = from(Datasources.traceListMv)
			.select(($) => ({ name: $[colName], count: CH.count() }))
			.where(($) => [...rawWhere($), CH.whenTrue(dropEmpty, () => $[colName].neq(""))])
			.groupBy("name")
		const hourly = () =>
			from(Datasources.traceFacetsHourly)
				.select(($) => ({ name: $[colName], count: CH.sum($.TraceCount) }))
				.where(($) => [
					...traceFacetsHourlyInteriorConditions($, opts),
					CH.whenTrue(dropEmpty, () => $[colName].neq("")),
				])
				.groupBy("name")
		return fromUnion(
			canUseTraceFacetsRollup(opts) ? unionAll(raw, hourly()) : unionAll(raw),
			`${facetType}_tiers`,
		)
			.select(($) => ({
				name: $.name,
				count: CH.sum($.count),
				facetType: CH.lit(facetType),
			}))
			.groupBy("name")
			.orderBy(["count", "desc"])
			.limit(traceFacetLimit(facetType))
	}

	const errorCountQuery = () => {
		const raw = from(Datasources.traceListMv)
			.select(() => ({ count: CH.count() }))
			.where(($) => [...rawWhere($), $.HasError.eq(1)])
		const hourly = () =>
			from(Datasources.traceFacetsHourly)
				.select(($) => ({ count: CH.sum($.TraceCount) }))
				.where(($) => [...traceFacetsHourlyInteriorConditions($, opts), $.HasError.eq(1)])
		return fromUnion(
			canUseTraceFacetsRollup(opts) ? unionAll(raw, hourly()) : unionAll(raw),
			"errorCount_tiers",
		).select(($) => ({
			name: CH.lit("error"),
			count: CH.sum($.count),
			facetType: CH.lit("errorCount"),
		}))
	}

	if (opts.facet) return unionAll(makeFacetQuery(opts.facet)).format("JSON")

	return unionAll(
		makeFacetQuery("service"),
		makeFacetQuery("spanName"),
		makeFacetQuery("httpMethod"),
		makeFacetQuery("httpStatus"),
		makeFacetQuery("deploymentEnv"),
		makeFacetQuery("serviceNamespace"),
		errorCountQuery(),
	).format("JSON")
}

export interface ErrorsFacetsOpts extends ErrorsSharedFilters {
	rootOnly?: boolean | undefined
	fingerprintHashes?: readonly string[] | undefined
}

export type ErrorsFacetsOutput = FacetOutput

export function errorsFacetsQuery(opts: ErrorsFacetsOpts): CHUnionQuery<ErrorsFacetsOutput> {
	const table = errorEventsTableForRecentScan(opts)
	const baseWhere =
		(except: ErrorsFilterDimension) =>
		($: ColumnAccessor<typeof table.columns>): Array<CH.Condition | undefined> => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			CH.whenTrue(!!opts.rootOnly, () => $.ParentSpanId.eq("")),
			...sharedFilterConditions($, opts, except),
			opts.fingerprintHashes !== undefined && opts.fingerprintHashes.length > 0
				? fingerprintHashIn($.FingerprintHash, opts.fingerprintHashes)
				: undefined,
		]

	/**
	 * A facet counts ISSUES, not occurrences.
	 *
	 * The sidebar filters a list of issue rows, so the number beside an option
	 * has to be the number of rows ticking it yields. `count()` reported
	 * occurrences instead: one runaway dev CLI loop read 183.1K next to a list of
	 * a dozen issues, and no two numbers on the page could be reconciled.
	 */
	const issueCount = ($: ColumnAccessor<typeof table.columns>) => CH.uniq($.FingerprintHash)

	const serviceQuery = from(table)
		.select(($) => ({
			name: $.ServiceName,
			count: issueCount($),
			facetType: CH.lit("service"),
		}))
		.where(baseWhere("services"))
		.groupBy("name")
		.orderBy(["count", "desc"])
		.limit(100)

	const envQuery = from(table)
		.select(($) => ({
			name: $.DeploymentEnv,
			count: issueCount($),
			facetType: CH.lit("environment"),
		}))
		.where(($) => [...baseWhere("deploymentEnvs")($), $.DeploymentEnv.neq("")])
		.groupBy("name")
		.orderBy(["count", "desc"])
		.limit(100)

	// error_type facet groups by the human-readable ErrorLabel (display facet).
	const errorTypeQuery = from(table)
		.select(($) => ({
			name: $.ErrorLabel,
			count: issueCount($),
			facetType: CH.lit("error_type"),
		}))
		.where(baseWhere("errorLabels"))
		.groupBy("name")
		.orderBy(["count", "desc"])
		.limit(50)

	// Deployed version the error was seen on — the fastest way to tell a
	// regression from something that was always broken. Blank versions are
	// dropped: a facet you cannot act on is noise.
	const versionQuery = from(table)
		.select(($) => ({
			name: $.ServiceVersion,
			count: issueCount($),
			facetType: CH.lit("version"),
		}))
		.where(($) => [...baseWhere("serviceVersions")($), $.ServiceVersion.neq("")])
		.groupBy("name")
		.orderBy(["count", "desc"])
		.limit(50)

	return unionAll(serviceQuery, envQuery, errorTypeQuery, versionQuery).format("JSON")
}

export interface ErrorsSummaryOpts extends ErrorsSharedFilters {
	rootOnly?: boolean | undefined
	fingerprintHashes?: readonly string[] | undefined
}

export interface ErrorsSummaryOutput {
	readonly totalErrors: number
	readonly totalSpans: number
	readonly errorRate: number
	readonly affectedServicesCount: number
	readonly affectedTracesCount: number
}

export function errorsSummaryQuery(opts: ErrorsSummaryOpts) {
	const errorSub = from(errorEventsTableForRecentScan(opts))
		.select(($) => ({
			totalErrors: CH.count(),
			affectedServicesCount: CH.uniq($.ServiceName),
			affectedTracesCount: CH.uniq($.TraceId),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			CH.whenTrue(!!opts.rootOnly, () => $.ParentSpanId.eq("")),
			...sharedFilterConditions($, opts),
			opts.fingerprintHashes !== undefined && opts.fingerprintHashes.length > 0
				? fingerprintHashIn($.FingerprintHash, opts.fingerprintHashes)
				: undefined,
		])

	const buildResult = <JCols extends ColumnDefs, JJoins extends Record<string, ColumnDefs>>(
		usageSub: CHQuery<JCols, { totalSpans: number }, JJoins>,
	) =>
		fromQuery(errorSub, "e")
			.crossJoinQuery(usageSub, "s")
			.select(($) => ({
				totalErrors: $.totalErrors,
				totalSpans: $.s.totalSpans,
				errorRate: finiteOrZero(CH.round_($.totalErrors.div($.s.totalSpans), 6)),
				affectedServicesCount: $.affectedServicesCount,
				affectedTracesCount: $.affectedTracesCount,
			}))
			.format("JSON")

	if (opts.rootOnly) {
		return buildResult(
			from(Datasources.traceListMv)
				.select(() => ({
					totalSpans: CH.count(),
				}))
				.where(($) => [
					$.OrgId.eq(orgIdParam),
					$.Timestamp.gte(utcSecondsParam("startTime")),
					$.Timestamp.lte(utcSecondsParam("endTime")),
					opts.services !== undefined && opts.services.length > 0
						? CH.inList($.ServiceName, opts.services)
						: undefined,
					opts.deploymentEnvs !== undefined && opts.deploymentEnvs.length > 0
						? CH.inList($.DeploymentEnv, opts.deploymentEnvs)
						: undefined,
				]),
		)
	}

	if (opts.deploymentEnvs !== undefined && opts.deploymentEnvs.length > 0) {
		const deploymentEnvs = opts.deploymentEnvs
		return buildResult(
			from(Datasources.traces)
				.select(() => ({
					totalSpans: CH.count(),
				}))
				.where(($) => [
					$.OrgId.eq(orgIdParam),
					$.Timestamp.gte(param.dateTime("startTime")),
					$.Timestamp.lte(param.dateTime("endTime")),
					opts.services !== undefined && opts.services.length > 0
						? CH.inList($.ServiceName, opts.services)
						: undefined,
					CH.inList(deploymentEnvExpr($.ResourceAttributes), deploymentEnvs),
				]),
		)
	}

	// The hourly usage rollup only answers whole hours inside the window; the
	// partial hours at each end come from raw spans. Reading the rollup alone
	// made any window shorter than an hour report 0 spans and a 0% error rate.
	const wholeHours = from(Datasources.serviceUsage)
		.select(($) => ({
			bucketSpans: CH.sum($.TraceCount),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			...utcInteriorConditions($.Hour),
			opts.services !== undefined && opts.services.length > 0
				? CH.inList($.ServiceName, opts.services)
				: undefined,
		])
	const partialHours = from(Datasources.traces)
		.select(() => ({
			bucketSpans: CH.count(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			edgeCondition("Timestamp"),
			opts.services !== undefined && opts.services.length > 0
				? CH.inList($.ServiceName, opts.services)
				: undefined,
		])
	return buildResult(
		fromUnion(unionAll(wholeHours, partialHours), "usage").select(($) => ({
			totalSpans: CH.sum($.bucketSpans),
		})),
	)
}

export interface ErrorIssuesOpts {
	services?: readonly string[] | undefined
	deploymentEnvs?: readonly string[] | undefined
	fingerprintHashes?: readonly string[] | undefined
	exceptionTypes?: readonly string[] | undefined
	limit?: number
}

export interface ErrorIssuesOutput {
	readonly fingerprintHash: string
	readonly serviceName: string
	readonly exceptionType: string
	readonly exceptionMessage: string
	readonly errorLabel: string
	readonly topFrame: string
	readonly count: number
	readonly affectedServicesCount: number
	readonly firstSeen: DateTime.Utc
	readonly lastSeen: DateTime.Utc
}

export function errorIssuesQuery(opts: ErrorIssuesOpts) {
	// Broad issue scans use the time-ordered sibling so ClickHouse prunes by
	// (OrgId, Timestamp). When the caller narrows to known fingerprints, switch
	// back to the FingerprintHash-ordered table.
	return from(errorEventsTableForRecentScan(opts))
		.select(($) => ({
			fingerprintHash: CH.toString_($.FingerprintHash),
			serviceName: CH.any_($.ServiceName),
			exceptionType: CH.any_($.ExceptionType),
			exceptionMessage: CH.any_($.ExceptionMessage),
			errorLabel: CH.any_($.ErrorLabel),
			topFrame: CH.any_($.TopFrame),
			count: CH.count(),
			affectedServicesCount: CH.uniq($.ServiceName),
			firstSeen: CH.min_($.Timestamp),
			lastSeen: CH.max_($.Timestamp),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			opts.services !== undefined && opts.services.length > 0
				? CH.inList($.ServiceName, opts.services)
				: undefined,
			opts.deploymentEnvs !== undefined && opts.deploymentEnvs.length > 0
				? CH.inList($.DeploymentEnv, opts.deploymentEnvs)
				: undefined,
			opts.fingerprintHashes !== undefined && opts.fingerprintHashes.length > 0
				? fingerprintHashIn($.FingerprintHash, opts.fingerprintHashes)
				: undefined,
			opts.exceptionTypes !== undefined && opts.exceptionTypes.length > 0
				? CH.inList($.ExceptionType, opts.exceptionTypes)
				: undefined,
		])
		.groupBy("fingerprintHash")
		.orderBy(["count", "desc"])
		.limit(opts.limit ?? 50)
		.format("JSON")
}

/**
 * Error groups observed in one or more completed minute buckets. Unlike the UI
 * issue query, this intentionally has no LIMIT: the durable Postgres cursor may
 * advance only after every fingerprint in the claimed half-open window commits.
 */
export function errorTickIssuesQuery() {
	return from(Datasources.errorFingerprintsMinutely)
		.select(($) => ({
			fingerprintHash: CH.toString_($.FingerprintHash),
			serviceName: CH.any_($.ServiceName),
			exceptionType: CH.any_($.ExceptionType),
			exceptionMessage: CH.any_($.ExceptionMessage),
			errorLabel: CH.any_($.ErrorLabel),
			topFrame: CH.any_($.TopFrame),
			// Every build seen in the window, not one sampled build — the issue's
			// build set is what separates a real regression from an old client.
			serviceVersions: CH.groupUniqArrayArray($.ServiceVersions),
			count: CH.sum($.OccurrenceCount),
			firstSeen: CH.min_($.FirstSeen),
			lastSeen: CH.max_($.LastSeen),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Minute.gte(utcSecondsParam("startTime")),
			$.Minute.lt(utcSecondsParam("endTime")),
		])
		.groupBy("fingerprintHash")
		.format("JSON")
}

/**
 * The previous-version hashes of each given fingerprint seen in the window, for the
 * ones a fingerprint version bump re-keyed (several when the bump folded issues
 * together). The tick asks only about the fingerprints it just scanned.
 */
export function errorFingerprintLineageQuery(opts: { readonly fingerprintHashes: readonly string[] }) {
	return from(Datasources.errorFingerprintLineage)
		.select(($) => ({
			fingerprintHash: CH.toString_($.FingerprintHash),
			previousFingerprintHash: CH.toString_($.PreviousFingerprintHash),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Minute.gte(utcSecondsParam("startTime")),
			$.Minute.lt(utcSecondsParam("endTime")),
			fingerprintHashIn($.FingerprintHash, opts.fingerprintHashes),
		])
		.groupBy("fingerprintHash", "previousFingerprintHash")
		.format("JSON")
}

/**
 * The first minute in a half-open window that holds any error for the org, or
 * no row. Lets the tick move a cursor that fell behind while the org was not
 * being scanned straight to where there is something to process.
 */
export function errorTickFirstErrorMinuteQuery() {
	return from(Datasources.errorFingerprintsMinutely)
		.select(($) => ({ minute: $.Minute }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Minute.gte(utcSecondsParam("startTime")),
			$.Minute.lt(utcSecondsParam("endTime")),
		])
		.orderBy(["minute", "asc"])
		.limit(1)
		.format("JSON")
}

/**
 * One-time cursor bootstrap against the existing per-occurrence projection.
 * Incremental materialized views do not backfill historical rows, so a newly
 * deployed evaluator uses this query for its initial two-minute window only.
 */
export function errorTickBootstrapIssuesQuery() {
	return from(Datasources.errorEventsByTime)
		.select(($) => ({
			fingerprintHash: CH.toString_($.FingerprintHash),
			serviceName: CH.any_($.ServiceName),
			exceptionType: CH.any_($.ExceptionType),
			exceptionMessage: CH.any_($.ExceptionMessage),
			errorLabel: CH.any_($.ErrorLabel),
			topFrame: CH.any_($.TopFrame),
			// Per-occurrence rows here, so the distinct set comes straight from the
			// scalar column rather than from a pre-aggregated one.
			serviceVersions: CH.groupUniqArray($.ServiceVersion),
			count: CH.count(),
			firstSeen: CH.min_($.Timestamp),
			lastSeen: CH.max_($.Timestamp),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lt(utcSecondsParam("endTime")),
		])
		.groupBy("fingerprintHash")
		.format("JSON")
}

export interface ErrorFingerprintsOpts {
	services?: readonly string[]
	deploymentEnvs?: readonly string[]
	limit?: number
}

export interface ErrorFingerprintsOutput {
	readonly fingerprintHash: string
	readonly lastSeen: DateTime.Utc
}

/**
 * The distinct error fingerprints seen for a service/environment scope in a
 * window. Backs the issue list's deployment-environment filter: the Postgres
 * `error_issues` rows carry no environment (a fingerprint spans environments),
 * so the filter intersects against the fingerprints the warehouse actually
 * observed in the selected environment. Ranked by when each was last seen in
 * that environment, so a truncated set keeps the fingerprints most recently seen
 * there; the list sorts by last seen in any environment, which can differ.
 */
export function errorFingerprintsQuery(opts: ErrorFingerprintsOpts) {
	return from(Datasources.errorEventsByTime)
		.select(($) => ({
			fingerprintHash: CH.toString_($.FingerprintHash),
			lastSeen: CH.max_($.Timestamp),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			opts.services !== undefined && opts.services.length > 0
				? CH.inList($.ServiceName, opts.services)
				: undefined,
			opts.deploymentEnvs !== undefined && opts.deploymentEnvs.length > 0
				? CH.inList($.DeploymentEnv, opts.deploymentEnvs)
				: undefined,
		])
		.groupBy("fingerprintHash")
		.orderBy(["lastSeen", "desc"], ["fingerprintHash", "asc"])
		.limit(opts.limit ?? 1000)
		.format("JSON")
}

/** An issue's whole fingerprint set: its own hash plus any merged-in or re-keyed ones. */
export interface IssueFingerprintsOpts {
	readonly fingerprintHashes: readonly string[]
}

export interface ErrorIssueTimeseriesOutput {
	readonly bucket: DateTime.Utc
	readonly count: number
}

export function errorIssueTimeseriesQuery(opts: IssueFingerprintsOpts) {
	return from(Datasources.errorEvents)
		.select(($) => ({
			bucket: CH.toStartOfInterval($.Timestamp, param.int("bucketSeconds")),
			count: CH.count(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			fingerprintHashIn($.FingerprintHash, opts.fingerprintHashes),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
		])
		.groupBy("bucket")
		.orderBy(["bucket", "asc"])
		.format("JSON")
}

/** The ids decode through `optional-id`: `None` for an occurrence with no trace or no span. */
export interface ErrorIssueSampleTracesOutput {
	readonly traceId: Option.Option<TraceId>
	readonly spanId: Option.Option<SpanId>
	readonly serviceName: string
	readonly timestamp: DateTime.Utc
	readonly exceptionMessage: string
	readonly durationMicros: number
}

/** `withUserId: false` projects an empty user for a cluster without migration 0057's `UserId`. */
export function errorIssueSampleTracesQuery(
	opts: IssueFingerprintsOpts & { limit?: number; withUserId?: boolean },
) {
	return from(Datasources.errorEvents)
		.select(($) => ({
			traceId: optionalTraceId($.TraceId),
			spanId: optionalSpanId($.SpanId),
			serviceName: $.ServiceName,
			timestamp: $.Timestamp,
			exceptionMessage: $.ExceptionMessage,
			durationMicros: CH.intDiv($.Duration, 1000),
			deploymentEnv: $.DeploymentEnv,
			serviceVersion: $.ServiceVersion,
			userId: opts.withUserId === false ? CH.lit("") : $.UserId,
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			fingerprintHashIn($.FingerprintHash, opts.fingerprintHashes),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
		])
		.orderBy(["timestamp", "desc"])
		.limit(opts.limit ?? 25)
		.format("JSON")
}

/** The newest occurrence in the window that carried a stack trace: the issue page's full trace. */
export function errorIssueLatestStacktraceQuery(opts: IssueFingerprintsOpts) {
	return from(Datasources.errorEvents)
		.select(($) => ({
			timestamp: $.Timestamp,
			stacktrace: $.ExceptionStacktrace,
			// The span behind it, read for the exception event's debug ids, and the release a map can match.
			serviceName: $.ServiceName,
			serviceVersion: $.ServiceVersion,
			// Plain strings: an occurrence can carry no trace or span, and ClickHouse returns ''.
			traceId: CH.toString_($.TraceId),
			spanId: CH.toString_($.SpanId),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			fingerprintHashIn($.FingerprintHash, opts.fingerprintHashes),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			$.ExceptionStacktrace.neq(""),
		])
		.orderBy(["timestamp", "desc"])
		.limit(1)
		.format("JSON")
}

// Fix verification — occurrences of one fingerprint since a merge, per build.
//
// The verdict on "did the fix work" is a membership question, not a count: an
// occurrence from a build that was already running when the fix merged is an old
// client still in the wild, while one from a build absent from that set is the
// fix demonstrably not working. So this returns the split by `ServiceVersion`
// and lets the caller partition it against the merge-time baseline, rather than
// pushing the baseline array down into the SQL — which would have to be
// re-templated per issue and would defeat the compiled query's parameter reuse.
//
// Reads the per-occurrence table, not the minutely rollup: verification windows
// start at an arbitrary instant (the merge), and a minute-granular rollup would
// smear occurrences across the boundary in exactly the direction that matters.

export const ErrorIssueVersionsSinceOutputSchema = Schema.Struct({
	serviceVersion: Schema.String,
	count: CHNumber,
})
export type ErrorIssueVersionsSinceOutput = typeof ErrorIssueVersionsSinceOutputSchema.Type

export function errorIssueVersionsSinceQuery(opts: IssueFingerprintsOpts & { limit?: number }) {
	return (
		from(Datasources.errorEvents)
			.select(($) => ({
				serviceVersion: $.ServiceVersion,
				count: CH.count(),
			}))
			.where(($) => [
				$.OrgId.eq(orgIdParam),
				fingerprintHashIn($.FingerprintHash, opts.fingerprintHashes),
				$.Timestamp.gte(utcSecondsParam("startTime")),
				$.Timestamp.lte(utcSecondsParam("endTime")),
			])
			.groupBy("serviceVersion")
			.orderBy(["count", "desc"])
			// Capped because an org running many builds could otherwise return a long
			// tail; the partition only needs the builds that actually fired, and the
			// count that matters is dominated by the head.
			.limit(opts.limit ?? 100)
			.format("JSON")
	)
}

export function errorIssueEnvironmentsQuery(opts: IssueFingerprintsOpts & { limit?: number }) {
	return from(Datasources.errorEvents)
		.select(($) => ({
			name: $.DeploymentEnv,
			count: CH.count(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			fingerprintHashIn($.FingerprintHash, opts.fingerprintHashes),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			$.DeploymentEnv.neq(""),
		])
		.groupBy("name")
		.orderBy(["count", "desc"])
		.limit(opts.limit ?? 20)
		.format("JSON")
}

/** The response status from either semconv spelling; the current key wins. */
const httpStatusOf = (current: CH.Expr<string>, legacy: CH.Expr<string>) =>
	CH.if_(current.neq(""), current, legacy)

export interface ErrorDetailTracesOpts {
	fingerprintHash: string
	rootOnly?: boolean | undefined
	services?: readonly string[] | undefined
	deploymentEnvs?: readonly string[]
	limit?: number | undefined
}

export interface ErrorDetailTracesOutput {
	readonly traceId: string
	readonly startTime: DateTime.Utc
	readonly durationMicros: number
	readonly spanCount: number
	readonly services: readonly string[]
	readonly rootSpanName: string
	readonly errorMessage: string
	readonly errorSpanId: string
	readonly errorSpanName: string
	readonly errorServiceName: string
	readonly errorModel: string
	readonly errorToolName: string
	readonly errorHttpMethod: string
	readonly errorHttpRoute: string
	readonly errorHttpStatus: string
	readonly errorQueryContext: string
	readonly errorType: string
	/** The fingerprint's own occurrence in this trace, as `error_events` recorded it. */
	readonly errorLabel: string
	readonly exceptionType: string
	readonly exceptionMessage: string
}

export function errorDetailTracesQuery(opts: ErrorDetailTracesOpts) {
	const limit = opts.limit ?? 10

	// One row per matching trace, ranked by its most recent occurrence so the
	// LIMIT keeps the N most recently errored traces. Each row names the span
	// that occurrence belongs to: a trace usually carries other failing spans
	// (the callers the error propagated through), and those are not this error.
	const occurrences = from(Datasources.errorEvents)
		.select(($) => ({
			TraceId: $.TraceId,
			lastErrorSeen: CH.max_($.Timestamp),
			occurrenceSpanId: CH.argMax($.SpanId, $.Timestamp),
			occurrenceLabel: CH.argMax($.ErrorLabel, $.Timestamp),
			occurrenceExceptionType: CH.argMax($.ExceptionType, $.Timestamp),
			occurrenceExceptionMessage: CH.argMax($.ExceptionMessage, $.Timestamp),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			fingerprintHashEq($.FingerprintHash, opts.fingerprintHash),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			// An occurrence with no trace joins nothing below; it must not take one of the N slots.
			CH.toString_($.TraceId).neq(""),
			CH.whenTrue(!!opts.rootOnly, () => $.ParentSpanId.eq("")),
			opts.services !== undefined && opts.services.length > 0
				? CH.inList($.ServiceName, opts.services)
				: undefined,
			opts.deploymentEnvs !== undefined && opts.deploymentEnvs.length > 0
				? CH.inList($.DeploymentEnv, opts.deploymentEnvs)
				: undefined,
		])
		.groupBy("TraceId")
		// The TraceId tiebreak keeps both reads of this subquery (the IN set and
		// the join) on the same traces when occurrences share a second.
		.orderBy(["lastErrorSeen", "desc"], ["TraceId", "desc"])
		.limit(limit)

	// `inTraces` bounds the read to these traces' granules; the join only
	// carries each trace's occurrence span id across to pick the error span.
	return from(Datasources.traces)
		.innerJoinQuery(occurrences, "occurrence", (span, occurrence) => span.TraceId.eq(occurrence.TraceId))
		.select(($) => {
			const isOccurrence = $.SpanId.eq($.occurrence.occurrenceSpanId)
			return {
				traceId: $.TraceId,
				startTime: CH.min_($.Timestamp),
				durationMicros: CH.intDiv(CH.max_($.Duration), 1000),
				spanCount: CH.count(),
				services: CH.groupUniqArray($.ServiceName),
				rootSpanName: CH.anyIf($.SpanName, $.ParentSpanId.eq("")),
				errorMessage: CH.anyIf($.StatusMessage, isOccurrence),
				errorSpanId: CH.anyIf($.SpanId, isOccurrence),
				errorSpanName: CH.anyIf($.SpanName, isOccurrence),
				errorServiceName: CH.anyIf($.ServiceName, isOccurrence),
				errorModel: CH.anyIf($.SpanAttributes.get("gen_ai.request.model"), isOccurrence),
				errorToolName: CH.anyIf($.SpanAttributes.get("gen_ai.tool.name"), isOccurrence),
				errorHttpMethod: CH.anyIf($.SpanAttributes.get("http.request.method"), isOccurrence),
				errorHttpRoute: CH.anyIf($.SpanAttributes.get("http.route"), isOccurrence),
				errorHttpStatus: CH.anyIf(
					httpStatusOf(
						$.SpanAttributes.get("http.response.status_code"),
						$.SpanAttributes.get("http.status_code"),
					),
					isOccurrence,
				),
				errorQueryContext: CH.anyIf($.SpanAttributes.get("query.context"), isOccurrence),
				errorType: CH.anyIf($.SpanAttributes.get("error.type"), isOccurrence),
				errorLabel: CH.any_($.occurrence.occurrenceLabel),
				exceptionType: CH.any_($.occurrence.occurrenceExceptionType),
				exceptionMessage: CH.any_($.occurrence.occurrenceExceptionMessage),
			}
		})
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			inTraces(
				(id) =>
					inSubquery(
						id,
						fromQuery(occurrences, "matching_traces").select(($$) => ({ TraceId: $$.TraceId })),
					),
				paramTraceWindow(),
			),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
		])
		.groupBy("traceId")
		.orderBy(["startTime", "desc"])
		.format("JSON")
}

// One fingerprint's identity and volume, read from error_events alone. It answers even
// when the sampled traces aged out of traces or fall outside the window.

export interface ErrorFingerprintSummaryOpts {
	fingerprintHash: string
	services?: readonly string[] | undefined
}

export function errorFingerprintSummaryQuery(opts: ErrorFingerprintSummaryOpts) {
	return from(Datasources.errorEvents)
		.select(($) => ({
			occurrences: CH.count(),
			firstSeen: CH.min_($.Timestamp),
			lastSeen: CH.max_($.Timestamp),
			errorLabel: CH.argMax($.ErrorLabel, $.Timestamp),
			exceptionType: CH.argMax($.ExceptionType, $.Timestamp),
			exceptionMessage: CH.argMax($.ExceptionMessage, $.Timestamp),
			statusMessage: CH.argMax($.StatusMessage, $.Timestamp),
			serviceCount: CH.uniq($.ServiceName),
			services: CH.arraySort(CH.groupUniqArrayIf(5)($.ServiceName, $.ServiceName.neq(""))),
			noExceptionCount: CH.countIf($.ExceptionType.eq("")),
			// Occurrences with no span: the traces read cannot sample them, so the caller reads them apart.
			spanlessCount: CH.countIf(CH.toString_($.SpanId).eq("")),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			fingerprintHashEq($.FingerprintHash, opts.fingerprintHash),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			opts.services !== undefined && opts.services.length > 0
				? CH.inList($.ServiceName, opts.services)
				: undefined,
		])
		.format("JSON")
}

/**
 * The newest occurrences of one fingerprint that have no span, from `error_events`
 * alone: `errorDetailTracesQuery` joins `traces` on the occurrence's span and cannot
 * return them. Sorted `(OrgId, FingerprintHash, Timestamp)`, so the fingerprint seeks.
 */
export function errorDetailSpanlessOccurrencesQuery(opts: ErrorFingerprintSummaryOpts & { limit?: number }) {
	return from(Datasources.errorEvents)
		.select(($) => ({
			timestamp: $.Timestamp,
			// Set when the record carried trace context, without naming a span in it.
			traceId: optionalTraceId($.TraceId),
			serviceName: $.ServiceName,
			errorLabel: $.ErrorLabel,
			exceptionType: $.ExceptionType,
			exceptionMessage: $.ExceptionMessage,
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			fingerprintHashEq($.FingerprintHash, opts.fingerprintHash),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			CH.toString_($.SpanId).eq(""),
			opts.services !== undefined && opts.services.length > 0
				? CH.inList($.ServiceName, opts.services)
				: undefined,
		])
		.orderBy(["timestamp", "desc"])
		.limit(opts.limit ?? 5)
		.format("JSON")
}

// Other fingerprints raised inside the same traces. A wrapped error (a parent span's
// tagged failure and the cause a child span recorded) shows up as two fingerprints that
// always fire together; this is how error_detail names the partner.

export interface ErrorCooccurringFingerprintsOpts {
	fingerprintHash: string
	traceIds: readonly string[]
	limit?: number
}

export function errorCooccurringFingerprintsQuery(opts: ErrorCooccurringFingerprintsOpts) {
	return from(Datasources.errorEventsByTime)
		.select(($) => ({
			fingerprintHash: CH.toString_($.FingerprintHash),
			errorLabel: CH.any_($.ErrorLabel),
			serviceName: CH.any_($.ServiceName),
			traces: CH.uniq($.TraceId),
			count: CH.count(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			opts.traceIds.length > 0 ? CH.inList($.TraceId, opts.traceIds) : CH.rawCond("1 = 0"),
			$.FingerprintHash.neq(fingerprintHashLiteral(opts.fingerprintHash)),
		])
		.groupBy("fingerprintHash")
		.orderBy(["traces", "desc"], ["count", "desc"])
		.limit(opts.limit ?? 5)
		.format("JSON")
}

// The newest occurrence span of each fingerprint, to label exception-less errors by what
// the span was doing ("GET 404 /api/org") instead of "Unknown Error".

export function errorFingerprintOccurrencesQuery(opts: { fingerprintHashes: readonly string[] }) {
	return from(Datasources.errorEvents)
		.select(($) => ({
			fingerprintHash: CH.toString_($.FingerprintHash),
			// `None` when the newest occurrence has no span: there is nothing to label it from.
			traceId: optionalTraceId(CH.argMax($.TraceId, $.Timestamp)),
			spanId: optionalSpanId(CH.argMax($.SpanId, $.Timestamp)),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			fingerprintHashIn($.FingerprintHash, opts.fingerprintHashes),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
		])
		.groupBy("fingerprintHash")
		.format("JSON")
}

export function errorOccurrenceSpansQuery(opts: { traceIds: readonly string[]; spanIds: readonly string[] }) {
	return from(Datasources.traces)
		.select(($) => ({
			spanId: $.SpanId,
			spanName: $.SpanName,
			httpMethod: $.SpanAttributes.get("http.request.method"),
			httpRoute: $.SpanAttributes.get("http.route"),
			httpStatus: httpStatusOf(
				$.SpanAttributes.get("http.response.status_code"),
				$.SpanAttributes.get("http.status_code"),
			),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			opts.traceIds.length > 0
				? inTraces((id) => CH.inList(id, opts.traceIds), paramTraceWindow())
				: CH.rawCond("1 = 0"),
			opts.spanIds.length > 0 ? CH.inList($.SpanId, opts.spanIds) : CH.rawCond("1 = 0"),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
		])
		.limit(Num.ReducerMax.combine(opts.spanIds.length, 1))
		.format("JSON")
}

// find_errors' denominators: every occurrence in the window, not just the top-N rows, and
// how many of them carried no exception (a span with status Error and nothing else).

export function errorsWindowTotalsQuery(opts: Omit<ErrorsByTypeOpts, "limit" | "fingerprintHashes">) {
	return from(Datasources.errorEventsByTime)
		.select(($) => ({
			occurrences: CH.count(),
			// Not `fingerprints`: any name containing hash/fingerprint reads as an identity column.
			distinctErrorCount: CH.uniq($.FingerprintHash),
			noExceptionCount: CH.countIf($.ExceptionType.eq("")),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lte(utcSecondsParam("endTime")),
			CH.whenTrue(!!opts.rootOnly, () => $.ParentSpanId.eq("")),
			...sharedFilterConditions($, opts),
			opts.unexpectedIdentity
				? $.ErrorLabel.notLike(`${likeLiteral(opts.unexpectedIdentity.namespacePrefix)}%`).or(
						CH.inList($.ErrorLabel, opts.unexpectedIdentity.markerLabels),
					)
				: undefined,
		])
		.format("JSON")
}

/**
 * One occurrence per fingerprint, the latest, for the tick's grouping key
 * (`@maple/domain/tinybird/grouping`). `error_events` sorts by
 * `(OrgId, FingerprintHash, Timestamp)`, so the hash list seeks.
 */
export function errorGroupingSamplesQuery(opts: { readonly fingerprintHashes: readonly string[] }) {
	return from(Datasources.errorEvents)
		.select(($) => {
			// The latest occurrence; trace and span id settle a tie within one second, so a re-read agrees.
			const latest = CH.concat(CH.toString_($.Timestamp), " ", $.TraceId, " ", $.SpanId)
			return {
				fingerprintHash: CH.toString_($.FingerprintHash),
				serviceName: CH.argMax($.ServiceName, latest),
				// Matches source maps uploaded by service and version, for a stack's frames.
				serviceVersion: CH.argMax($.ServiceVersion, latest),
				timestamp: CH.max_($.Timestamp),
				traceId: optionalTraceId(CH.argMax($.TraceId, latest)),
				spanId: optionalSpanId(CH.argMax($.SpanId, latest)),
				exceptionType: CH.argMax($.ExceptionType, latest),
				// The view's message precedence: the span's status message, else the event's.
				statusMessage: CH.argMax(
					CH.if_($.StatusMessage.eq(""), $.ExceptionMessage, $.StatusMessage),
					latest,
				),
				exceptionStacktrace: CH.argMax($.ExceptionStacktrace, latest),
			}
		})
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lt(utcSecondsParam("endTime")),
			fingerprintHashIn($.FingerprintHash, opts.fingerprintHashes),
		])
		.groupBy("fingerprintHash")
		.format("JSON")
}

/**
 * The spans behind grouping samples: `error_events` keeps neither the span's name
 * nor a `maple.fingerprint` key, and both decide a grouping key. `traces` sorts by
 * `(OrgId, ServiceName, 5-minute bucket, TraceId)`, so services, a tight window and
 * trace ids seek a handful of granules.
 */
export function errorGroupingSpansQuery(opts: {
	readonly serviceNames: readonly string[]
	readonly traceIds: readonly string[]
	readonly spanIds: readonly string[]
}) {
	return from(Datasources.traces)
		.select(($) => ({
			traceId: $.TraceId,
			spanId: $.SpanId,
			spanName: $.SpanName,
			spanKind: $.SpanKind,
			spanFingerprint: $.SpanAttributes.get("maple.fingerprint"),
			eventsName: CH.toJSONString($.EventsName),
			eventsAttributes: CH.toJSONString($.EventsAttributes),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(utcSecondsParam("startTime")),
			$.Timestamp.lt(utcSecondsParam("endTime")),
			CH.inList($.ServiceName, opts.serviceNames),
			CH.inList($.TraceId, opts.traceIds),
			CH.inList($.SpanId, opts.spanIds),
		])
		.format("JSON")
}
