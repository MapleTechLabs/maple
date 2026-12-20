import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { ServiceIdentity } from "../service-identity"
import { DateTime as DT, Effect, Option, Schema, String as Str } from "effect"
import { AWS_INFRA_KIND_IDS } from "../aws-infra"
import { CostCurrency, CostDimension, CostFilters, CostMetric, CostProvider } from "../cost"
import { GCP_INFRA_SERVICE_IDS, GCP_INFRA_SOURCE_IDS } from "../gcp-infra"
import { ADVISORY_SEVERITIES } from "../runtime-advisories"
import { ATTACK_STAGES } from "../security-telemetry"
import { SERVICE_RUNTIME_KIND_IDS } from "../service-runtimes"
import { MAX_RAW_SQL_LENGTH } from "../raw-sql"
import { PROFILE_FILTER_TEXT_MAX } from "../profiles"
import { MAX_PROMQL_LEGEND_LENGTH, MAX_PROMQL_QUERY_LENGTH } from "../promql"
import { RawSqlDisplayType } from "@maple/widgets"
import {
	CommitSha,
	CostSourceId,
	DeploymentEnvironment,
	FingerprintHash,
	SearchConsoleSiteUrl,
	ServiceName,
	ServiceNamespace,
	SpanId,
	SpanName,
	StatusCode,
	SupabaseProjectRef,
	TraceId,
	UptimeMonitorId,
} from "@maple/primitives"
import {
	AttributeFilter,
	MetricsFilters,
	QueryEngineExecuteBatchRequest,
	QueryEngineExecuteBatchResponse,
	QueryEngineExecuteRequest,
	QueryEngineExecuteResponse,
	TinybirdDateTime,
} from "../query-engine"
import { AuditedRead } from "./audit-log"
import { SessionAuthorization } from "./current-tenant"
import { DependencyScanForbiddenError } from "./dependency-scan"
import { HttpTaggedError } from "./error-policy"
import { RawSqlValidationError, warehouseHttpErrors } from "./warehouse"
import {
	FunnelBreakdownBy,
	FunnelKeyBy,
	FunnelStep,
	PathsAnchor,
	PathsDirection,
	PathsInclude,
} from "@maple/query-model"
import { WireRow } from "../wire"
import { EndpointAccess, requires, ScopedTelemetry } from "./endpoint-access"

/**
 * A timeseries bucket width.
 *
 * Checked as a positive integer because that is what it has to be by the time
 * it reaches the warehouse: `param.int` rejects a fraction, and the query
 * builder raises that while the query is still being built. Declaring it as a
 * bare `Schema.Number` made a request with `bucket_seconds: 1.5` a 500 instead
 * of a 400. `packages/domain/src/query-engine.ts` already had this right; these
 * declarations did not.
 */
import { BucketSeconds } from "../query-engine"
export { BucketSeconds }

/**
 * A `LIMIT` a client may ask for. The builder INLINES it into the SQL text, so
 * `-1` or `1e21` would be a syntax error (a 500) and `1e9` an unbounded scan;
 * the ceiling lives here because the internal API is reachable by any client.
 */
const RowLimit = Schema.Number.check(
	Schema.isInt(),
	Schema.isGreaterThan(0),
	Schema.isLessThanOrEqualTo(1000),
).pipe(
	Schema.annotate({
		identifier: "RowLimit",
		description: "Maximum rows to return: a whole number between 1 and 1000.",
	}),
)

/** An `OFFSET` a client may ask for; the builder rejects a negative or fractional one at compile time (a 500). */
const RowOffset = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)).pipe(
	Schema.annotate({ identifier: "RowOffset", description: "Rows to skip: a whole number, 0 or more." }),
)

const StringArray = Schema.Array(Schema.String)

const FacetRow = Schema.Struct({
	name: Schema.String,
	count: Schema.Number,
})

export class SpanHierarchyRequest extends Schema.Class<SpanHierarchyRequest>("SpanHierarchyRequest")({
	traceId: TraceId,
	spanId: Schema.optional(SpanId),
	startTime: Schema.optional(TinybirdDateTime),
	endTime: Schema.optional(TinybirdDateTime),
}) {}

export class SpanHierarchyResponse extends Schema.Class<SpanHierarchyResponse>("SpanHierarchyResponse")({
	data: Schema.Array(
		Schema.Struct({
			traceId: TraceId,
			spanId: SpanId,
			parentSpanId: Schema.String,
			spanName: SpanName,
			serviceName: ServiceName,
			spanKind: Schema.String,
			durationMs: Schema.Number,
			startTime: Schema.String,
			statusCode: StatusCode,
			statusMessage: Schema.String,
			spanAttributes: Schema.String,
			resourceAttributes: Schema.String,
		}),
	),
	/** True when the trace stores more spans than `data` holds (the 5,000 span cap). */
	truncated: Schema.optionalKey(Schema.Boolean),
	/** Spans stored in the window read. Absent when a truncated trace could not be counted. */
	totalSpanCount: Schema.optionalKey(Schema.Number),
}) {}

export class SpanDetailRequest extends Schema.Class<SpanDetailRequest>("SpanDetailRequest")({
	traceId: TraceId,
	spanId: SpanId,
	startTime: Schema.optional(TinybirdDateTime),
	endTime: Schema.optional(TinybirdDateTime),
}) {}

/** One OTel span event; `exception` events carry `exception.*` attributes. */
export const SpanEventSchema = Schema.Struct({
	name: Schema.String,
	/** ISO-8601 UTC, millisecond precision. */
	timestamp: Schema.String,
	/** Event time minus span start, in ms (sub-millisecond precision). */
	offsetMs: Schema.Number,
	attributes: Schema.Record(Schema.String, Schema.String),
})

const SpanAttributeMap = Schema.Record(Schema.String, Schema.String)

/** One OTel span link. Ids stay plain strings: a link may point at a context no SDK validated. */
export const SpanLinkSchema = Schema.Struct({
	traceId: Schema.String,
	spanId: Schema.String,
	/** W3C `tracestate` of the linked context; empty when it had none. */
	traceState: Schema.String,
	attributes: SpanAttributeMap,
})

/** The instrumentation scope (library) that produced a span. Fields are empty when unset. */
export const SpanScopeSchema = Schema.Struct({
	name: Schema.String,
	version: Schema.String,
	schemaUrl: Schema.String,
	attributes: SpanAttributeMap,
})

export class TraceSpanEventsRequest extends Schema.Class<TraceSpanEventsRequest>("TraceSpanEventsRequest")({
	traceId: TraceId,
	/** The trace's own span window, so `traces` is read by its time range. */
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
}) {}

/** Event markers for one span of the trace timeline. */
export const TimelineSpanEventSchema = Schema.Struct({
	name: Schema.String,
	/** Event time minus span start, in ms. */
	offsetMs: Schema.Number,
})

export class TraceSpanEventsResponse extends Schema.Class<TraceSpanEventsResponse>("TraceSpanEventsResponse")(
	{
		data: Schema.Array(
			Schema.Struct({
				spanId: SpanId,
				events: Schema.Array(TimelineSpanEventSchema),
			}),
		),
	},
) {}

export class SpanDetailResponse extends Schema.Class<SpanDetailResponse>("SpanDetailResponse")({
	data: Schema.NullOr(
		Schema.Struct({
			traceId: TraceId,
			spanId: SpanId,
			spanAttributes: Schema.String,
			resourceAttributes: Schema.String,
			events: Schema.optionalKey(Schema.Array(SpanEventSchema)),
			links: Schema.optionalKey(Schema.Array(SpanLinkSchema)),
			scope: Schema.optionalKey(SpanScopeSchema),
			/** W3C `tracestate` of the span's own context. */
			traceState: Schema.optionalKey(Schema.String),
			/** How many population spans the stored row stands for; 1 when unsampled. */
			sampleRate: Schema.optionalKey(Schema.Number),
			resourceSchemaUrl: Schema.optionalKey(Schema.String),
			/** OTLP span `flags`. `null` (or absent) is unknown: the row predates the column. */
			flags: Schema.optionalKey(Schema.NullOr(Schema.Number)),
			/** What the SDK dropped at its limits. `null` (or absent) is unknown; 0 is "nothing". */
			droppedAttributesCount: Schema.optionalKey(Schema.NullOr(Schema.Number)),
			droppedEventsCount: Schema.optionalKey(Schema.NullOr(Schema.Number)),
			droppedLinksCount: Schema.optionalKey(Schema.NullOr(Schema.Number)),
		}),
	),
}) {}

/** The most linking spans one linked-from read returns; the answer says when more exist. */
export const SPAN_LINKED_FROM_LIMIT = 50

/** Which spans link to one span: the reverse of the links a span detail read returns. */
export class SpanLinkedFromRequest extends Schema.Class<SpanLinkedFromRequest>("SpanLinkedFromRequest")({
	traceId: TraceId,
	spanId: SpanId,
	/** Bounds the linking spans' start, not the linked span's. */
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
}) {}

/** A span, in this trace or another, whose link names the asked span. Ids stay plain strings. */
export const LinkingSpanSchema = Schema.Struct({
	traceId: Schema.String,
	spanId: Schema.String,
	serviceName: Schema.String,
	spanName: Schema.String,
	spanKind: Schema.String,
	/** ISO-8601 UTC: when the linking span started. */
	startTime: Schema.String,
})

export class SpanLinkedFromResponse extends Schema.Class<SpanLinkedFromResponse>("SpanLinkedFromResponse")({
	/** Newest first, at most `SPAN_LINKED_FROM_LIMIT`. */
	data: Schema.Array(LinkingSpanSchema),
	/** More spans link here than `data` holds. */
	truncated: Schema.Boolean,
}) {}

const OptionalServiceNames = Schema.optional(Schema.Array(ServiceName))
const OptionalDeploymentEnvs = Schema.optional(Schema.Array(DeploymentEnvironment))
const OptionalServiceNamespaces = Schema.optional(Schema.Array(ServiceNamespace))
const OptionalCommitShas = Schema.optional(Schema.Array(CommitSha))
const OptionalFingerprintHashes = Schema.optional(Schema.Array(FingerprintHash))
/** Sidebar "Error Type" / "Version" facets — plain string columns on the
 *  error-events tables, so they carry no branded schema. */
const OptionalErrorLabels = Schema.optional(Schema.Array(Schema.String))
const OptionalServiceVersions = Schema.optional(Schema.Array(Schema.String))

export class ErrorsByTypeRequest extends Schema.Class<ErrorsByTypeRequest>("ErrorsByTypeRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	rootOnly: Schema.optional(Schema.Boolean),
	services: OptionalServiceNames,
	deploymentEnvs: OptionalDeploymentEnvs,
	fingerprintHashes: OptionalFingerprintHashes,
	errorLabels: OptionalErrorLabels,
	serviceVersions: OptionalServiceVersions,
	excludedServices: OptionalServiceNames,
	excludedDeploymentEnvs: OptionalDeploymentEnvs,
	excludedErrorLabels: OptionalErrorLabels,
	excludedServiceVersions: OptionalServiceVersions,
	limit: Schema.optional(RowLimit),
}) {}

export class ErrorsByTypeResponse extends Schema.Class<ErrorsByTypeResponse>("ErrorsByTypeResponse")({
	data: Schema.Array(
		Schema.Struct({
			fingerprintHash: FingerprintHash,
			errorLabel: Schema.String,
			sampleMessage: Schema.String,
			count: Schema.Number,
			affectedServicesCount: Schema.Number,
			firstSeen: Schema.String,
			lastSeen: Schema.String,
		}),
	),
}) {}

/**
 * Bucketed counts for MANY fingerprints at once — the trend shape drawn on
 * every row of the unified errors list.
 */
export class ErrorsSparkRequest extends Schema.Class<ErrorsSparkRequest>("ErrorsSparkRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	fingerprintHashes: Schema.Array(FingerprintHash),
	services: OptionalServiceNames,
	deploymentEnvs: OptionalDeploymentEnvs,
	errorLabels: OptionalErrorLabels,
	serviceVersions: OptionalServiceVersions,
	excludedServices: OptionalServiceNames,
	excludedDeploymentEnvs: OptionalDeploymentEnvs,
	excludedErrorLabels: OptionalErrorLabels,
	excludedServiceVersions: OptionalServiceVersions,
	bucketSeconds: Schema.optional(BucketSeconds),
}) {}

export class ErrorsSparkResponse extends Schema.Class<ErrorsSparkResponse>("ErrorsSparkResponse")({
	data: Schema.Array(
		Schema.Struct({
			fingerprintHash: FingerprintHash,
			bucket: Schema.String,
			count: Schema.Number,
		}),
	),
}) {}

export class ErrorsSummaryRequest extends Schema.Class<ErrorsSummaryRequest>("ErrorsSummaryRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	rootOnly: Schema.optional(Schema.Boolean),
	services: OptionalServiceNames,
	deploymentEnvs: OptionalDeploymentEnvs,
	fingerprintHashes: OptionalFingerprintHashes,
	errorLabels: OptionalErrorLabels,
	serviceVersions: OptionalServiceVersions,
}) {}

export class ErrorsSummaryResponse extends Schema.Class<ErrorsSummaryResponse>("ErrorsSummaryResponse")({
	data: Schema.NullOr(
		Schema.Struct({
			totalErrors: Schema.Number,
			totalSpans: Schema.Number,
			errorRate: Schema.Number,
			affectedServicesCount: Schema.Number,
			affectedTracesCount: Schema.Number,
		}),
	),
}) {}

export class ErrorDetailTracesRequest extends Schema.Class<ErrorDetailTracesRequest>(
	"ErrorDetailTracesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	fingerprintHash: FingerprintHash,
	rootOnly: Schema.optional(Schema.Boolean),
	services: OptionalServiceNames,
	limit: Schema.optional(RowLimit),
}) {}

export class ErrorDetailTracesResponse extends Schema.Class<ErrorDetailTracesResponse>(
	"ErrorDetailTracesResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			traceId: TraceId,
			startTime: Schema.String,
			durationMicros: Schema.Number,
			spanCount: Schema.Number,
			services: Schema.Array(ServiceName),
			rootSpanName: Schema.String,
			errorMessage: Schema.String,
		}),
	),
}) {}

export class ErrorRateByServiceRequest extends Schema.Class<ErrorRateByServiceRequest>(
	"ErrorRateByServiceRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
}) {}

export class ErrorRateByServiceResponse extends Schema.Class<ErrorRateByServiceResponse>(
	"ErrorRateByServiceResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			serviceName: ServiceName,
			totalLogs: Schema.Number,
			errorLogs: Schema.Number,
			errorRate: Schema.Number,
		}),
	),
}) {}

export class ServiceOverviewRequest extends Schema.Class<ServiceOverviewRequest>("ServiceOverviewRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	environments: OptionalDeploymentEnvs,
	namespaces: OptionalServiceNamespaces,
	commitShas: OptionalCommitShas,
	excludedEnvironments: OptionalDeploymentEnvs,
	excludedNamespaces: OptionalServiceNamespaces,
	excludedCommitShas: OptionalCommitShas,
}) {}

export class ServiceOverviewResponse extends Schema.Class<ServiceOverviewResponse>("ServiceOverviewResponse")(
	{
		data: Schema.Array(WireRow),
	},
) {}

export class ServiceHealthSnapshotRequest extends Schema.Class<ServiceHealthSnapshotRequest>(
	"ServiceHealthSnapshotRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	environments: OptionalDeploymentEnvs,
}) {}

export class ServiceHealthSnapshotResponse extends Schema.Class<ServiceHealthSnapshotResponse>(
	"ServiceHealthSnapshotResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			serviceName: ServiceName,
			environment: Schema.String,
			requestCount: Schema.Number,
			errorCount: Schema.Number,
			p95LatencyMs: Schema.Number,
		}),
	),
}) {}

export class ServiceHealthBaselineRequest extends Schema.Class<ServiceHealthBaselineRequest>(
	"ServiceHealthBaselineRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	environments: OptionalDeploymentEnvs,
	namespaces: OptionalServiceNamespaces,
}) {}

export class ServiceHealthBaselineResponse extends Schema.Class<ServiceHealthBaselineResponse>(
	"ServiceHealthBaselineResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			serviceName: ServiceName,
			serviceNamespace: Schema.String,
			environment: Schema.String,
			baselineP95LatencyMs: Schema.Number,
			baselineSpanCount: Schema.Number,
		}),
	),
}) {}

export class ServiceApdexRequest extends Schema.Class<ServiceApdexRequest>("ServiceApdexRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	serviceName: ServiceName,
	apdexThresholdMs: Schema.optional(Schema.Number),
	bucketSeconds: Schema.optional(BucketSeconds),
}) {}

export class ServiceApdexResponse extends Schema.Class<ServiceApdexResponse>("ServiceApdexResponse")({
	data: Schema.Array(
		Schema.Struct({
			bucket: Schema.String,
			totalCount: Schema.Number,
			satisfiedCount: Schema.Number,
			toleratingCount: Schema.Number,
			apdexScore: Schema.Number,
		}),
	),
}) {}

export class ServiceDependenciesRequest extends Schema.Class<ServiceDependenciesRequest>(
	"ServiceDependenciesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	deploymentEnv: Schema.optional(DeploymentEnvironment),
}) {}

export class ServiceDbEdgesRequest extends Schema.Class<ServiceDbEdgesRequest>("ServiceDbEdgesRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	deploymentEnv: Schema.optional(DeploymentEnvironment),
}) {}

// Cloudflare direct-integration Workers analytics, one row per Worker
// pseudo-service (`cloudflare-worker/{script}`), overlaid onto matching
// instrumented service-map nodes. No `deploymentEnv` — the analytics poller's
// metrics carry no deployment.environment dimension. Response merges the
// counter + percentile rollups server-side.
export class ServiceCloudflareStatsRequest extends Schema.Class<ServiceCloudflareStatsRequest>(
	"ServiceCloudflareStatsRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
}) {}

export class ServiceCloudflareStatsResponse extends Schema.Class<ServiceCloudflareStatsResponse>(
	"ServiceCloudflareStatsResponse",
)({
	data: Schema.Array(WireRow),
}) {}

// PlanetScale scraped-metrics rollups for the service map: one row per
// database (or per branch of one database when `database` is set), overlaid
// onto trace-derived DB nodes. Same conventions as ServiceCloudflareStats —
// no `deploymentEnv` (scraped metrics carry none), generic record rows,
// gauges + connections merged server-side.
export class ServicePlanetScaleStatsRequest extends Schema.Class<ServicePlanetScaleStatsRequest>(
	"ServicePlanetScaleStatsRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	/** When set, returns per-branch rows scoped to this database. */
	database: Schema.optional(Schema.String),
}) {}

export class ServicePlanetScaleStatsResponse extends Schema.Class<ServicePlanetScaleStatsResponse>(
	"ServicePlanetScaleStatsResponse",
)({
	data: Schema.Array(WireRow),
}) {}

// PlanetScale infrastructure page (/infra/planetscale): bucketed health
// timeseries from the scraped metrics, for a database or one of its branches.
export class PlanetScaleInfraTimeseriesRequest extends Schema.Class<PlanetScaleInfraTimeseriesRequest>(
	"PlanetScaleInfraTimeseriesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	database: Schema.String,
	/**
	 * Narrows the series to one branch. Worth doing: a PlanetScale database is
	 * routinely tens of branches (one per open PR), so the database-wide `max()`
	 * reports whichever ephemeral branch spiked rather than the branch serving
	 * traffic.
	 */
	branch: Schema.optionalKey(Schema.String),
}) {}

export class PlanetScaleInfraTimeseriesResponse extends Schema.Class<PlanetScaleInfraTimeseriesResponse>(
	"PlanetScaleInfraTimeseriesResponse",
)({
	data: Schema.Array(WireRow),
}) {}

// Railway infrastructure page (/infra/railway): `railway.*` gauges from the Railway poller.
export class RailwayInfraServicesRequest extends Schema.Class<RailwayInfraServicesRequest>(
	"RailwayInfraServicesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
}) {}

export class RailwayInfraServiceTimeseriesRequest extends Schema.Class<RailwayInfraServiceTimeseriesRequest>(
	"RailwayInfraServiceTimeseriesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	/** Railway service ids are shared across a project's environments, so both are required. */
	environmentId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
	serviceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
}) {}

export class RailwayInfraRowsResponse extends Schema.Class<RailwayInfraRowsResponse>(
	"RailwayInfraRowsResponse",
)({
	data: Schema.Array(WireRow),
}) {}

// Supabase infrastructure page (/infra/supabase): the metrics scraped from each project, keyed by
// the `supabase_project_ref` attribute.
export class SupabaseInfraProjectsRequest extends Schema.Class<SupabaseInfraProjectsRequest>(
	"SupabaseInfraProjectsRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
}) {}

export class SupabaseInfraProjectTimeseriesRequest extends Schema.Class<SupabaseInfraProjectTimeseriesRequest>(
	"SupabaseInfraProjectTimeseriesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	projectRef: SupabaseProjectRef,
}) {}

export class SupabaseInfraRowsResponse extends Schema.Class<SupabaseInfraRowsResponse>(
	"SupabaseInfraRowsResponse",
)({
	data: Schema.Array(WireRow),
}) {}

// Supabase insights: the polled Supabase logs (edge, postgres, auth...) and the org's own client
// spans that call a project. Times are ISO-8601 UTC strings; durations are milliseconds.

export class SupabaseProjectWindowRequest extends Schema.Class<SupabaseProjectWindowRequest>(
	"SupabaseProjectWindowRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	projectRef: SupabaseProjectRef,
}) {}

export class SupabaseApiTrafficBucket extends Schema.Class<SupabaseApiTrafficBucket>(
	"SupabaseApiTrafficBucket",
)({
	/** Bucket start, ISO-8601 UTC. */
	bucket: Schema.String,
	status2xx: Schema.Number,
	status3xx: Schema.Number,
	status4xx: Schema.Number,
	status5xx: Schema.Number,
}) {}

/** Edge (API gateway) requests of one project, by status class per bucket, plus window totals. */
export class SupabaseApiTrafficResponse extends Schema.Class<SupabaseApiTrafficResponse>(
	"SupabaseApiTrafficResponse",
)({
	buckets: Schema.Array(SupabaseApiTrafficBucket),
	/** Every edge request of the window, including those without a parseable status. */
	requests: Schema.Number,
	errors5xx: Schema.Number,
	/** `errors5xx / requests`, 0..1; 0 with no requests. */
	errorRate5xx: Schema.Number,
	/** p95 of `response.origin_time`: the upstream (PostgREST, auth...) time in ms. */
	p95OriginMs: Schema.Number,
}) {}

export class SupabaseApiPath extends Schema.Class<SupabaseApiPath>("SupabaseApiPath")({
	method: Schema.String,
	/** The request path without its query string. */
	path: Schema.String,
	requests: Schema.Number,
	errors5xx: Schema.Number,
	p95OriginMs: Schema.Number,
}) {}

/** The ten busiest (method, path) pairs of one project's edge requests. */
export class SupabaseApiTopPathsResponse extends Schema.Class<SupabaseApiTopPathsResponse>(
	"SupabaseApiTopPathsResponse",
)({
	paths: Schema.Array(SupabaseApiPath),
}) {}

export class SupabaseCallerBucket extends Schema.Class<SupabaseCallerBucket>("SupabaseCallerBucket")({
	bucket: Schema.String,
	calls: Schema.Number,
}) {}

/** Calls of one service to the project by product: path prefix for the API, `postgresql` spans for the database. */
export class SupabaseCallerMix extends Schema.Class<SupabaseCallerMix>("SupabaseCallerMix")({
	rest: Schema.Number,
	auth: Schema.Number,
	storage: Schema.Number,
	realtime: Schema.Number,
	functions: Schema.Number,
	postgres: Schema.Number,
	other: Schema.Number,
}) {}

/** One of the org's services calling the project (its Client spans). */
export class SupabaseProjectCaller extends Schema.Class<SupabaseProjectCaller>("SupabaseProjectCaller")({
	serviceName: Schema.String,
	/** Stored spans, not sample-weighted. */
	calls: Schema.Number,
	callsPerMinute: Schema.Number,
	errors: Schema.Number,
	/** Spans with status `Error` over calls, 0..1. */
	errorRate: Schema.Number,
	p95DurationMs: Schema.Number,
	mix: SupabaseCallerMix,
	/** Calls per bucket, for a sparkline; buckets without calls are absent. */
	series: Schema.Array(SupabaseCallerBucket),
}) {}

/** Up to 100 services, busiest first. */
export class SupabaseProjectCallersResponse extends Schema.Class<SupabaseProjectCallersResponse>(
	"SupabaseProjectCallersResponse",
)({
	callers: Schema.Array(SupabaseProjectCaller),
}) {}

export class SupabaseLogIssuesRequest extends Schema.Class<SupabaseLogIssuesRequest>(
	"SupabaseLogIssuesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	/** Omitted: every project of the org. */
	projectRef: Schema.optionalKey(SupabaseProjectRef),
}) {}

/** A recurring WARN-or-worse Supabase log message. */
export class SupabaseLogIssue extends Schema.Class<SupabaseLogIssue>("SupabaseLogIssue")({
	projectRef: Schema.String,
	/** `supabase.log.source`: `edge_logs`, `postgres_logs`, `auth_logs`, ... */
	source: Schema.String,
	/** Edge: `METHOD path status`; auth: its `msg`; else the body. Digit runs read `0`, cut at 200 chars. */
	message: Schema.String,
	count: Schema.Number,
	lastSeen: Schema.String,
	/** Highest OTLP severity number seen: 13 WARN, 17 ERROR, 21 FATAL. */
	maxSeverity: Schema.Number,
}) {}

/** Top 20 by count. */
export class SupabaseLogIssuesResponse extends Schema.Class<SupabaseLogIssuesResponse>(
	"SupabaseLogIssuesResponse",
)({
	issues: Schema.Array(SupabaseLogIssue),
}) {}

// AWS infrastructure page (/infra/aws): `aws.*` metrics from the CloudWatch metric stream.
const AwsInfraKind = Schema.Literals(AWS_INFRA_KIND_IDS)

export class AwsInfraPresenceRequest extends Schema.Class<AwsInfraPresenceRequest>("AwsInfraPresenceRequest")(
	{
		startTime: TinybirdDateTime,
		endTime: TinybirdDateTime,
	},
) {}

export class AwsInfraPresenceResponse extends Schema.Class<AwsInfraPresenceResponse>(
	"AwsInfraPresenceResponse",
)({
	/** The kinds with a metric in the window, in tab order. */
	kinds: Schema.Array(AwsInfraKind),
}) {}

export class AwsInfraMetricsRequest extends Schema.Class<AwsInfraMetricsRequest>("AwsInfraMetricsRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	kind: AwsInfraKind,
}) {}

export class AwsInfraMetricsResponse extends Schema.Class<AwsInfraMetricsResponse>("AwsInfraMetricsResponse")(
	{
		/** One row per resource and metric: see `awsInfraMetricsSQL`. */
		data: Schema.Array(
			Schema.Struct({
				keys: Schema.Array(Schema.String),
				metric: Schema.String,
				total: Schema.Number,
				samples: Schema.Number,
				peak: Schema.Number,
				lastSeen: Schema.String,
			}),
		),
	},
) {}

export class AwsInfraSparklinesRequest extends Schema.Class<AwsInfraSparklinesRequest>(
	"AwsInfraSparklinesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	kind: AwsInfraKind,
}) {}

export class AwsInfraSparklinesResponse extends Schema.Class<AwsInfraSparklinesResponse>(
	"AwsInfraSparklinesResponse",
)({
	/** One row per resource, bucket and metric: see `awsInfraSparklinesSQL`. */
	data: Schema.Array(
		Schema.Struct({
			keys: Schema.Array(Schema.String),
			bucket: Schema.String,
			metric: Schema.String,
			total: Schema.Number,
			samples: Schema.Number,
		}),
	),
}) {}

export class AwsInfraTimeseriesRequest extends Schema.Class<AwsInfraTimeseriesRequest>(
	"AwsInfraTimeseriesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	kind: AwsInfraKind,
	/** The resource's keys, as `AwsInfraMetricsResponse` returns them. */
	keys: Schema.Array(Schema.String.check(Schema.isMaxLength(512))).check(Schema.isMaxLength(8)),
}) {}

export class AwsInfraTimeseriesResponse extends Schema.Class<AwsInfraTimeseriesResponse>(
	"AwsInfraTimeseriesResponse",
)({
	/** One row per bucket and metric: see `awsInfraTimeseriesSQL`. */
	data: Schema.Array(
		Schema.Struct({
			bucket: Schema.String,
			metric: Schema.String,
			total: Schema.Number,
			samples: Schema.Number,
		}),
	),
}) {}

// Vercel infrastructure page (/infra/vercel): log drain records, deployment traces and AI Gateway traces.
const VercelProjectId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))

export class VercelInfraProjectsRequest extends Schema.Class<VercelInfraProjectsRequest>(
	"VercelInfraProjectsRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
}) {}

export const VercelInfraProject = Schema.Struct({
	projectId: Schema.String,
	projectName: Schema.String,
	serviceName: Schema.String,
	requests: Schema.Number,
	requests4xx: Schema.Number,
	requests5xx: Schema.Number,
	cacheHits: Schema.Number,
	cacheLookups: Schema.Number,
	errorLogs: Schema.Number,
	/** ISO-8601. */
	lastSeen: Schema.String,
	/** Request latency at Vercel's edge, from the trace drain; null when the project sends no traces. */
	p50DurationMs: Schema.NullOr(Schema.Number),
	p95DurationMs: Schema.NullOr(Schema.Number),
	/** Function invocations and the cold starts among them, from the trace drain's platform spans. */
	invocations: Schema.Number,
	coldStarts: Schema.Number,
})
export type VercelInfraProject = typeof VercelInfraProject.Type

export class VercelInfraProjectsResponse extends Schema.Class<VercelInfraProjectsResponse>(
	"VercelInfraProjectsResponse",
)({
	projects: Schema.Array(VercelInfraProject),
}) {}

/** The log attribute a project's request breakdown groups by. */
export const VercelInfraBreakdownDimension = Schema.Literals([
	"path",
	"host",
	"region",
	"source",
	"cache",
	"waf",
	"status",
])
export type VercelInfraBreakdownDimension = typeof VercelInfraBreakdownDimension.Type

export class VercelInfraTimeseriesRequest extends Schema.Class<VercelInfraTimeseriesRequest>(
	"VercelInfraTimeseriesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	/** Every project when absent. */
	projectId: Schema.optionalKey(VercelProjectId),
	/** Narrows the requests to one breakdown value: the dimension, then `filterValue`. */
	filterBy: Schema.optionalKey(VercelInfraBreakdownDimension),
	filterValue: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
}) {}

export const VercelInfraRequestBucket = Schema.Struct({
	/** ISO-8601 bucket start. */
	bucket: Schema.String,
	requests: Schema.Number,
	requests2xx: Schema.Number,
	requests3xx: Schema.Number,
	requests4xx: Schema.Number,
	requests5xx: Schema.Number,
	cacheHits: Schema.Number,
	/** Requests Vercel reported a cache status for: the hit-rate denominator. */
	cacheLookups: Schema.Number,
	errorLogs: Schema.Number,
})
export type VercelInfraRequestBucket = typeof VercelInfraRequestBucket.Type

export class VercelInfraRequestTimeseriesResponse extends Schema.Class<VercelInfraRequestTimeseriesResponse>(
	"VercelInfraRequestTimeseriesResponse",
)({
	buckets: Schema.Array(VercelInfraRequestBucket),
}) {}

/** Edge latency and function activity per bucket, from the trace drain. */
export const VercelInfraLatencyBucket = Schema.Struct({
	/** ISO-8601 bucket start. */
	bucket: Schema.String,
	/** Request latency at Vercel's edge; null in a bucket without edge spans. */
	edgeP50Ms: Schema.NullOr(Schema.Number),
	edgeP95Ms: Schema.NullOr(Schema.Number),
	invocations: Schema.Number,
	coldStarts: Schema.Number,
	/** `Invoke Function` duration; null in a bucket without invocations. */
	invokeP50Ms: Schema.NullOr(Schema.Number),
	invokeP95Ms: Schema.NullOr(Schema.Number),
})
export type VercelInfraLatencyBucket = typeof VercelInfraLatencyBucket.Type

export class VercelInfraLatencyTimeseriesResponse extends Schema.Class<VercelInfraLatencyTimeseriesResponse>(
	"VercelInfraLatencyTimeseriesResponse",
)({
	buckets: Schema.Array(VercelInfraLatencyBucket),
}) {}

/** Narrows a breakdown to failing requests. */
export const VercelInfraBreakdownStatus = Schema.Literals(["all", "4xx", "5xx"])
export type VercelInfraBreakdownStatus = typeof VercelInfraBreakdownStatus.Type

export class VercelInfraBreakdownRequest extends Schema.Class<VercelInfraBreakdownRequest>(
	"VercelInfraBreakdownRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	projectId: VercelProjectId,
	dimension: VercelInfraBreakdownDimension,
	/** Every request when absent. */
	status: Schema.optionalKey(VercelInfraBreakdownStatus),
	/** Narrows the requests to one breakdown value: the dimension, then `filterValue`. */
	filterBy: Schema.optionalKey(VercelInfraBreakdownDimension),
	filterValue: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
}) {}

export const VercelInfraBreakdownRow = Schema.Struct({
	/** The attribute's value; empty when Vercel reported none. */
	key: Schema.String,
	requests: Schema.Number,
	requests4xx: Schema.Number,
	requests5xx: Schema.Number,
	cacheHits: Schema.Number,
	cacheLookups: Schema.Number,
	/** Response body bytes. */
	bytes: Schema.Number,
})
export type VercelInfraBreakdownRow = typeof VercelInfraBreakdownRow.Type

export class VercelInfraBreakdownResponse extends Schema.Class<VercelInfraBreakdownResponse>(
	"VercelInfraBreakdownResponse",
)({
	rows: Schema.Array(VercelInfraBreakdownRow),
}) {}

export class VercelInfraProjectDetailRequest extends Schema.Class<VercelInfraProjectDetailRequest>(
	"VercelInfraProjectDetailRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	projectId: VercelProjectId,
}) {}

export const VercelInfraPath = Schema.Struct({
	path: Schema.String,
	requests: Schema.Number,
	requests4xx: Schema.Number,
	requests5xx: Schema.Number,
	cacheHits: Schema.Number,
	/** Requests Vercel reported a cache status for: the hit-rate denominator. */
	cacheLookups: Schema.Number,
})
export type VercelInfraPath = typeof VercelInfraPath.Type

/** One error message template on a Vercel project, from its newest error logs. */
export const VercelInfraErrorMessage = Schema.Struct({
	/** The message with its variable parts as `<*>` (or `<uuid>`, `<ip>`...). */
	pattern: Schema.String,
	/** The newest line in the pattern, in full (up to 2000 characters). */
	sample: Schema.String,
	occurrences: Schema.Number,
	source: Schema.String,
	/** ISO-8601, of the newest line. */
	lastSeen: Schema.String,
	/** The newest line's trace, when it carried one. */
	traceId: Schema.NullOr(Schema.String),
	spanId: Schema.NullOr(Schema.String),
	/** The pattern's longest literal part, for a logs body search; null when none is distinctive. */
	search: Schema.NullOr(Schema.String),
})
export type VercelInfraErrorMessage = typeof VercelInfraErrorMessage.Type

export class VercelInfraProjectDetailResponse extends Schema.Class<VercelInfraProjectDetailResponse>(
	"VercelInfraProjectDetailResponse",
)({
	paths: Schema.Array(VercelInfraPath),
	errors: Schema.Array(VercelInfraErrorMessage),
	/** Error logs the patterns were clustered from: the window's newest, up to the sample cap. */
	errorLogsSampled: Schema.Number,
	/** True when the window had more error logs than the sample holds. */
	errorLogsCapped: Schema.Boolean,
}) {}

const VercelAiGatewayUsageFields = {
	requests: Schema.Number,
	costUsd: Schema.Number,
	inputTokens: Schema.Number,
	outputTokens: Schema.Number,
	errors: Schema.Number,
}

export const VercelAiGatewaySummary = Schema.Struct({
	...VercelAiGatewayUsageFields,
	p50DurationMs: Schema.NullOr(Schema.Number),
	p95DurationMs: Schema.NullOr(Schema.Number),
})
export type VercelAiGatewaySummary = typeof VercelAiGatewaySummary.Type

export const VercelAiGatewayModel = Schema.Struct({
	model: Schema.String,
	provider: Schema.String,
	...VercelAiGatewayUsageFields,
	p95DurationMs: Schema.NullOr(Schema.Number),
})
export type VercelAiGatewayModel = typeof VercelAiGatewayModel.Type

export const VercelAiGatewayProject = Schema.Struct({
	/** Empty for requests made outside a Vercel project. */
	projectId: Schema.String,
	...VercelAiGatewayUsageFields,
})
export type VercelAiGatewayProject = typeof VercelAiGatewayProject.Type

export const VercelAiGatewayBucket = Schema.Struct({
	/** ISO-8601 bucket start. */
	bucket: Schema.String,
	...VercelAiGatewayUsageFields,
})
export type VercelAiGatewayBucket = typeof VercelAiGatewayBucket.Type

export class VercelAiGatewayResponse extends Schema.Class<VercelAiGatewayResponse>("VercelAiGatewayResponse")(
	{
		summary: VercelAiGatewaySummary,
		models: Schema.Array(VercelAiGatewayModel),
		/** Empty when the request named a project. */
		projects: Schema.Array(VercelAiGatewayProject),
		timeseries: Schema.Array(VercelAiGatewayBucket),
	},
) {}

/** A window, for every project or one. */
/**
 * What a Real users read is narrowed to: a route or device type for Speed Insights, a page,
 * referrer or country for Web Analytics. Each read ignores the other's dimensions.
 */
export const VercelRealUsersDimension = Schema.Literals(["route", "device", "page", "referrer", "country"])
export type VercelRealUsersDimension = typeof VercelRealUsersDimension.Type

export class VercelInfraWindowRequest extends Schema.Class<VercelInfraWindowRequest>(
	"VercelInfraWindowRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	/** Every project when absent. */
	projectId: Schema.optionalKey(VercelProjectId),
	filterBy: Schema.optionalKey(VercelRealUsersDimension),
	filterValue: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
}) {}

/** One route of a project: the function behind it, from the trace drain's platform spans. */
export const VercelInfraFunction = Schema.Struct({
	/** The edge request's `http.route`; empty when Vercel reported none. */
	route: Schema.String,
	invocations: Schema.Number,
	coldStarts: Schema.Number,
	p95DurationMs: Schema.Number,
	/** Start VM, Spawn Node.js and Init User Code of one cold start, summed; null without cold starts. */
	initP50Ms: Schema.NullOr(Schema.Number),
	initP95Ms: Schema.NullOr(Schema.Number),
})
export type VercelInfraFunction = typeof VercelInfraFunction.Type

export class VercelInfraFunctionsResponse extends Schema.Class<VercelInfraFunctionsResponse>(
	"VercelInfraFunctionsResponse",
)({
	functions: Schema.Array(VercelInfraFunction),
}) {}

/** One project's functions over time, for every route or one. */
export class VercelInfraFunctionTimeseriesRequest extends Schema.Class<VercelInfraFunctionTimeseriesRequest>(
	"VercelInfraFunctionTimeseriesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	projectId: VercelProjectId,
	/** The edge request's `http.route`; every route when absent. */
	route: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
	/** Only invocations that called this host; every invocation when absent. */
	host: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
}) {}

export const VercelInfraFunctionBucket = Schema.Struct({
	/** ISO-8601 bucket start. */
	bucket: Schema.String,
	invocations: Schema.Number,
	coldStarts: Schema.Number,
	p50DurationMs: Schema.Number,
	p95DurationMs: Schema.Number,
	/** Cold-start init time; 0 in a bucket without a cold start. */
	initP50Ms: Schema.Number,
	initP95Ms: Schema.Number,
})
export type VercelInfraFunctionBucket = typeof VercelInfraFunctionBucket.Type

export class VercelInfraFunctionTimeseriesResponse extends Schema.Class<VercelInfraFunctionTimeseriesResponse>(
	"VercelInfraFunctionTimeseriesResponse",
)({
	buckets: Schema.Array(VercelInfraFunctionBucket),
}) {}

/** One host a project's functions called. */
export const VercelInfraDependency = Schema.Struct({
	host: Schema.String,
	calls: Schema.Number,
	/** Calls that failed: an error status, a 5xx, or no response. */
	errors: Schema.Number,
	p50DurationMs: Schema.Number,
	p95DurationMs: Schema.Number,
})
export type VercelInfraDependency = typeof VercelInfraDependency.Type

export class VercelInfraDependenciesResponse extends Schema.Class<VercelInfraDependenciesResponse>(
	"VercelInfraDependenciesResponse",
)({
	dependencies: Schema.Array(VercelInfraDependency),
}) {}

export const VercelWebVital = Schema.Literals(["LCP", "INP", "CLS", "FCP", "TTFB"])
export type VercelWebVital = typeof VercelWebVital.Type

/** The 75th percentile of one Web Vital over a group; milliseconds, or a score for CLS. */
export const VercelSpeedInsightsReading = Schema.Struct({
	/** The route or device type; empty in `metrics`. */
	key: Schema.String,
	metric: Schema.String,
	p75: Schema.Number,
	samples: Schema.Number,
})
export type VercelSpeedInsightsReading = typeof VercelSpeedInsightsReading.Type

export class VercelSpeedInsightsResponse extends Schema.Class<VercelSpeedInsightsResponse>(
	"VercelSpeedInsightsResponse",
)({
	metrics: Schema.Array(VercelSpeedInsightsReading),
	/** By route and by device type; empty when the request named no project. */
	routes: Schema.Array(VercelSpeedInsightsReading),
	devices: Schema.Array(VercelSpeedInsightsReading),
}) {}

export const VercelWebAnalyticsSummary = Schema.Struct({
	pageViews: Schema.Number,
	/** Distinct device ids among page views; Vercel rotates them daily. */
	uniqueDevices: Schema.Number,
	customEvents: Schema.Number,
})
export type VercelWebAnalyticsSummary = typeof VercelWebAnalyticsSummary.Type

/** One value of a breakdown: page views, or occurrences for a custom event. */
export const VercelWebAnalyticsTop = Schema.Struct({
	value: Schema.String,
	count: Schema.Number,
	devices: Schema.Number,
})
export type VercelWebAnalyticsTop = typeof VercelWebAnalyticsTop.Type

export class VercelWebAnalyticsResponse extends Schema.Class<VercelWebAnalyticsResponse>(
	"VercelWebAnalyticsResponse",
)({
	summary: VercelWebAnalyticsSummary,
	pages: Schema.Array(VercelWebAnalyticsTop),
	referrers: Schema.Array(VercelWebAnalyticsTop),
	countries: Schema.Array(VercelWebAnalyticsTop),
	events: Schema.Array(VercelWebAnalyticsTop),
}) {}

// Google Cloud infrastructure page (/infra/gcp): `gcp.*` metrics from the Google Cloud poller.
const GcpInfraService = Schema.Literals(GCP_INFRA_SERVICE_IDS)

export class GcpInfraPresenceRequest extends Schema.Class<GcpInfraPresenceRequest>("GcpInfraPresenceRequest")(
	{
		startTime: TinybirdDateTime,
		endTime: TinybirdDateTime,
	},
) {}

export class GcpInfraPresenceResponse extends Schema.Class<GcpInfraPresenceResponse>(
	"GcpInfraPresenceResponse",
)({
	/** The services with a metric in the window, in tab order. */
	services: Schema.Array(GcpInfraService),
}) {}

export class GcpInfraMetricsRequest extends Schema.Class<GcpInfraMetricsRequest>("GcpInfraMetricsRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	service: GcpInfraService,
}) {}

export class GcpInfraMetricsResponse extends Schema.Class<GcpInfraMetricsResponse>("GcpInfraMetricsResponse")(
	{
		/** One row per workload, metric and label value: see `gcpInfraMetricsSQL`. */
		data: Schema.Array(
			Schema.Struct({
				keys: Schema.Array(Schema.String),
				metric: Schema.String,
				label: Schema.String,
				total: Schema.Number,
				samples: Schema.Number,
			}),
		),
	},
) {}

export class GcpInfraTimeseriesRequest extends Schema.Class<GcpInfraTimeseriesRequest>(
	"GcpInfraTimeseriesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	source: Schema.Literals(GCP_INFRA_SOURCE_IDS),
	/** The workload's identity values, in the order of the source's `identity`. */
	keys: Schema.Array(Schema.String.check(Schema.isMaxLength(512))).check(Schema.isMaxLength(8)),
}) {}

export class GcpInfraTimeseriesResponse extends Schema.Class<GcpInfraTimeseriesResponse>(
	"GcpInfraTimeseriesResponse",
)({
	/** One row per bucket, metric and label value: see `gcpInfraTimeseriesSQL`. */
	data: Schema.Array(
		Schema.Struct({
			bucket: Schema.String,
			metric: Schema.String,
			label: Schema.String,
			total: Schema.Number,
			samples: Schema.Number,
		}),
	),
}) {}

export class GcpInfraSparklinesRequest extends Schema.Class<GcpInfraSparklinesRequest>(
	"GcpInfraSparklinesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	service: GcpInfraService,
}) {}

export class GcpInfraSparklinesResponse extends Schema.Class<GcpInfraSparklinesResponse>(
	"GcpInfraSparklinesResponse",
)({
	/** One row per workload, bucket and metric: see `gcpInfraSparklinesSQL`. */
	data: Schema.Array(
		Schema.Struct({
			keys: Schema.Array(Schema.String),
			bucket: Schema.String,
			metric: Schema.String,
			total: Schema.Number,
			samples: Schema.Number,
		}),
	),
}) {}

/** A Cloud SQL instance's page: its statements and databases over the window. */
export class GcpCloudSqlInstanceRequest extends Schema.Class<GcpCloudSqlInstanceRequest>(
	"GcpCloudSqlInstanceRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	/** The instance's identity values, in the order of Cloud SQL's `identity`. */
	keys: Schema.Array(Schema.String.check(Schema.isMaxLength(512))).check(Schema.isMaxLength(8)),
}) {}

export class GcpCloudSqlTopQueriesResponse extends Schema.Class<GcpCloudSqlTopQueriesResponse>(
	"GcpCloudSqlTopQueriesResponse",
)({
	/** By total execution time, highest first: see `gcpCloudSqlTopQueriesSQL`. */
	data: Schema.Array(
		Schema.Struct({
			queryHash: Schema.String,
			/** Normalized by Query Insights: literals are `$1`, `$2`, ... */
			statement: Schema.String,
			calls: Schema.Number,
			executionSeconds: Schema.Number,
			lockSeconds: Schema.Number,
			ioSeconds: Schema.Number,
			rowCount: Schema.Number,
			/** Calls-weighted means of each poll's quantile; zero without calls. */
			p50Seconds: Schema.Number,
			p95Seconds: Schema.Number,
		}),
	),
}) {}

export class GcpCloudSqlDatabasesResponse extends Schema.Class<GcpCloudSqlDatabasesResponse>(
	"GcpCloudSqlDatabasesResponse",
)({
	/** In name order: see `gcpCloudSqlDatabasesSQL`. */
	databases: Schema.Array(Schema.String),
}) {}

/** One Query Insights statement's traced counterparts: their slowest client spans. */
export class GcpCloudSqlStatementSpansRequest extends Schema.Class<GcpCloudSqlStatementSpansRequest>(
	"GcpCloudSqlStatementSpansRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	/** The instance's databases, matched against the spans' `db.namespace`. */
	databases: Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(
		Schema.isMinLength(1),
		Schema.isMaxLength(32),
	),
	/** Traced query keys (`DB_QUERY_KEY_SQL`) the statement matched. */
	queryKeys: Schema.Array(Schema.String.check(Schema.isMaxLength(512))).check(
		Schema.isMinLength(1),
		Schema.isMaxLength(16),
	),
}) {}

export class GcpCloudSqlStatementSpansResponse extends Schema.Class<GcpCloudSqlStatementSpansResponse>(
	"GcpCloudSqlStatementSpansResponse",
)({
	/** Slowest first: see `serviceDbQuerySpansQuery`. */
	data: Schema.Array(
		Schema.Struct({
			traceId: Schema.String,
			spanId: Schema.String,
			serviceName: Schema.String,
			/** ISO-8601 UTC. */
			timestamp: Schema.String,
			durationMs: Schema.Number,
		}),
	),
}) {}

// Cloudflare infrastructure page (/infra/cloudflare): per-zone HTTP edge
// analytics and per-Worker invocation analytics from the direct-integration
// poller's metrics. Same conventions as ServiceCloudflareStats — no
// `deploymentEnv` (the poller's metrics carry none), generic record rows,
// counters + percentiles merged server-side for the rollup endpoints.
/**
 * Cloudflare zone dimension filters. Every field is a stored metric attribute, but the poller
 * stores dimensions as single-dimension slices rather than one cube — so which filters a given
 * panel can honor depends on the metric family it reads (`CF_FILTERABLE` in the query engine).
 * Panels echo the rest back as `ignoredFilters` instead of silently dropping them, so the UI can
 * mark itself zone-wide.
 */
const CloudflareZoneFilterFields = {
	hosts: Schema.optionalKey(StringArray),
	cacheStatuses: Schema.optionalKey(StringArray),
	statusClasses: Schema.optionalKey(StringArray),
	paths: Schema.optionalKey(StringArray),
	/** Case-insensitive substring match on the stored path. */
	pathContains: Schema.optionalKey(Schema.String),
	countries: Schema.optionalKey(StringArray),
	methods: Schema.optionalKey(StringArray),
	protocols: Schema.optionalKey(StringArray),
	deviceTypes: Schema.optionalKey(StringArray),
	firewallActions: Schema.optionalKey(StringArray),
	firewallSources: Schema.optionalKey(StringArray),
	firewallRuleIds: Schema.optionalKey(StringArray),
	dnsQueryNames: Schema.optionalKey(StringArray),
	dnsResponseCodes: Schema.optionalKey(StringArray),
}

/** Filter keys the responding panel could not apply — never a silent drop. */
const IgnoredFilters = Schema.Array(Schema.String)

export class CloudflareInfraZonesRequest extends Schema.Class<CloudflareInfraZonesRequest>(
	"CloudflareInfraZonesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	...CloudflareZoneFilterFields,
}) {}

export class CloudflareInfraZonesResponse extends Schema.Class<CloudflareInfraZonesResponse>(
	"CloudflareInfraZonesResponse",
)({
	data: Schema.Array(WireRow),
	ignoredFilters: IgnoredFilters,
}) {}

export class CloudflareInfraZoneTimeseriesRequest extends Schema.Class<CloudflareInfraZoneTimeseriesRequest>(
	"CloudflareInfraZoneTimeseriesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	...CloudflareZoneFilterFields,
}) {}

export class CloudflareInfraZoneTimeseriesResponse extends Schema.Class<CloudflareInfraZoneTimeseriesResponse>(
	"CloudflareInfraZoneTimeseriesResponse",
)({
	data: Schema.Array(WireRow),
	ignoredFilters: IgnoredFilters,
}) {}

// Zone detail page: bucketed breakdowns by HTTP status class and cache
// status plus a latency-percentile timeseries, all scoped to one zone
// pseudo-service (`cloudflare/{zoneName}`). One round-trip for the page.
export class CloudflareInfraZoneDetailRequest extends Schema.Class<CloudflareInfraZoneDetailRequest>(
	"CloudflareInfraZoneDetailRequest",
)({
	serviceName: Schema.String,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	...CloudflareZoneFilterFields,
}) {}

export class CloudflareInfraZoneDetailResponse extends Schema.Class<CloudflareInfraZoneDetailResponse>(
	"CloudflareInfraZoneDetailResponse",
)({
	statusBuckets: Schema.Array(WireRow),
	cacheBuckets: Schema.Array(WireRow),
	latencyBuckets: Schema.Array(WireRow),
	/** Applies to the status/cache charts. */
	ignoredFilters: IgnoredFilters,
	/** Latency gauges carry only `quantile`, so every dimension filter is inapplicable there. */
	latencyIgnoredFilters: IgnoredFilters,
}) {}

// Worker detail page: one Worker pseudo-service (`cloudflare-worker/{scriptName}`) over time:
// invocations by outcome, CPU/duration percentiles, and its Durable Objects.
export class CloudflareInfraWorkerDetailRequest extends Schema.Class<CloudflareInfraWorkerDetailRequest>(
	"CloudflareInfraWorkerDetailRequest",
)({
	serviceName: Schema.String,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	/** Narrows to one account when the same script name exists in several. */
	accountId: Schema.optionalKey(Schema.String),
}) {}

export class CloudflareInfraWorkerDetailResponse extends Schema.Class<CloudflareInfraWorkerDetailResponse>(
	"CloudflareInfraWorkerDetailResponse",
)({
	outcomeBuckets: Schema.Array(WireRow),
	latencyBuckets: Schema.Array(WireRow),
	durableObjectBuckets: Schema.Array(WireRow),
}) {}

export class CloudflareInfraWorkersRequest extends Schema.Class<CloudflareInfraWorkersRequest>(
	"CloudflareInfraWorkersRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
}) {}

export class CloudflareInfraWorkersResponse extends Schema.Class<CloudflareInfraWorkersResponse>(
	"CloudflareInfraWorkersResponse",
)({
	data: Schema.Array(WireRow),
}) {}

// Zone detail page, extended sections: firewall/WAF events and DNS analytics —
// each one round-trip bundling totals + buckets,
// scoped to one zone pseudo-service. Sections whose datasets are absent for
// the zone (plan/config-dependent) simply return empty arrays and the UI
// hides them, mirroring the latency-panel convention.
export class CloudflareInfraZoneSecurityRequest extends Schema.Class<CloudflareInfraZoneSecurityRequest>(
	"CloudflareInfraZoneSecurityRequest",
)({
	serviceName: Schema.String,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	...CloudflareZoneFilterFields,
}) {}

export class CloudflareInfraZoneSecurityResponse extends Schema.Class<CloudflareInfraZoneSecurityResponse>(
	"CloudflareInfraZoneSecurityResponse",
)({
	buckets: Schema.Array(WireRow),
	top: Schema.Array(WireRow),
	ignoredFilters: IgnoredFilters,
}) {}

export class CloudflareInfraZoneDnsRequest extends Schema.Class<CloudflareInfraZoneDnsRequest>(
	"CloudflareInfraZoneDnsRequest",
)({
	serviceName: Schema.String,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	...CloudflareZoneFilterFields,
}) {}

export class CloudflareInfraZoneDnsResponse extends Schema.Class<CloudflareInfraZoneDnsResponse>(
	"CloudflareInfraZoneDnsResponse",
)({
	buckets: Schema.Array(WireRow),
	names: Schema.Array(WireRow),
	ignoredFilters: IgnoredFilters,
}) {}

// Generic per-dimension breakdown for one zone: ranked totals + a stacked
// timeseries + honest coverage. One endpoint serves every dimension, so adding
// a dimension costs a poller metric and a registry row — not a new endpoint,
// handler, client fn and atom each time.
export const CloudflareZoneDimension = Schema.Literals([
	"path",
	"host",
	"country",
	"method",
	"protocol",
	"deviceType",
	"cacheStatus",
	"statusClass",
])

export class CloudflareInfraZoneBreakdownRequest extends Schema.Class<CloudflareInfraZoneBreakdownRequest>(
	"CloudflareInfraZoneBreakdownRequest",
)({
	serviceName: Schema.String,
	dimension: CloudflareZoneDimension,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	limit: Schema.optionalKey(RowLimit),
	...CloudflareZoneFilterFields,
}) {}

export class CloudflareInfraZoneBreakdownResponse extends Schema.Class<CloudflareInfraZoneBreakdownResponse>(
	"CloudflareInfraZoneBreakdownResponse",
)({
	totals: Schema.Array(WireRow),
	buckets: Schema.Array(WireRow),
	/**
	 * Zone requests in the window not attributed to any returned key — the poller's top-N fold plus
	 * Cloudflare's own per-selection row cap. Never negative.
	 */
	unattributed: Schema.Number,
	/**
	 * Earliest datapoint for this breakdown inside the window, or null when it has no rows at all.
	 * A null on a historical window means "not collected for this period", NOT "no traffic" — these
	 * metrics only exist from the poller's first tick forward.
	 */
	coverageStart: Schema.NullOr(Schema.String),
	ignoredFilters: IgnoredFilters,
}) {}

export class CloudflareInfraZoneFacetsRequest extends Schema.Class<CloudflareInfraZoneFacetsRequest>(
	"CloudflareInfraZoneFacetsRequest",
)({
	serviceName: Schema.String,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	...CloudflareZoneFilterFields,
}) {}

export class CloudflareInfraZoneFacetsResponse extends Schema.Class<CloudflareInfraZoneFacetsResponse>(
	"CloudflareInfraZoneFacetsResponse",
)({
	data: Schema.Struct({
		hosts: Schema.Array(FacetRow),
		cacheStatuses: Schema.Array(FacetRow),
		statusClasses: Schema.Array(FacetRow),
		paths: Schema.Array(FacetRow),
		countries: Schema.Array(FacetRow),
		methods: Schema.Array(FacetRow),
		protocols: Schema.Array(FacetRow),
		deviceTypes: Schema.Array(FacetRow),
	}),
}) {}

// Workers-platform resources for the /infra/cloudflare index page: Queues
// (backlog/concurrency gauges under `cloudflare-queue/{id}`) and Durable
// Objects (counters on the implementing `cloudflare-worker/{script}`).
export class CloudflareInfraPlatformResourcesRequest extends Schema.Class<CloudflareInfraPlatformResourcesRequest>(
	"CloudflareInfraPlatformResourcesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
}) {}

export class CloudflareInfraPlatformResourcesResponse extends Schema.Class<CloudflareInfraPlatformResourcesResponse>(
	"CloudflareInfraPlatformResourcesResponse",
)({
	queues: Schema.Array(WireRow),
	durableObjects: Schema.Array(WireRow),
}) {}

// Service-scoped variants for the service-detail page's Dependencies tab.
// Same response shape as the org-wide ServiceDependencies* / ServiceDbEdges*
// pair — adding `serviceName` lets the query pre-filter at the source instead
// of fetching every org-wide edge and discarding ~95% of rows in the client.
export class ServiceDependenciesForServiceRequest extends Schema.Class<ServiceDependenciesForServiceRequest>(
	"ServiceDependenciesForServiceRequest",
)({
	serviceName: ServiceName,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	deploymentEnv: Schema.optional(DeploymentEnvironment),
}) {}

export class ServiceDbEdgesForServiceRequest extends Schema.Class<ServiceDbEdgesForServiceRequest>(
	"ServiceDbEdgesForServiceRequest",
)({
	serviceName: ServiceName,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	deploymentEnv: Schema.optional(DeploymentEnvironment),
}) {}

// Service-detail page bundles
//
// The service-detail page used to fan out N independent Worker requests on
// load — each re-resolving per-org ClickHouse config and paying its own
// browser→Worker round-trip. These bundle endpoints run a tab's queries in a
// single Worker invocation (config resolved once, sub-queries in parallel),
// collapsing the round-trips to 1.

export class ServiceDetailOverviewRequest extends Schema.Class<ServiceDetailOverviewRequest>(
	"ServiceDetailOverviewRequest",
)({
	serviceName: ServiceName,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	// Pre-built all-metrics timeseries request. The single source of truth lives
	// on the client (`makeAllMetricsTimeseriesRequest`, which owns bucket sizing,
	// group-by and the env/commit filters); the handler forwards this verbatim to
	// `queryEngine.execute` rather than reconstructing it server-side.
	timeseries: QueryEngineExecuteRequest,
	// Bucket size for the releases-timeline sub-query (client-computed alongside
	// the timeseries bucket). `BucketSeconds`, not a bare number, for the reason
	// on that schema: it reaches `param.int`, which rejects a fraction.
	releasesBucketSeconds: Schema.optional(BucketSeconds),
}) {}

export class ServiceDetailOverviewResponse extends Schema.Class<ServiceDetailOverviewResponse>(
	"ServiceDetailOverviewResponse",
)({
	timeseries: QueryEngineExecuteResponse,
	releases: Schema.Array(
		Schema.Struct({
			bucket: Schema.String,
			commitSha: CommitSha,
			count: Schema.Number,
			// Error-status spans for this commit in this bucket. Optional so a web
			// build deployed ahead of the API tolerates its absence (defaults to 0).
			errorCount: Schema.optional(Schema.Number),
		}),
	),
	// Distinct non-empty deployment environments this service reports in the
	// window — feeds the environment switcher dropdown (previously an all-services
	// overview scan).
	environments: Schema.Array(Schema.String),
}) {}

// Releases
//
// A release is a commit the moment it starts serving traffic: the
// service-overview rollups key on `vcs.ref.head.revision`, and the first bucket
// a commit appears in is its deploy time. Both endpoints read those rollups; the
// detail additionally bridges to the errors tables through `service.version`.

const ReleaseRow = Schema.Struct({
	serviceName: ServiceName,
	environment: Schema.String,
	commitSha: CommitSha,
	/** Warehouse datetime of the earliest span this version served in the window. */
	firstSeen: Schema.String,
	spanCount: Schema.Number,
	errorCount: Schema.Number,
	p50LatencyMs: Schema.Number,
	p95LatencyMs: Schema.Number,
	p99LatencyMs: Schema.Number,
	apdexScore: Schema.Number,
})
export type ReleaseRow = typeof ReleaseRow.Type

/**
 * One deploy's first minutes against the same minutes just before it on the
 * same environment. `before*` is every other version in that span.
 */
const DeployVerificationRow = Schema.Struct({
	serviceName: ServiceName,
	environment: Schema.String,
	commitSha: CommitSha,
	firstSeen: Schema.String,
	afterSpans: Schema.Number,
	afterErrors: Schema.Number,
	afterP95Ms: Schema.Number,
	beforeSpans: Schema.Number,
	beforeErrors: Schema.Number,
	beforeP95Ms: Schema.Number,
})
export type DeployVerificationRow = typeof DeployVerificationRow.Type

/** One service's deploys in the window, or with `commitSha` one commit across the services it reached. */
export class ServiceDeploysRequest extends Schema.Class<ServiceDeploysRequest>("ServiceDeploysRequest")(
	Schema.Struct({
		serviceName: Schema.optional(ServiceName),
		commitSha: Schema.optional(CommitSha),
		startTime: TinybirdDateTime,
		endTime: TinybirdDateTime,
		environments: OptionalDeploymentEnvs,
	}).check(
		// Neither would read every service's minutes across the org.
		Schema.makeFilter(
			(request: {
				readonly serviceName?: string | undefined
				readonly commitSha?: string | undefined
			}) =>
				request.serviceName !== undefined ||
				request.commitSha !== undefined ||
				"a serviceName or a commitSha is required",
			{ identifier: "ServiceDeploysScoped" },
		),
	),
) {}

/** One side of a recorded deployment, bounded even when the deployment took hours. */
export class DeploymentTrafficRequest extends Schema.Class<DeploymentTrafficRequest>(
	"DeploymentTrafficRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	targets: Schema.Array(
		Schema.Struct({
			service: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
			release: Schema.String.check(Schema.isMaxLength(256)),
		}),
	).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
	environment: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
	region: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
}) {}

export const DeploymentTrafficRow = Schema.Struct({
	errorTypes: Schema.Array(Schema.String),
	service: Schema.String,
	spans: Schema.Number,
	errors: Schema.Number,
	p95Ms: Schema.Number,
	versioned: Schema.Number,
	matched: Schema.Number,
	lastRevision: Schema.String,
})
export type DeploymentTrafficRow = typeof DeploymentTrafficRow.Type
export class DeploymentTrafficResponse extends Schema.Class<DeploymentTrafficResponse>(
	"DeploymentTrafficResponse",
)({
	rows: Schema.Array(DeploymentTrafficRow),
}) {}

export class ServiceDeploysResponse extends Schema.Class<ServiceDeploysResponse>("ServiceDeploysResponse")({
	/** Versions first seen inside the window, newest first. */
	deploys: Schema.Array(DeployVerificationRow),
	/** The width of each side of a verification, in seconds. */
	verifyWindowSeconds: Schema.Number,
}) {}

export class ReleasesListRequest extends Schema.Class<ReleasesListRequest>("ReleasesListRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	environments: OptionalDeploymentEnvs,
	namespaces: OptionalServiceNamespaces,
	services: OptionalServiceNames,
	excludedEnvironments: OptionalDeploymentEnvs,
}) {}

export class ReleasesListResponse extends Schema.Class<ReleasesListResponse>("ReleasesListResponse")({
	/** One row per (service, environment, commit), newest first. */
	releases: Schema.Array(ReleaseRow),
	/** True when the row cap cut older releases off the end. */
	truncated: Schema.Boolean,
}) {}

export class UptimePhaseTimingsRequest extends Schema.Class<UptimePhaseTimingsRequest>(
	"UptimePhaseTimingsRequest",
)({
	monitorId: UptimeMonitorId,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
}) {}

/** A bucket's mean phases (ms) over its checks that got a response; buckets with none are absent. */
const UptimePhaseTimingsPoint = Schema.Struct({
	bucket: Schema.String,
	timedChecks: Schema.Number,
	dnsMs: Schema.Number,
	connectMs: Schema.Number,
	tlsMs: Schema.Number,
	ttfbMs: Schema.Number,
	transferMs: Schema.Number,
})
export type UptimePhaseTimingsPoint = typeof UptimePhaseTimingsPoint.Type

export class UptimePhaseTimingsResponse extends Schema.Class<UptimePhaseTimingsResponse>(
	"UptimePhaseTimingsResponse",
)({
	points: Schema.Array(UptimePhaseTimingsPoint),
}) {}

export class UptimeChecksRequest extends Schema.Class<UptimeChecksRequest>("UptimeChecksRequest")({
	monitorId: UptimeMonitorId,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	/** Most checks returned, newest kept. */
	limit: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(5000)),
	/** Only the failed checks. */
	failedOnly: Schema.optionalKey(Schema.Boolean),
}) {}

/** An HTTP check's phases in ms; a phase the check skipped is 0 (TLS on http://, no body read). */
const UptimeCheckPhases = Schema.Struct({
	dnsMs: Schema.Number,
	connectMs: Schema.Number,
	tlsMs: Schema.Number,
	ttfbMs: Schema.Number,
	transferMs: Schema.Number,
})

const UptimeCheck = Schema.Struct({
	at: Schema.String,
	traceId: TraceId,
	durationMs: Schema.Number,
	ok: Schema.Boolean,
	statusCode: Schema.NullOr(Schema.Number),
	/** Why a failed check failed; null on a pass. */
	error: Schema.NullOr(Schema.String),
	/** Null when the check recorded none: TCP and DNS checks, older checks, no response. */
	phases: Schema.NullOr(UptimeCheckPhases),
})
export type UptimeCheck = typeof UptimeCheck.Type

export class UptimeChecksResponse extends Schema.Class<UptimeChecksResponse>("UptimeChecksResponse")({
	/** Newest first. */
	checks: Schema.Array(UptimeCheck),
}) {}

export class ServiceDependenciesBundleRequest extends Schema.Class<ServiceDependenciesBundleRequest>(
	"ServiceDependenciesBundleRequest",
)({
	serviceName: ServiceName,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	deploymentEnv: Schema.optional(DeploymentEnvironment),
}) {}

export class ServiceDependenciesBundleResponse extends Schema.Class<ServiceDependenciesBundleResponse>(
	"ServiceDependenciesBundleResponse",
)({
	dependencies: Schema.Array(WireRow),
	dbEdges: Schema.Array(WireRow),
	externalEdges: Schema.Array(WireRow),
}) {}

export class ServiceDbQuerySummaryRequest extends Schema.Class<ServiceDbQuerySummaryRequest>(
	"ServiceDbQuerySummaryRequest",
)({
	dbSystem: Schema.String,
	// Scope to one database identity; omitted = all databases of the system,
	// "" = the legacy/unknown node (see ServiceDbQuerySummaryParams).
	dbNamespace: Schema.optional(Schema.String),
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	sourceService: Schema.optional(ServiceName),
	deploymentEnv: Schema.optional(DeploymentEnvironment),
	bucketSeconds: Schema.optional(BucketSeconds),
	topN: Schema.optional(Schema.Number),
}) {}

const ServiceDbQuerySummaryData = Schema.Struct({
	queryCount: Schema.Number,
	estimatedQueryCount: Schema.Number,
	errorCount: Schema.Number,
	estimatedErrorCount: Schema.Number,
	errorRate: Schema.Number,
	avgDurationMs: Schema.Number,
	p50DurationMs: Schema.Number,
	p95DurationMs: Schema.Number,
	activeServiceCount: Schema.Number,
})

const ServiceDbQueryTimeseriesPoint = Schema.Struct({
	bucket: Schema.String,
	queryCount: Schema.Number,
	estimatedQueryCount: Schema.Number,
	errorCount: Schema.Number,
	errorRate: Schema.Number,
	avgDurationMs: Schema.Number,
	p50DurationMs: Schema.Number,
	p95DurationMs: Schema.Number,
})

const ServiceDbTopQuery = Schema.Struct({
	queryKey: Schema.String,
	queryLabel: Schema.String,
	sampleStatement: Schema.String,
	sampleService: Schema.String,
	serviceCount: Schema.Number,
	queryCount: Schema.Number,
	estimatedQueryCount: Schema.Number,
	errorCount: Schema.Number,
	errorRate: Schema.Number,
	avgDurationMs: Schema.Number,
	p50DurationMs: Schema.Number,
	p95DurationMs: Schema.Number,
	lastSeen: Schema.String,
})

export class ServiceDbQuerySummaryResponse extends Schema.Class<ServiceDbQuerySummaryResponse>(
	"ServiceDbQuerySummaryResponse",
)({
	summary: Schema.NullOr(ServiceDbQuerySummaryData),
	timeseries: Schema.Array(ServiceDbQueryTimeseriesPoint),
	topQueries: Schema.Array(ServiceDbTopQuery),
}) {}

const ServicePlatformLiteral = Schema.Literals([
	"kubernetes",
	"cloudflare",
	"gcp",
	"vercel",
	"lambda",
	"web",
	"unknown",
])

export class ServicePlatformsRequest extends Schema.Class<ServicePlatformsRequest>("ServicePlatformsRequest")(
	{
		startTime: TinybirdDateTime,
		endTime: TinybirdDateTime,
		deploymentEnv: Schema.optional(DeploymentEnvironment),
	},
) {}

const ServicePlatformRow = Schema.Struct({
	serviceName: ServiceName,
	platform: ServicePlatformLiteral,
	k8sCluster: Schema.String,
	cloudPlatform: Schema.String,
	cloudProvider: Schema.String,
	faasName: Schema.String,
	mapleSdkType: Schema.String,
	processRuntimeName: Schema.String,
	/** Absent from an API older than service identities. */
	identity: Schema.optionalKey(ServiceIdentity),
})

const ServiceWorkloadKindLiteral = Schema.Literals(["deployment", "statefulset", "daemonset", "unknown"])

export class ServiceWorkloadsRequest extends Schema.Class<ServiceWorkloadsRequest>("ServiceWorkloadsRequest")(
	{
		startTime: TinybirdDateTime,
		endTime: TinybirdDateTime,
		services: Schema.Array(ServiceName),
	},
) {}

const ServiceWorkloadRow = Schema.Struct({
	serviceName: ServiceName,
	workloadKind: ServiceWorkloadKindLiteral,
	workloadName: Schema.String,
	namespace: Schema.String,
	clusterName: Schema.String,
	podCount: Schema.Number,
	avgCpuLimitUtilization: Schema.NullOr(Schema.Number),
	avgMemoryLimitUtilization: Schema.NullOr(Schema.Number),
})

export class ServiceWorkloadsResponse extends Schema.Class<ServiceWorkloadsResponse>(
	"ServiceWorkloadsResponse",
)({
	data: Schema.Array(ServiceWorkloadRow),
}) {}

export class ServiceRuntimesRequest extends Schema.Class<ServiceRuntimesRequest>("ServiceRuntimesRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	services: Schema.Array(ServiceName),
}) {}

/**
 * A platform resource a traced service runs as (`@maple/domain/service-runtimes`). The resource
 * shares the service's name (a Worker's script name is the service name too).
 */
export const ServiceRuntimeRow = Schema.Struct({
	serviceName: ServiceName,
	kind: Schema.Literals(SERVICE_RUNTIME_KIND_IDS),
	/** GCP project, AWS account or Cloudflare account; "" when the series carry none. */
	account: Schema.String,
	region: Schema.String,
	/** ECS cluster. */
	cluster: Schema.String,
	railwayServiceId: Schema.String,
	railwayEnvironmentId: Schema.String,
	railwayEnvironmentName: Schema.String,
	vercelProjectId: Schema.String,
})
export type ServiceRuntimeRow = typeof ServiceRuntimeRow.Type

export class ServiceRuntimesResponse extends Schema.Class<ServiceRuntimesResponse>("ServiceRuntimesResponse")(
	{
		data: Schema.Array(ServiceRuntimeRow),
	},
) {}

export class ServiceProcessRuntimesRequest extends Schema.Class<ServiceProcessRuntimesRequest>(
	"ServiceProcessRuntimesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	serviceName: ServiceName,
}) {}

/** A language runtime the service's spans reported (`process.runtime.*` and the SDK language). */
export const ServiceProcessRuntimeRow = Schema.Struct({
	runtimeName: Schema.String,
	runtimeVersion: Schema.String,
	executableName: Schema.String,
	sdkLanguage: Schema.String,
	spans: Schema.Number,
})
export type ServiceProcessRuntimeRow = typeof ServiceProcessRuntimeRow.Type

export class ServiceProcessRuntimesResponse extends Schema.Class<ServiceProcessRuntimesResponse>(
	"ServiceProcessRuntimesResponse",
)({
	/** Busiest first. */
	data: Schema.Array(ServiceProcessRuntimeRow),
}) {}

import { PROFILE_SPAN_IDS_MAX } from "../profiles"
export { PROFILE_SPAN_IDS_MAX }

/** A span and the spans under it: a sample belongs to the innermost span that was running. */
export const ProfileSpanIds = Schema.Array(SpanId).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(PROFILE_SPAN_IDS_MAX),
)

/** A sample type as a producer names it (`cpu`, `alloc_space`, ...). */
export const ProfileSampleType = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))

/** A frame's function name, as a read may ask for one. */
export const ProfileFunctionName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048))

/** `nanoseconds` | `bytes` | `count`, or `""`: ingest stores a profile that names no unit that way. */
export const ProfileSampleUnit = Schema.String.check(Schema.isMaxLength(128))

/** A value a profile read is narrowed by: an instance id, a version, an attribute's key or value. */
export const ProfileFilterText = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(PROFILE_FILTER_TEXT_MAX),
)

export const PROFILE_ATTRIBUTE_FILTERS_MAX = 8

export const ProfileAttributeFilter = Schema.Struct({ key: ProfileFilterText, value: ProfileFilterText })
export type ProfileAttributeFilter = typeof ProfileAttributeFilter.Type

export const ProfileAttributeFilters = Schema.Array(ProfileAttributeFilter).check(
	Schema.isMaxLength(PROFILE_ATTRIBUTE_FILTERS_MAX),
)

/**
 * What a profile read covers: a service's window (`serviceName`, one environment at most), or the
 * samples linked to spans of one trace (`traceId` with `spanIds`). A read names at least one.
 */
const profileScopeFields = {
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	serviceName: Schema.optionalKey(ServiceName),
	deploymentEnv: Schema.optionalKey(DeploymentEnvironment),
	traceId: Schema.optionalKey(TraceId),
	spanIds: Schema.optionalKey(ProfileSpanIds),
	/** One release of the service: a side of a version diff. */
	serviceVersion: Schema.optionalKey(ProfileFilterText),
	/** One process of the service (`service.instance.id`). */
	serviceInstanceId: Schema.optionalKey(ProfileFilterText),
	/** Every pair must match, on the resource (pod, host) or on the sample (thread). */
	attributes: Schema.optionalKey(ProfileAttributeFilters),
}

export class ProfileSampleTypesRequest extends Schema.Class<ProfileSampleTypesRequest>(
	"ProfileSampleTypesRequest",
)(profileScopeFields) {}

/** One sample type in scope, in one unit, with what it summed to. */
export const ProfileSampleTypeRow = Schema.Struct({
	sampleType: Schema.String,
	/** `nanoseconds` | `bytes` | `count`. */
	sampleUnit: Schema.String,
	value: Schema.Number,
	samples: Schema.Number,
	profiles: Schema.Number,
	/** The summed length of the profiled windows: CPU time over it is average cores. */
	durationNano: Schema.Number,
})
export type ProfileSampleTypeRow = typeof ProfileSampleTypeRow.Type

export class ProfileSampleTypesResponse extends Schema.Class<ProfileSampleTypesResponse>(
	"ProfileSampleTypesResponse",
)({
	/** Heaviest first; empty for a scope without profiles. */
	data: Schema.Array(ProfileSampleTypeRow),
}) {}

export class ProfileStacksRequest extends Schema.Class<ProfileStacksRequest>("ProfileStacksRequest")({
	...profileScopeFields,
	sampleType: ProfileSampleType,
	/** The unit of the sample-type row being read: one type's values only add up within a unit. */
	sampleUnit: ProfileSampleUnit,
	/** Only the stacks with a frame of this name: what a function's callers and stacks are read from. */
	functionName: Schema.optionalKey(ProfileFunctionName),
}) {}

/** What a scope's samples can be narrowed by, the commonest values of each; empty where unreported. */
export class ProfileDimensionsResponse extends Schema.Class<ProfileDimensionsResponse>(
	"ProfileDimensionsResponse",
)({
	instances: Schema.Array(Schema.String),
	pods: Schema.Array(Schema.String),
	threads: Schema.Array(Schema.String),
}) {}

/** One distinct call stack, frames root first, with the value it summed to in scope. */
export const ProfileStackRow = Schema.Struct({
	frames: Schema.Array(Schema.String),
	/** `""` where the producer had no file. */
	files: Schema.Array(Schema.String),
	/** 0 where unknown. */
	lines: Schema.Array(Schema.Number),
	value: Schema.Number,
})
export type ProfileStackRow = typeof ProfileStackRow.Type

export class ProfileStacksResponse extends Schema.Class<ProfileStacksResponse>("ProfileStacksResponse")({
	/** The heaviest stacks, up to the read's cap. */
	stacks: Schema.Array(ProfileStackRow),
	/** Every stack in scope, including those the cap cut off. */
	totalValue: Schema.Number,
	totalStacks: Schema.Number,
	/** True when `stacks` is fewer than `totalStacks`. */
	truncated: Schema.Boolean,
}) {}

export class ServiceMapBundleRequest extends Schema.Class<ServiceMapBundleRequest>("ServiceMapBundleRequest")(
	{
		startTime: TinybirdDateTime,
		endTime: TinybirdDateTime,
		deploymentEnv: Schema.optional(DeploymentEnvironment),
		environments: OptionalDeploymentEnvs,
	},
) {}

export class ServiceMapBundleResponse extends Schema.Class<ServiceMapBundleResponse>(
	"ServiceMapBundleResponse",
)({
	dependencies: Schema.Array(WireRow),
	dbEdges: Schema.Array(WireRow),
	/** The database edges ran past their budget; `dbEdges` is empty, not "no databases". */
	dbEdgesTimedOut: Schema.optionalKey(Schema.Boolean),
	overview: Schema.Array(WireRow),
	platforms: Schema.Array(ServicePlatformRow),
	workloads: Schema.Array(ServiceWorkloadRow),
	/** Optional so a web deploy ahead of the API still decodes the bundle. */
	runtimes: Schema.optionalKey(Schema.Array(ServiceRuntimeRow)),
}) {}

export class ServiceUsageRequest extends Schema.Class<ServiceUsageRequest>("ServiceUsageRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	service: Schema.optional(ServiceName),
	// When both are set, the usage query also returns per-service `previous*`
	// totals for the [previousStartTime, previousEndTime] window in the SAME scan
	// (delta chips) instead of the caller issuing a second request.
	previousStartTime: Schema.optional(TinybirdDateTime),
	previousEndTime: Schema.optional(TinybirdDateTime),
}) {}

export class ServiceUsageResponse extends Schema.Class<ServiceUsageResponse>("ServiceUsageResponse")({
	data: Schema.Array(WireRow),
}) {}

export class ServiceOperationsRequest extends Schema.Class<ServiceOperationsRequest>(
	"ServiceOperationsRequest",
)({
	serviceName: ServiceName,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	environments: Schema.optional(Schema.Array(DeploymentEnvironment)),
	// Bucket size for the per-operation sparkline sub-query (client-computed,
	// like ServiceDetailOverviewRequest.releasesBucketSeconds).
	bucketSeconds: Schema.optional(BucketSeconds),
	limit: Schema.optional(RowLimit),
}) {}

export class ServiceOperationsResponse extends Schema.Class<ServiceOperationsResponse>(
	"ServiceOperationsResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			// Display span name ("GET /api/users") — matches the /traces spanNames
			// filter, which accepts either the raw or rewritten spelling.
			spanName: Schema.String,
			spanCount: Schema.Number,
			estimatedSpanCount: Schema.Number,
			errorCount: Schema.Number,
			estimatedErrorCount: Schema.Number,
			// 0–1 ratio, sampling-weighted.
			errorRate: Schema.Number,
			avgDurationMs: Schema.Number,
			p50DurationMs: Schema.Number,
			p95DurationMs: Schema.Number,
			p99DurationMs: Schema.Number,
			// Sampling-weighted per-bucket counts, joined per operation server-side.
			sparkline: Schema.Array(
				Schema.Struct({
					bucket: Schema.String,
					count: Schema.Number,
				}),
			),
		}),
	),
}) {}

export class ServiceEndpointsRequest extends Schema.Class<ServiceEndpointsRequest>("ServiceEndpointsRequest")(
	{
		serviceName: ServiceName,
		startTime: TinybirdDateTime,
		endTime: TinybirdDateTime,
		environments: Schema.optional(Schema.Array(DeploymentEnvironment)),
		limit: Schema.optional(RowLimit),
	},
) {}

/**
 * The HTTP slice of {@link ServiceOperationsResponse}, with the normalized name
 * pre-split into method and route so the table does not re-derive it per render,
 * and p99 alongside p50/p95.
 */
export class ServiceEndpointsResponse extends Schema.Class<ServiceEndpointsResponse>(
	"ServiceEndpointsResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			// Normalized name ("GET /api/users") — the /traces spanNames filter
			// accepts it, so a row click drills straight through.
			spanName: Schema.String,
			method: Schema.String,
			route: Schema.String,
			spanCount: Schema.Number,
			estimatedSpanCount: Schema.Number,
			errorCount: Schema.Number,
			estimatedErrorCount: Schema.Number,
			// 0–1 ratio, sampling-weighted.
			errorRate: Schema.Number,
			avgDurationMs: Schema.Number,
			p50DurationMs: Schema.Number,
			p95DurationMs: Schema.Number,
			p99DurationMs: Schema.Number,
			// Migration 0048, Server spans only. httpClassifiedSpanCount below spanCount
			// means part of the window predates 0048: the status mix is unknown there.
			httpClassifiedSpanCount: Schema.Number,
			httpStatusCount: Schema.Number,
			http4xxCount: Schema.Number,
			http5xxCount: Schema.Number,
			requestBodyBytes: Schema.Number,
			requestBodyCount: Schema.Number,
		}),
	),
}) {}

/** Every HTTP endpoint of one service merged; the API tab's headline numbers. */
export const ServiceApiTotals = Schema.Struct({
	spanCount: Schema.Number,
	estimatedSpanCount: Schema.Number,
	httpClassifiedSpanCount: Schema.Number,
	httpStatusCount: Schema.Number,
	http4xxCount: Schema.Number,
	http5xxCount: Schema.Number,
	requestBodyBytes: Schema.Number,
	requestBodyCount: Schema.Number,
	p50DurationMs: Schema.Number,
	p95DurationMs: Schema.Number,
	p99DurationMs: Schema.Number,
})

/** One timeseries bucket; `spanName` is `''` for the series merged across endpoints. */
export const ServiceApiBucket = Schema.Struct({
	bucket: Schema.String,
	spanName: Schema.String,
	estimatedSpanCount: Schema.Number,
	/** 0 when the bucket predates the status counters: its status mix is unknown. */
	httpClassifiedSpanCount: Schema.Number,
	httpStatusCount: Schema.Number,
	http4xxCount: Schema.Number,
	http5xxCount: Schema.Number,
	requestBodyBytes: Schema.Number,
	p50DurationMs: Schema.Number,
	p95DurationMs: Schema.Number,
	p99DurationMs: Schema.Number,
})

export class ServiceApiOverviewRequest extends Schema.Class<ServiceApiOverviewRequest>(
	"ServiceApiOverviewRequest",
)({
	serviceName: ServiceName,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	// Both or neither: the totals for the comparison window, same scope.
	previousStartTime: Schema.optional(TinybirdDateTime),
	previousEndTime: Schema.optional(TinybirdDateTime),
	environments: Schema.optional(Schema.Array(DeploymentEnvironment)),
	bucketSeconds: BucketSeconds,
}) {}

export class ServiceApiOverviewResponse extends Schema.Class<ServiceApiOverviewResponse>(
	"ServiceApiOverviewResponse",
)({
	totals: ServiceApiTotals,
	previous: Schema.NullOr(ServiceApiTotals),
	buckets: Schema.Array(ServiceApiBucket),
}) {}

export class ServiceEndpointsTimeseriesRequest extends Schema.Class<ServiceEndpointsTimeseriesRequest>(
	"ServiceEndpointsTimeseriesRequest",
)({
	serviceName: ServiceName,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	environments: Schema.optional(Schema.Array(DeploymentEnvironment)),
	bucketSeconds: BucketSeconds,
	spanNames: Schema.Array(SpanName).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
}) {}

export class ServiceEndpointsTimeseriesResponse extends Schema.Class<ServiceEndpointsTimeseriesResponse>(
	"ServiceEndpointsTimeseriesResponse",
)({
	buckets: Schema.Array(ServiceApiBucket),
}) {}

export class ServiceEndpointStatusBreakdownRequest extends Schema.Class<ServiceEndpointStatusBreakdownRequest>(
	"ServiceEndpointStatusBreakdownRequest",
)({
	serviceName: ServiceName,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	environments: Schema.optional(Schema.Array(DeploymentEnvironment)),
	spanName: Schema.optional(SpanName),
}) {}

export class ServiceEndpointStatusBreakdownResponse extends Schema.Class<ServiceEndpointStatusBreakdownResponse>(
	"ServiceEndpointStatusBreakdownResponse",
)({
	rows: Schema.Array(
		Schema.Struct({
			spanName: Schema.String,
			httpStatusCode: Schema.String,
			// `error.type` as written, '' when the span carried none.
			errorType: Schema.String,
			spanCount: Schema.Number,
			estimatedSpanCount: Schema.Number,
		}),
	),
}) {}

export class ServiceEndpointDetailRequest extends Schema.Class<ServiceEndpointDetailRequest>(
	"ServiceEndpointDetailRequest",
)({
	serviceName: ServiceName,
	spanName: SpanName,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	environments: Schema.optional(Schema.Array(DeploymentEnvironment)),
}) {}

export class ServiceEndpointDetailResponse extends Schema.Class<ServiceEndpointDetailResponse>(
	"ServiceEndpointDetailResponse",
)({
	latencyQuantileLevels: Schema.Array(Schema.Number),
	// Empty when the window holds no request; otherwise one value per level, in ms.
	latencyQuantilesMs: Schema.Array(Schema.Number),
	body: Schema.NullOr(
		Schema.Struct({
			p50Bytes: Schema.Number,
			p95Bytes: Schema.Number,
			maxBytes: Schema.Number,
			count: Schema.Number,
		}),
	),
	userAgents: Schema.Array(Schema.Struct({ value: Schema.String, count: Schema.NullOr(Schema.Number) })),
	slowest: Schema.Array(
		Schema.Struct({
			traceId: Schema.String,
			timestamp: Schema.String,
			durationMs: Schema.Number,
			httpStatusCode: Schema.String,
			bodyBytes: Schema.NullOr(Schema.Number),
		}),
	),
}) {}

export class ListLogsRequest extends Schema.Class<ListLogsRequest>("ListLogsRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	service: Schema.optional(ServiceName),
	severity: Schema.optional(Schema.String),
	/**
	 * Multi-value spellings of `service` / `severity`, and the values each facet filters *out*.
	 *
	 * The scalars came first and stay for the dashboard read-model plans that select exactly one.
	 * The arrays exist because the logs sidebar has always rendered multi-select checkboxes: before
	 * these, it sent `services[0]` and silently dropped every other ticked value.
	 */
	services: Schema.optional(Schema.Array(ServiceName)),
	severities: Schema.optional(Schema.Array(Schema.String)),
	excludedServices: Schema.optional(Schema.Array(ServiceName)),
	excludedSeverities: Schema.optional(Schema.Array(Schema.String)),
	excludedDeploymentEnvs: Schema.optional(Schema.Array(DeploymentEnvironment)),
	excludedNamespaces: Schema.optional(Schema.Array(ServiceNamespace)),
	minSeverity: Schema.optional(Schema.Number),
	traceId: Schema.optional(Schema.String),
	spanId: Schema.optional(Schema.String),
	/**
	 * The `timestamp` of the last row of the previous page, so it is a warehouse
	 * DateTime by contract. Checked as one, because the query builder compares it
	 * against `Timestamp` while the query is still being *built* — before
	 * `CH.compile`, and so outside the Effect that turns a bad literal into a
	 * value. An arbitrary string here was a 500 rather than a 400.
	 */
	cursor: Schema.optional(TinybirdDateTime),
	search: Schema.optional(Schema.String),
	/** Exact OTel event names: only records whose event name is one of these. */
	eventNames: Schema.optional(Schema.Array(Schema.String)),
	deploymentEnv: Schema.optional(DeploymentEnvironment),
	deploymentEnvMatchMode: Schema.optional(Schema.Literal("contains")),
	deploymentEnvs: Schema.optional(Schema.Array(DeploymentEnvironment)),
	namespace: Schema.optional(ServiceNamespace),
	namespaceMatchMode: Schema.optional(Schema.Literal("contains")),
	namespaces: Schema.optional(Schema.Array(ServiceNamespace)),
	// Predicates on `LogAttributes` / `ResourceAttributes`, the /logs "filter in / out" chips.
	attributeFilters: Schema.optional(Schema.Array(AttributeFilter)),
	/** Scopes a log's surrounding context to one instance (`k8s.pod.name`, `service.instance.id`). */
	resourceAttributeFilters: Schema.optional(Schema.Array(AttributeFilter)),
	limit: Schema.optional(RowLimit),
	/** `asc` reads oldest-first from `startTime`. Defaults to newest-first; `cursor` follows the order. */
	order: Schema.optional(Schema.Literals(["asc", "desc"])),
}) {}

export class ListLogsResponse extends Schema.Class<ListLogsResponse>("ListLogsResponse")({
	data: Schema.Array(WireRow),
}) {}

// Exact-match lookup of one log by its composite key (logs have no primary id).
//
// `timestamp` is the raw ClickHouse DateTime64 string, and `TinybirdDateTime`
// is what that shape is: it allows 1-9 fractional digits or none, which is the
// rendering variance across stored rows and upstream drivers that kept this a
// bare `Schema.String`. It cannot stay one, because the value reaches
// `partitionWindowAround` (`Date.parse` → NaN → a thrown RangeError) and then
// `param.dateTimeString`, both under the query runner's `orDie` — so an
// unparseable timestamp was a 500 rather than a 400.
export class GetLogRequest extends Schema.Class<GetLogRequest>("GetLogRequest")({
	timestamp: TinybirdDateTime,
	serviceName: ServiceName,
	traceId: Schema.optional(Schema.String),
	spanId: Schema.optional(Schema.String),
}) {}

// `data` holds 0 or 1 rows — the requested log, or nothing if it aged out.
export class GetLogResponse extends Schema.Class<GetLogResponse>("GetLogResponse")({
	data: Schema.Array(WireRow),
}) {}

export class ListMetricsRequest extends Schema.Class<ListMetricsRequest>("ListMetricsRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	service: Schema.optional(ServiceName),
	metricType: Schema.optional(Schema.String),
	search: Schema.optional(Schema.String),
	/** One metric by its exact name; `search` matches any name that contains it. */
	exactName: Schema.optional(Schema.String),
	limit: Schema.optional(RowLimit),
	offset: Schema.optional(RowOffset),
}) {}

export class ListMetricsResponse extends Schema.Class<ListMetricsResponse>("ListMetricsResponse")({
	data: Schema.Array(WireRow),
}) {}

export class MetricsSummaryRequest extends Schema.Class<MetricsSummaryRequest>("MetricsSummaryRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	service: Schema.optional(ServiceName),
}) {}

export class MetricsSummaryResponse extends Schema.Class<MetricsSummaryResponse>("MetricsSummaryResponse")({
	data: Schema.Array(
		Schema.Struct({
			metricType: Schema.String,
			metricCount: Schema.Number,
			dataPointCount: Schema.Number,
		}),
	),
}) {}

/**
 * A histogram metric's merged bucket counts per time bucket: the distribution heatmap.
 * `filters` are the chart's own (its where clause and scope), so a cell counts what the
 * percentile drawn over it counts.
 */
export class MetricDistributionRequest extends Schema.Class<MetricDistributionRequest>(
	"MetricDistributionRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	filters: MetricsFilters,
}) {}

export const MetricDistributionRow = Schema.Struct({
	bucket: Schema.String,
	/** Null for the lowest explicit bucket, which starts at the lowest observation. */
	lowerBound: Schema.NullOr(Schema.Number),
	/** Null for the unbounded last bucket. */
	upperBound: Schema.NullOr(Schema.Number),
	count: Schema.Number,
})
export type MetricDistributionRow = typeof MetricDistributionRow.Type

export class MetricDistributionResponse extends Schema.Class<MetricDistributionResponse>(
	"MetricDistributionResponse",
)({
	data: Schema.Array(MetricDistributionRow),
}) {}

/** The exemplars on a metric's datapoints: the traces behind its values, highest per time bucket. */
export class MetricExemplarsRequest extends Schema.Class<MetricExemplarsRequest>("MetricExemplarsRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: BucketSeconds,
	filters: MetricsFilters,
	/** One heatmap cell: its time bucket and value range, (lower, upper]; a null edge is open. */
	cell: Schema.optional(
		Schema.Struct({
			bucket: TinybirdDateTime,
			lowerBound: Schema.NullOr(Schema.Finite),
			upperBound: Schema.NullOr(Schema.Finite),
		}),
	),
	/** Exemplars kept per time bucket, highest value first. */
	perBucket: Schema.optional(
		Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 20 })),
	),
	limit: Schema.optional(RowLimit),
}) {}

export const MetricExemplarRow = Schema.Struct({
	bucket: Schema.String,
	timestamp: Schema.String,
	value: Schema.Number,
	traceId: Schema.String,
	spanId: Schema.String,
	serviceName: Schema.String,
})
export type MetricExemplarRow = typeof MetricExemplarRow.Type

export class MetricExemplarsResponse extends Schema.Class<MetricExemplarsResponse>("MetricExemplarsResponse")(
	{
		data: Schema.Array(MetricExemplarRow),
	},
) {}

export class ListHostsRequest extends Schema.Class<ListHostsRequest>("ListHostsRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	search: Schema.optional(Schema.String),
	limit: Schema.optional(RowLimit),
	offset: Schema.optional(RowOffset),
}) {}

/* The figure fields are optional keys, so a web image built with them still decodes a
 * response from an API image built without them (the two images are tagged separately). */
const HostRow = Schema.Struct({
	hostName: Schema.String,
	osType: Schema.String,
	hostArch: Schema.String,
	cloudProvider: Schema.String,
	lastSeen: Schema.String,
	cpuPct: Schema.Number,
	memoryPct: Schema.Number,
	diskPct: Schema.Number,
	load15: Schema.Number,
	/** Logical CPUs; 0 or absent when the host sent no `system.cpu.logical.count` (no core figure). */
	cpuCores: Schema.optionalKey(Schema.Number),
	/** `system.memory.usage` state=used, window average; 0 or absent when the host sent none. */
	memoryUsedBytes: Schema.optionalKey(Schema.Number),
	/** Average used bytes ÷ average used share, so used / total reads as `memoryPct`; 0 or absent when either is missing. */
	memoryTotalBytes: Schema.optionalKey(Schema.Number),
	/** The fullest mount's (the one `diskPct` reads) used bytes and used + free; 0 or absent when not sent. */
	diskUsedBytes: Schema.optionalKey(Schema.Number),
	diskTotalBytes: Schema.optionalKey(Schema.Number),
})

export class ListHostsResponse extends Schema.Class<ListHostsResponse>("ListHostsResponse")({
	data: Schema.Array(HostRow),
}) {}

/**
 * Which Infrastructure surfaces an org actually reports. Drives the sidebar's
 * Infrastructure section, so it is requested on every page load — the query
 * behind it is five short-circuiting existence checks, not five list queries.
 */
export class InfraPresenceRequest extends Schema.Class<InfraPresenceRequest>("InfraPresenceRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
}) {}

export const InfraSurfaceLiteral = Schema.Literals([
	"hosts",
	"containers",
	"k8sPods",
	"k8sNodes",
	"k8sWorkloads",
])
export type InfraSurfaceLiteral = typeof InfraSurfaceLiteral.Type

export class InfraPresenceResponse extends Schema.Class<InfraPresenceResponse>("InfraPresenceResponse")({
	/** Only the surfaces that reported in the window — absent means nothing to show. */
	surfaces: Schema.Array(InfraSurfaceLiteral),
}) {}

export class HostDetailSummaryRequest extends Schema.Class<HostDetailSummaryRequest>(
	"HostDetailSummaryRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	hostName: Schema.String,
}) {}

export class HostDetailSummaryResponse extends Schema.Class<HostDetailSummaryResponse>(
	"HostDetailSummaryResponse",
)({
	data: Schema.NullOr(
		Schema.Struct({
			hostName: Schema.String,
			osType: Schema.String,
			hostArch: Schema.String,
			cloudProvider: Schema.String,
			cloudRegion: Schema.String,
			/** The `src_` id of the source the host last reported through; `""` if unstamped. */
			sourceId: Schema.optionalKey(Schema.String),
			firstSeen: Schema.String,
			lastSeen: Schema.String,
			cpuPct: Schema.Number,
			memoryPct: Schema.Number,
			diskPct: Schema.Number,
			load15: Schema.Number,
			/** Logical CPUs; 0 or absent when the host sent no `system.cpu.logical.count` (no core figure). */
			cpuCores: Schema.optionalKey(Schema.Number),
			/** `system.memory.usage` state=used, window average; 0 or absent when the host sent none. */
			memoryUsedBytes: Schema.optionalKey(Schema.Number),
			/** Average used bytes ÷ average used share, so used / total reads as `memoryPct`; 0 or absent when either is missing. */
			memoryTotalBytes: Schema.optionalKey(Schema.Number),
			/** The fullest mount's (the one `diskPct` reads) used bytes and used + free; 0 or absent when not sent. */
			diskUsedBytes: Schema.optionalKey(Schema.Number),
			diskTotalBytes: Schema.optionalKey(Schema.Number),
		}),
	),
}) {}

export class HostInfraTimeseriesRequest extends Schema.Class<HostInfraTimeseriesRequest>(
	"HostInfraTimeseriesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	hostName: Schema.String,
	metric: Schema.Literals(["cpu", "memory", "filesystem", "network", "load15"]),
	bucketSeconds: Schema.optional(BucketSeconds),
}) {}

export class HostInfraTimeseriesResponse extends Schema.Class<HostInfraTimeseriesResponse>(
	"HostInfraTimeseriesResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			bucket: Schema.String,
			attributeValue: Schema.String,
			value: Schema.Number,
		}),
	),
	groupByAttributeKey: Schema.optional(Schema.String),
	unit: Schema.Literals(["percent", "load", "bytes_per_second"]),
	/** Filesystem only: each mount's used + free bytes, the base of its percent, while it held still. */
	totals: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
}) {}

const WorkloadKindLiteral = Schema.Literals(["deployment", "statefulset", "daemonset", "job"])

/**
 * `saturation` is the peak of CPU-vs-limit or memory-vs-limit over the window,
 * and the default. Sorting on averages hid pods that briefly pinned at 100%.
 */
const PodSortKeyLiteral = Schema.Literals([
	"saturation",
	"cpuUsage",
	"cpuLimitPct",
	"memoryLimitPct",
	"podName",
	"lastSeen",
])
const SortDirectionLiteral = Schema.Literals(["asc", "desc"])

/** One-click fleet scopes from the browse summary band. */
const PodScopeLiteral = Schema.Literals(["saturated", "elevated", "unbounded"])

/**
 * Which slice of the window's pods to return. A windowed list is the union of
 * everything that reported at any point in it, so on an autoscaled fleet most
 * of those pods no longer exist. Defaults to `live` server-side.
 */
const PodLifecycleLiteral = Schema.Literals(["live", "ended", "all"])

export class ListPodsRequest extends Schema.Class<ListPodsRequest>("ListPodsRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	search: Schema.optional(Schema.String),
	podNames: Schema.optional(StringArray),
	namespaces: Schema.optional(StringArray),
	nodeNames: Schema.optional(StringArray),
	clusters: Schema.optional(StringArray),
	deployments: Schema.optional(StringArray),
	statefulsets: Schema.optional(StringArray),
	daemonsets: Schema.optional(StringArray),
	jobs: Schema.optional(StringArray),
	environments: Schema.optional(StringArray),
	computeTypes: Schema.optional(StringArray),
	excludedPodNames: Schema.optional(StringArray),
	excludedNamespaces: Schema.optional(StringArray),
	excludedNodeNames: Schema.optional(StringArray),
	excludedClusters: Schema.optional(StringArray),
	excludedDeployments: Schema.optional(StringArray),
	excludedStatefulsets: Schema.optional(StringArray),
	excludedDaemonsets: Schema.optional(StringArray),
	excludedJobs: Schema.optional(StringArray),
	excludedEnvironments: Schema.optional(StringArray),
	excludedComputeTypes: Schema.optional(StringArray),
	workloadKind: Schema.optional(WorkloadKindLiteral),
	workloadName: Schema.optional(Schema.String),
	scope: Schema.optional(PodScopeLiteral),
	lifecycle: Schema.optional(PodLifecycleLiteral),
	sortBy: Schema.optional(PodSortKeyLiteral),
	sortDir: Schema.optional(SortDirectionLiteral),
	limit: Schema.optional(RowLimit),
	offset: Schema.optional(RowOffset),
}) {}

const PodRow = Schema.Struct({
	podName: Schema.String,
	namespace: Schema.String,
	nodeName: Schema.String,
	clusterName: Schema.String,
	environment: Schema.String,
	deploymentName: Schema.String,
	statefulsetName: Schema.String,
	daemonsetName: Schema.String,
	jobName: Schema.String,
	qosClass: Schema.String,
	podUid: Schema.String,
	computeType: Schema.String,
	lastSeen: Schema.String,
	cpuUsage: Schema.Number,
	cpuLimitPct: Schema.Number,
	memoryLimitPct: Schema.Number,
	cpuRequestPct: Schema.Number,
	memoryRequestPct: Schema.Number,
	cpuUsagePeak: Schema.Number,
	cpuLimitPctPeak: Schema.Number,
	memoryLimitPctPeak: Schema.Number,
	saturation: Schema.Number,
	/**
	 * Figures, optional keys (an older API image sends none): peak memory bytes and the
	 * limits the two percents divide by. 0 or absent = not sent / no limit.
	 */
	memoryBytesPeak: Schema.optionalKey(Schema.Number),
	memoryLimitBytes: Schema.optionalKey(Schema.Number),
	cpuLimitCores: Schema.optionalKey(Schema.Number),
})

export class ListPodsResponse extends Schema.Class<ListPodsResponse>("ListPodsResponse")({
	data: Schema.Array(PodRow),
	/**
	 * Total pods matching the filters, before limit/offset. The list is paged, so
	 * `data.length` only says how many rows came back — without this the UI cannot
	 * tell the difference between "118 pods" and "the first page of 1,284".
	 */
	totalCount: Schema.Number,
}) {}

export class PodsSummaryRequest extends Schema.Class<PodsSummaryRequest>("PodsSummaryRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	namespaces: Schema.optional(StringArray),
	clusters: Schema.optional(StringArray),
	environments: Schema.optional(StringArray),
}) {}

export class PodsSummaryResponse extends Schema.Class<PodsSummaryResponse>("PodsSummaryResponse")({
	/** Still reporting at the window's end — the fleet as it stands. */
	livePods: Schema.Number,
	/** Reported earlier in the window and stopped: scale-in, a rollout, a cycled task. */
	endedPods: Schema.Number,
	saturatedPods: Schema.Number,
	elevatedPods: Schema.Number,
	unboundedPods: Schema.Number,
}) {}

// Containers (Docker) — docker_stats receiver rows, identity (container.name,
// host.name). All percentages are on the 0..1 scale (the queries normalize
// docker's 0..100 gauges) so the web severity toning matches the pod pages.

const ContainerSortKeyLiteral = Schema.Literals([
	"saturation",
	"cpuPct",
	"memoryPct",
	"containerName",
	"lastSeen",
])

/**
 * No `unbounded` scope: running without limits is the norm in plain Docker,
 * so the pod "burning CPU with nothing capping it" bucket doesn't transfer.
 */
const ContainerScopeLiteral = Schema.Literals(["saturated", "elevated", "stale"])

const ContainerFilterFields = {
	search: Schema.optional(Schema.String),
	containerNames: Schema.optional(StringArray),
	hostNames: Schema.optional(StringArray),
	images: Schema.optional(StringArray),
	composeProjects: Schema.optional(StringArray),
	composeServices: Schema.optional(StringArray),
	environments: Schema.optional(StringArray),
	excludedContainerNames: Schema.optional(StringArray),
	excludedHostNames: Schema.optional(StringArray),
	excludedImages: Schema.optional(StringArray),
	excludedComposeProjects: Schema.optional(StringArray),
	excludedComposeServices: Schema.optional(StringArray),
	excludedEnvironments: Schema.optional(StringArray),
} as const

export class ListContainersRequest extends Schema.Class<ListContainersRequest>("ListContainersRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	...ContainerFilterFields,
	scope: Schema.optional(ContainerScopeLiteral),
	sortBy: Schema.optional(ContainerSortKeyLiteral),
	sortDir: Schema.optional(SortDirectionLiteral),
	limit: Schema.optional(RowLimit),
	offset: Schema.optional(RowOffset),
}) {}

const ContainerRow = Schema.Struct({
	containerName: Schema.String,
	hostName: Schema.String,
	containerId: Schema.String,
	imageName: Schema.String,
	composeProject: Schema.String,
	composeService: Schema.String,
	runtime: Schema.String,
	environment: Schema.String,
	lastSeen: Schema.String,
	cpuPct: Schema.Number,
	memoryPct: Schema.Number,
	cpuPctPeak: Schema.Number,
	memoryPctPeak: Schema.Number,
	cpuLimitCores: Schema.Number,
	uptimeSeconds: Schema.Number,
	saturation: Schema.Number,
	/** Peak memory bytes and the limit `memoryPct` divides by (optional keys, as on pods). */
	memoryBytesPeak: Schema.optionalKey(Schema.Number),
	memoryLimitBytes: Schema.optionalKey(Schema.Number),
})

export class ListContainersResponse extends Schema.Class<ListContainersResponse>("ListContainersResponse")({
	data: Schema.Array(ContainerRow),
	/** Total containers matching the filters, before limit/offset (see ListPodsResponse). */
	totalCount: Schema.Number,
}) {}

export class ContainersSummaryRequest extends Schema.Class<ContainersSummaryRequest>(
	"ContainersSummaryRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	hostNames: Schema.optional(StringArray),
	environments: Schema.optional(StringArray),
}) {}

export class ContainersSummaryResponse extends Schema.Class<ContainersSummaryResponse>(
	"ContainersSummaryResponse",
)({
	totalContainers: Schema.Number,
	saturatedContainers: Schema.Number,
	elevatedContainers: Schema.Number,
	staleContainers: Schema.Number,
}) {}

export class ContainerFacetsRequest extends Schema.Class<ContainerFacetsRequest>("ContainerFacetsRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	...ContainerFilterFields,
}) {}

export class ContainerFacetsResponse extends Schema.Class<ContainerFacetsResponse>("ContainerFacetsResponse")(
	{
		data: Schema.Struct({
			containers: Schema.Array(FacetRow),
			hosts: Schema.Array(FacetRow),
			images: Schema.Array(FacetRow),
			composeProjects: Schema.Array(FacetRow),
			composeServices: Schema.Array(FacetRow),
			environments: Schema.Array(FacetRow),
		}),
	},
) {}

export class ContainerDetailSummaryRequest extends Schema.Class<ContainerDetailSummaryRequest>(
	"ContainerDetailSummaryRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	containerName: Schema.String,
	/** Optional narrowing — container names collide across hosts. */
	hostName: Schema.optional(Schema.String),
}) {}

export class ContainerDetailSummaryResponse extends Schema.Class<ContainerDetailSummaryResponse>(
	"ContainerDetailSummaryResponse",
)({
	data: Schema.NullOr(
		Schema.Struct({
			containerName: Schema.String,
			hostName: Schema.String,
			containerId: Schema.String,
			imageName: Schema.String,
			composeProject: Schema.String,
			composeService: Schema.String,
			runtime: Schema.String,
			/** The `src_` id of the source it last reported through; `""` if unstamped. */
			sourceId: Schema.optionalKey(Schema.String),
			firstSeen: Schema.String,
			lastSeen: Schema.String,
			cpuPct: Schema.Number,
			memoryPct: Schema.Number,
			cpuLimitCores: Schema.Number,
			uptimeSeconds: Schema.Number,
			// Counter-side complements from metrics_sum.
			memoryBytesAvg: Schema.Number,
			memoryLimitBytes: Schema.Number,
			restartsDelta: Schema.Number,
			pidsAvg: Schema.Number,
		}),
	),
}) {}

export class ContainerInfraTimeseriesRequest extends Schema.Class<ContainerInfraTimeseriesRequest>(
	"ContainerInfraTimeseriesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	containerName: Schema.String,
	hostName: Schema.optional(Schema.String),
	metric: Schema.Literals(["cpu", "memory_percent", "memory_bytes", "network", "disk_io", "uptime"]),
	bucketSeconds: Schema.optional(BucketSeconds),
}) {}

export class ContainerInfraTimeseriesResponse extends Schema.Class<ContainerInfraTimeseriesResponse>(
	"ContainerInfraTimeseriesResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			bucket: Schema.String,
			attributeValue: Schema.String,
			value: Schema.Number,
		}),
	),
	unit: Schema.Literals(["percent", "bytes", "bytes_per_second", "seconds"]),
}) {}

// Web Analytics
//
// Product analytics over the browser SDK's session data. Every request shares
// the same filter surface so a facet click narrows all five panels identically;
// `WebAnalyticsFilterFields` is spread rather than nested so the wire shape stays
// flat and the web side can build one filter object per page.

const WebAnalyticsFilterFields = {
	host: Schema.optional(Schema.String),
	pagePath: Schema.optional(Schema.String),
	referrerHost: Schema.optional(Schema.String),
	country: Schema.optional(Schema.String),
	deviceType: Schema.optional(Schema.String),
	browserName: Schema.optional(Schema.String),
	osName: Schema.optional(Schema.String),
	language: Schema.optional(Schema.String),
	utmSource: Schema.optional(Schema.String),
	utmMedium: Schema.optional(Schema.String),
	utmCampaign: Schema.optional(Schema.String),
	visitorType: Schema.optional(Schema.Literals(["new", "returning"])),
	// Which agents count. Absent means `all` — the page splits humans from
	// crawlers rather than silently restating every figure on it.
	traffic: Schema.optional(Schema.Literals(["all", "humans", "bots"])),
	// Sessions in which a `track(eventName)` call fired.
	eventName: Schema.optional(Schema.String),
} as const

export class WebAnalyticsSummaryRequest extends Schema.Class<WebAnalyticsSummaryRequest>(
	"WebAnalyticsSummaryRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	...WebAnalyticsFilterFields,
}) {}

export class WebAnalyticsSummaryResponse extends Schema.Class<WebAnalyticsSummaryResponse>(
	"WebAnalyticsSummaryResponse",
)({
	data: Schema.Struct({
		visitors: Schema.Number,
		sessions: Schema.Number,
		newSessions: Schema.Number,
		bouncedSessions: Schema.Number,
		// The coverage numerator: sessions whose SDK build posts the analytics
		// block. `identifiedSessions / sessions` is what the page reports so a
		// visitor count that covers a fraction of traffic never reads as the whole.
		identifiedSessions: Schema.Number,
		// Cookieless sessions, whose new-vs-returning is unknown. Defaults to 0 so a web
		// build that deploys before the API still decodes the older response.
		unknownHistorySessions: Schema.Number.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(0))),
		avgDurationMs: Schema.Number,
		// Sessions from crawlers, headless browsers and other non-human agents,
		// counted within the same filters as every field above — so it is only a
		// share of traffic under the default `traffic: 'all'`.
		botSessions: Schema.Number,
	}),
}) {}

export class WebAnalyticsLiveRequest extends Schema.Class<WebAnalyticsLiveRequest>("WebAnalyticsLiveRequest")(
	{
		// No time range on purpose: "live" is always the window ending now, and a
		// client-pinned one would freeze the counter at the moment the page mounted.
		// The handler resolves it per request, which also keeps the cache key stable
		// across polls — see the `webAnalyticsLive` query definition.
		...WebAnalyticsFilterFields,
	},
) {}

export class WebAnalyticsLiveResponse extends Schema.Class<WebAnalyticsLiveResponse>(
	"WebAnalyticsLiveResponse",
)({
	data: Schema.Struct({
		/** Distinct visitor ids active in the window. 0 on SDK builds with no analytics block. */
		visitors: Schema.Number,
		/** Distinct active sessions — what the badge falls back to when no visitor ids are reported. */
		sessions: Schema.Number,
		/** The window the two counts cover, so the badge's copy comes from the server. */
		windowSeconds: Schema.Number,
	}),
}) {}

export class WebAnalyticsTimeseriesRequest extends Schema.Class<WebAnalyticsTimeseriesRequest>(
	"WebAnalyticsTimeseriesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: Schema.optional(BucketSeconds),
	...WebAnalyticsFilterFields,
}) {}

export class WebAnalyticsTimeseriesResponse extends Schema.Class<WebAnalyticsTimeseriesResponse>(
	"WebAnalyticsTimeseriesResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			bucket: Schema.String,
			visitors: Schema.Number,
			sessions: Schema.Number,
			newSessions: Schema.Number,
			// The per-bucket halves of the same three summary numbers, so the KPI
			// strip can draw a sparkline under each headline. `bouncedSessions` is
			// over `identifiedSessions`, not `sessions` — see the query.
			bouncedSessions: Schema.Number,
			identifiedSessions: Schema.Number,
			unknownHistorySessions: Schema.Number.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(0))),
			avgDurationMs: Schema.Number,
		}),
	),
}) {}

export class WebAnalyticsPageviewsRequest extends Schema.Class<WebAnalyticsPageviewsRequest>(
	"WebAnalyticsPageviewsRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: Schema.optional(BucketSeconds),
	...WebAnalyticsFilterFields,
}) {}

export class WebAnalyticsPageviewsResponse extends Schema.Class<WebAnalyticsPageviewsResponse>(
	"WebAnalyticsPageviewsResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			bucket: Schema.String,
			pageViews: Schema.Number,
			sessions: Schema.Number,
		}),
	),
}) {}

export class WebAnalyticsPagesRequest extends Schema.Class<WebAnalyticsPagesRequest>(
	"WebAnalyticsPagesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	limit: Schema.optional(RowLimit),
	...WebAnalyticsFilterFields,
}) {}

export class WebAnalyticsPagesResponse extends Schema.Class<WebAnalyticsPagesResponse>(
	"WebAnalyticsPagesResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			host: Schema.String,
			pagePath: Schema.String,
			pageViews: Schema.Number,
			sessions: Schema.Number,
		}),
	),
}) {}

export class WebAnalyticsEventsRequest extends Schema.Class<WebAnalyticsEventsRequest>(
	"WebAnalyticsEventsRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	limit: Schema.optional(RowLimit),
	...WebAnalyticsFilterFields,
}) {}

export class WebAnalyticsEventsResponse extends Schema.Class<WebAnalyticsEventsResponse>(
	"WebAnalyticsEventsResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			events: Schema.Number,
			sessions: Schema.Number,
		}),
	),
}) {}

export class WebAnalyticsBreakdownsRequest extends Schema.Class<WebAnalyticsBreakdownsRequest>(
	"WebAnalyticsBreakdownsRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	limitPerDimension: Schema.optional(RowLimit),
	...WebAnalyticsFilterFields,
}) {}

export class WebAnalyticsBreakdownsResponse extends Schema.Class<WebAnalyticsBreakdownsResponse>(
	"WebAnalyticsBreakdownsResponse",
)({
	data: Schema.Struct({
		referrerHosts: Schema.Array(FacetRow),
		countries: Schema.Array(FacetRow),
		deviceTypes: Schema.Array(FacetRow),
		browsers: Schema.Array(FacetRow),
		operatingSystems: Schema.Array(FacetRow),
		languages: Schema.Array(FacetRow),
		utmSources: Schema.Array(FacetRow),
		utmMediums: Schema.Array(FacetRow),
		utmCampaigns: Schema.Array(FacetRow),
		entryPaths: Schema.Array(FacetRow),
		exitPaths: Schema.Array(FacetRow),
		hosts: Schema.Array(FacetRow),
	}),
}) {}

// Web Analytics AI tab: referrals under the page's filters, crawls under host/path only.

export class WebAnalyticsAiReferralsRequest extends Schema.Class<WebAnalyticsAiReferralsRequest>(
	"WebAnalyticsAiReferralsRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	bucketSeconds: Schema.optional(BucketSeconds),
	...WebAnalyticsFilterFields,
}) {}

export class WebAnalyticsAiReferralsResponse extends Schema.Class<WebAnalyticsAiReferralsResponse>(
	"WebAnalyticsAiReferralsResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			bucket: Schema.String,
			/** An `AI_PRODUCTS` id from `@maple/domain/ai-traffic`. */
			product: Schema.String,
			sessions: Schema.Number,
		}),
	),
}) {}

export class WebAnalyticsAiCrawlersRequest extends Schema.Class<WebAnalyticsAiCrawlersRequest>(
	"WebAnalyticsAiCrawlersRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	host: Schema.optional(Schema.String),
	pagePath: Schema.optional(Schema.String),
	pagesLimit: Schema.optional(RowLimit),
}) {}

export class WebAnalyticsAiCrawlersResponse extends Schema.Class<WebAnalyticsAiCrawlersResponse>(
	"WebAnalyticsAiCrawlersResponse",
)({
	data: Schema.Struct({
		crawlers: Schema.Array(
			Schema.Struct({
				/** An `AI_CRAWLERS` name from `@maple/domain/ai-traffic`. */
				crawler: Schema.String,
				requests: Schema.Number,
				failedRequests: Schema.Number,
				pages: Schema.Number,
				lastSeen: Schema.String,
			}),
		),
		formats: Schema.Array(
			Schema.Struct({
				format: Schema.Literals(["markdown", "llms", "html", "other"]),
				requests: Schema.Number,
				failedRequests: Schema.Number,
				pages: Schema.Number,
				crawlers: Schema.Array(Schema.String),
			}),
		),
		pages: Schema.Array(
			Schema.Struct({
				host: Schema.String,
				path: Schema.String,
				requests: Schema.Number,
				crawlers: Schema.Array(Schema.String),
				lastSeen: Schema.String,
			}),
		),
	}),
}) {}

// Google Search Console: performance imported into the ingest-pinned `search_console_daily`.
// Every read names one enabled property; the window is the page's own, floored to Google's days.

/** A real calendar day: `2026-02-31` round-trips through UTC to another date, so it is rejected. */
const isCalendarDay = (value: string): boolean => {
	const date = DT.make(`${value}T00:00:00Z`)
	return Option.isSome(date) && DT.formatIsoDateUtc(date.value) === value
}

/** A Google (Pacific) day, `YYYY-MM-DD`. */
export const SearchConsoleDay = Schema.String.check(
	Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u),
	Schema.makeFilter((value: string) => isCalendarDay(value) || "Expected a calendar date as YYYY-MM-DD"),
)

const SearchConsoleWindowFields = {
	siteUrl: SearchConsoleSiteUrl,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	/** The property's last complete day (`completeThrough`): the window ends there at the latest. */
	completeThrough: Schema.optionalKey(SearchConsoleDay),
} as const

export const SearchConsoleSortKey = Schema.Literals(["clicks", "impressions", "ctr", "position"])
export type SearchConsoleSortKey = typeof SearchConsoleSortKey.Type

const SearchConsoleMetricFields = {
	clicks: Schema.Number,
	impressions: Schema.Number,
	/** clicks / impressions, 0..1; 0 with no impressions. */
	ctr: Schema.Number,
	/** Impression-weighted average position, 0 with no impressions. Lower is better. */
	position: Schema.Number,
} as const

export class SearchConsoleOverviewRequest extends Schema.Class<SearchConsoleOverviewRequest>(
	"SearchConsoleOverviewRequest",
)(SearchConsoleWindowFields) {}

export const SearchConsoleOverview = Schema.Struct({
	...SearchConsoleMetricFields,
	/** The same four over the equal-length period just before the window. */
	previous: Schema.Struct(SearchConsoleMetricFields),
})
export type SearchConsoleOverview = typeof SearchConsoleOverview.Type

export class SearchConsoleOverviewResponse extends Schema.Class<SearchConsoleOverviewResponse>(
	"SearchConsoleOverviewResponse",
)({
	data: SearchConsoleOverview,
}) {}

export const SearchConsolePoint = Schema.Struct({
	/** Google's (Pacific) day, `YYYY-MM-DD`. */
	date: Schema.String,
	...SearchConsoleMetricFields,
})

export class SearchConsoleTimeseriesRequest extends Schema.Class<SearchConsoleTimeseriesRequest>(
	"SearchConsoleTimeseriesRequest",
)(SearchConsoleWindowFields) {}

export class SearchConsoleTimeseriesResponse extends Schema.Class<SearchConsoleTimeseriesResponse>(
	"SearchConsoleTimeseriesResponse",
)({
	data: Schema.Array(SearchConsolePoint),
}) {}

const SearchConsoleListFields = {
	...SearchConsoleWindowFields,
	sortBy: Schema.optionalKey(SearchConsoleSortKey),
	/** Defaults to descending, ascending for position. */
	sortDir: Schema.optionalKey(Schema.Literals(["asc", "desc"])),
	limit: Schema.optionalKey(RowLimit),
	/** A full page URL. */
	page: Schema.optionalKey(Schema.String),
} as const

/** Rows a page or query list returns when the request names no limit. */
export const SEARCH_CONSOLE_LIST_DEFAULT_LIMIT = 50

export class SearchConsoleTopQueriesRequest extends Schema.Class<SearchConsoleTopQueriesRequest>(
	"SearchConsoleTopQueriesRequest",
)({
	...SearchConsoleListFields,
	query: Schema.optionalKey(Schema.String),
	/** Lowercase ISO 3166 alpha-3, as Google reports it. */
	country: Schema.optionalKey(Schema.String),
	device: Schema.optionalKey(Schema.Literals(["desktop", "mobile", "tablet"])),
}) {}

export const SearchConsoleQueryRow = Schema.Struct({ query: Schema.String, ...SearchConsoleMetricFields })

export class SearchConsoleTopQueriesResponse extends Schema.Class<SearchConsoleTopQueriesResponse>(
	"SearchConsoleTopQueriesResponse",
)({
	data: Schema.Array(SearchConsoleQueryRow),
}) {}

// The page grain has no query, country or device (Google drops anonymized traffic when page is
// split by them), so the page list narrows by page only.
export class SearchConsoleTopPagesRequest extends Schema.Class<SearchConsoleTopPagesRequest>(
	"SearchConsoleTopPagesRequest",
)(SearchConsoleListFields) {}

export const SearchConsolePageRow = Schema.Struct({
	/** The full URL Google reports. */
	page: Schema.String,
	/** Normalised like the landing pages: lowercase host, path without a trailing slash. */
	host: Schema.String,
	path: Schema.String,
	...SearchConsoleMetricFields,
})

export class SearchConsoleTopPagesResponse extends Schema.Class<SearchConsoleTopPagesResponse>(
	"SearchConsoleTopPagesResponse",
)({
	data: Schema.Array(SearchConsolePageRow),
}) {}

/** Landing pages a table shows when the request names no limit. */
export const SEARCH_CONSOLE_LANDING_DEFAULT_LIMIT = 100

export class SearchConsoleLandingPagesRequest extends Schema.Class<SearchConsoleLandingPagesRequest>(
	"SearchConsoleLandingPagesRequest",
)({
	...SearchConsoleWindowFields,
	/** Which search pages to take before the join, and their order; defaults to most clicks. */
	sortBy: Schema.optionalKey(SearchConsoleSortKey),
	/** Defaults to descending, ascending for position. */
	sortDir: Schema.optionalKey(Schema.Literals(["asc", "desc"])),
	limit: Schema.optionalKey(RowLimit),
	/** A `track()` event name: sessions entering on the page that fired it count as conversions. */
	conversionEvent: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
}) {}

export const SearchConsoleLandingPage = Schema.Struct({
	/** The most clicked URL Google reported for this host + path. */
	page: Schema.String,
	host: Schema.String,
	path: Schema.String,
	...SearchConsoleMetricFields,
	/** Human sessions that entered on this page from any referrer, from Maple's browser SDK. */
	sessions: Schema.Number,
	/** sessions with one page view over sessions reporting page views; null when none do. */
	bounceRate: Schema.NullOr(Schema.Number),
	/** Entering sessions that fired `conversionEvent`; null when none was asked for. */
	conversions: Schema.NullOr(Schema.Number),
})
export type SearchConsoleLandingPage = typeof SearchConsoleLandingPage.Type

export class SearchConsoleLandingPagesResponse extends Schema.Class<SearchConsoleLandingPagesResponse>(
	"SearchConsoleLandingPagesResponse",
)({
	data: Schema.Array(SearchConsoleLandingPage),
}) {}

// Cloud cost: provider spend synced into the ingest-pinned `cost_daily`, read per whole UTC day.

/** The application database could not be read for the org's cost sources. */
export class CloudCostPersistenceError extends HttpTaggedError<CloudCostPersistenceError>()(
	"@maple/http/errors/CloudCostPersistenceError",
	{ message: Schema.String, cause: Schema.optionalKey(Schema.String) },
	{
		status: 503,
		code: "cloud_cost_persistence_unavailable",
		title: "Cloud cost is temporarily unavailable",
		message: "Cloud cost is temporarily unavailable. Retry in a few seconds.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}

/** The widest window a cost read takes: a little past what `cost_daily` keeps. */
export const COST_MAX_WINDOW_DAYS = 800

/** The years a cost window may name: day arithmetic past 9999 leaves the four-digit year. */
const COST_WINDOW_MIN_YEAR = 2000
const COST_WINDOW_MAX_YEAR = 2100

/**
 * A window bound that names a real instant. The pattern alone lets `2026-13-01` through, which
 * cannot be floored to a day, and `2026-02-30`, which reads another day than the one asked for.
 */
const CostWindowDateTime = TinybirdDateTime.check(
	Schema.makeFilter((value: string) => {
		const instant = `${Str.slice(0, 10)(value)}T${Str.slice(11, 19)(value)}`
		const date = DT.make(`${instant}Z`)
		return (
			(Option.isSome(date) && Str.startsWith(instant)(DT.formatIso(date.value))) ||
			"Expected a real calendar date and time"
		)
	}),
	Schema.makeFilter((value: string) => {
		const year = Number(Str.slice(0, 4)(value))
		return (
			(year >= COST_WINDOW_MIN_YEAR && year <= COST_WINDOW_MAX_YEAR) ||
			`Expected a year from ${COST_WINDOW_MIN_YEAR} to ${COST_WINDOW_MAX_YEAR}`
		)
	}),
)

/** The window is floored to whole UTC days, both ends inclusive. */
const CostWindowFields = {
	startTime: CostWindowDateTime,
	endTime: CostWindowDateTime,
	/** Defaults to `billed`. */
	metric: Schema.optionalKey(CostMetric),
	filters: Schema.optionalKey(CostFilters),
	/**
	 * The one currency to read: nothing converts, so no read adds two together. Without it, the
	 * currency with the most cost in the window.
	 */
	currency: Schema.optionalKey(CostCurrency),
} as const

export class CostTotalsRequest extends Schema.Class<CostTotalsRequest>("CostTotalsRequest")(
	CostWindowFields,
) {}

export class CostTotalsResponse extends Schema.Class<CostTotalsResponse>("CostTotalsResponse")({
	cost: Schema.Number,
	/** The equal-length run of days just before the window. */
	previousCost: Schema.Number,
	/** Days of the window the provider has not finalized yet. */
	estimatedDays: Schema.Number,
	/** The currency every figure is in; "" when the window and the period before have no cost. */
	currency: Schema.String,
	/** Every currency the window and the period before are billed in, `currency` first. */
	currencies: Schema.Array(Schema.String),
	/** Days in the window. */
	days: Schema.Number,
}) {}

/** Series a split timeseries names when the request sets no limit. */
export const COST_TIMESERIES_DEFAULT_LIMIT = 8

const CostSeriesLimit = Schema.Number.check(
	Schema.isInt(),
	Schema.isGreaterThanOrEqualTo(1),
	Schema.isLessThanOrEqualTo(20),
)

export class CostTimeseriesRequest extends Schema.Class<CostTimeseriesRequest>("CostTimeseriesRequest")({
	...CostWindowFields,
	/** Splits each day by this dimension; without it there is one series with key "". */
	groupBy: Schema.optionalKey(CostDimension),
	/** With `groupBy`: the top keys by cost that get their own series; the rest fold into one. */
	limit: Schema.optionalKey(CostSeriesLimit),
}) {}

export const CostSeries = Schema.Struct({
	key: Schema.String,
	/** The series every key outside the top ones folds into; always last. */
	other: Schema.Boolean,
	total: Schema.Number,
	/** One value per entry of `days`, 0 for a day without cost. */
	points: Schema.Array(Schema.Number),
})
export type CostSeries = typeof CostSeries.Type

export class CostTimeseriesResponse extends Schema.Class<CostTimeseriesResponse>("CostTimeseriesResponse")({
	/** The currency every point is in; "" when the window and the period before have no cost. */
	currency: Schema.String,
	/** Every day of the window as `YYYY-MM-DD`, ascending. */
	days: Schema.Array(Schema.String),
	/** By `total`, largest first. */
	series: Schema.Array(CostSeries),
	/** The first day the provider may still restate, or null when every day is final. */
	estimatedFrom: Schema.NullOr(Schema.String),
}) {}

export const CostBreakdownSortBy = Schema.Literals(["cost", "change"])
export type CostBreakdownSortBy = typeof CostBreakdownSortBy.Type

/** Rows a breakdown returns when the request names no limit. */
export const COST_BREAKDOWN_DEFAULT_LIMIT = 50

const CostBreakdownLimit = Schema.Number.check(
	Schema.isInt(),
	Schema.isGreaterThanOrEqualTo(1),
	Schema.isLessThanOrEqualTo(200),
)

export class CostBreakdownRequest extends Schema.Class<CostBreakdownRequest>("CostBreakdownRequest")({
	...CostWindowFields,
	groupBy: CostDimension,
	/** `cost` (the default): largest first. `change`: largest move against the period before. */
	sortBy: Schema.optionalKey(CostBreakdownSortBy),
	limit: Schema.optionalKey(CostBreakdownLimit),
}) {}

export const CostBreakdownRow = Schema.Struct({
	key: Schema.String,
	cost: Schema.Number,
	previousCost: Schema.Number,
})
export type CostBreakdownRow = typeof CostBreakdownRow.Type

export class CostBreakdownResponse extends Schema.Class<CostBreakdownResponse>("CostBreakdownResponse")({
	/** The currency every row is in; "" when the window and the period before have no cost. */
	currency: Schema.String,
	rows: Schema.Array(CostBreakdownRow),
}) {}

/**
 * `paused`: the connection no longer supplies cost; its history stays. `held`: nothing failed, but
 * the sync is waiting (request budget spent, or the org is outside the rollout); `lastError` says
 * which. `pending`: never pulled. `syncing`: still backfilling history. `error`: the last sync failed.
 */
export const CostSourceStatus = Schema.Literals(["paused", "held", "pending", "syncing", "ok", "error"])
export type CostSourceStatus = typeof CostSourceStatus.Type

export const CostSourceSummary = Schema.Struct({
	id: CostSourceId,
	provider: CostProvider,
	/** The id of the provider's connection the source reads through, which its row actions name. */
	connectionRef: Schema.String,
	accountId: Schema.String,
	/** How a reader knows the account, where its id is not it: a Vercel team's slug beside its team id. */
	accountName: Schema.optionalKey(Schema.String),
	status: CostSourceStatus,
	/** The newest and oldest UTC day pulled, `YYYY-MM-DD`; null before the first pull. */
	watermarkDate: Schema.NullOr(Schema.String),
	backfillDate: Schema.NullOr(Schema.String),
	/** The backfill reached the oldest day the sync keeps. */
	historyComplete: Schema.Boolean,
	/** Epoch ms. */
	lastSyncedAt: Schema.NullOr(Schema.Number),
	lastError: Schema.NullOr(Schema.String),
	lastErrorReason: Schema.NullOr(Schema.String),
	/** Billable provider API requests made for the source this UTC month. */
	requestsThisMonth: Schema.Number,
})
export type CostSourceSummary = typeof CostSourceSummary.Type

export class CostSourcesResponse extends Schema.Class<CostSourcesResponse>("CostSourcesResponse")({
	sources: Schema.Array(CostSourceSummary),
}) {}

// Security Center telemetry: scanner probes from `scanner_requests`, runtime versions from
// `service_runtimes_hourly` with the endoflife.date release cycles they are judged against.

export class SecurityExposureRequest extends Schema.Class<SecurityExposureRequest>("SecurityExposureRequest")(
	{
		startTime: TinybirdDateTime,
		endTime: TinybirdDateTime,
		bucketSeconds: Schema.optional(BucketSeconds),
	},
) {}

export class SecurityExposureResponse extends Schema.Class<SecurityExposureResponse>(
	"SecurityExposureResponse",
)({
	data: Schema.Struct({
		signatures: Schema.Array(
			Schema.Struct({
				/** A `PROBE_SIGNATURES` token from `@maple/domain/security-telemetry`, '' for a scanner on an ordinary path. */
				signature: Schema.String,
				service: Schema.String,
				requests: Schema.Number,
				/** Requests whose path holds the token; the rest probed only in the query. */
				inPath: Schema.Number,
				answered: Schema.Number,
				sources: Schema.Number,
				lastSeen: Schema.String,
			}),
		),
		exposed: Schema.Array(
			Schema.Struct({
				service: Schema.String,
				host: Schema.String,
				path: Schema.String,
				signature: Schema.String,
				httpStatus: Schema.Number,
				requests: Schema.Number,
				lastSeen: Schema.String,
				sampleTraceId: Schema.String,
			}),
		),
		sources: Schema.Array(
			Schema.Struct({
				clientAddress: Schema.String,
				requests: Schema.Number,
				signatures: Schema.Number,
				scanner: Schema.String,
				userAgent: Schema.String,
				lastSeen: Schema.String,
				/** Multi-stage behavior the source showed: a sweep, exploit paths, getting past a refusal. */
				stages: Schema.optionalKey(Schema.Array(Schema.Literals(ATTACK_STAGES))),
				/** The autonomous attack agent the source named, '' for none. */
				agent: Schema.optionalKey(Schema.String),
			}),
		),
		timeline: Schema.Array(
			Schema.Struct({ bucket: Schema.String, requests: Schema.Number, answered: Schema.Number }),
		),
	}),
}) {}

export class SecurityRuntimesRequest extends Schema.Class<SecurityRuntimesRequest>("SecurityRuntimesRequest")(
	{
		startTime: TinybirdDateTime,
		endTime: TinybirdDateTime,
	},
) {}

export const RuntimeReleaseRow = Schema.Struct({
	cycle: Schema.String,
	isEol: Schema.Boolean,
	eolFrom: Schema.NullOr(Schema.String),
	latest: Schema.NullOr(Schema.String),
})

/** A known vulnerability in a runtime version (`RuntimeAdvisory` in `@maple/domain/runtime-advisories`). */
export const RuntimeAdvisoryRow = Schema.Struct({
	id: Schema.String,
	url: Schema.String,
	summary: Schema.NullOr(Schema.String),
	severity: Schema.Literals(ADVISORY_SEVERITIES),
	fixedIn: Schema.NullOr(Schema.String),
	published: Schema.NullOr(Schema.String),
})

export class SecurityRuntimesResponse extends Schema.Class<SecurityRuntimesResponse>(
	"SecurityRuntimesResponse",
)({
	data: Schema.Struct({
		runtimes: Schema.Array(
			Schema.Struct({
				service: Schema.String,
				environment: Schema.String,
				runtimeName: Schema.String,
				runtimeVersion: Schema.String,
				/** `process.executable.name`: tells Bun and Deno apart from Node.js under the stock OTel SDK. */
				executableName: Schema.String,
				sdkLanguage: Schema.String,
				sdkName: Schema.String,
				sdkVersion: Schema.String,
				spans: Schema.Number,
				lastSeen: Schema.String,
			}),
		),
		/** Release cycles per `RuntimeProduct` from `@maple/domain/runtime-posture`; a product whose read failed is absent. */
		releases: Schema.Record(Schema.String, Schema.Array(RuntimeReleaseRow)),
		/** Known vulnerabilities per `advisoryKey` (`nodejs@22.4.0`); a version whose read failed is absent. */
		advisories: Schema.Record(Schema.String, Schema.Array(RuntimeAdvisoryRow)),
		/** `advisoryKey`s not read this time because the request's read budget ran out. */
		advisoriesSkipped: Schema.Array(Schema.String),
	}),
}) {}

// Product events — funnels
//
// Step-based conversion funnels over `product_events` (browser page views and
// `track()` calls, server- and mobile-emitted events). The definition schemas
// (`FunnelStep`, `FunnelKeyBy`, `FunnelBreakdownBy`) live in
// `@maple/query-model` so the dashboard widget schema (below `@maple/domain`)
// can store the same shape; they are re-exported here for HTTP consumers. Every
// request keeps the web-analytics filter surface so the `/analytics` sidebar
// narrows a funnel exactly the way it narrows the page-view panels.

export {
	FUNNEL_MAX_STEPS,
	FunnelBreakdownBy,
	FunnelEventStep,
	FunnelKeyBy,
	FunnelPageStep,
	FunnelSessionDimension,
	FunnelSessionStep,
	FunnelStep,
	PATHS_MAX_BRANCHES,
	PATHS_MAX_DEPTH,
	PATHS_OTHER,
	PathsAnchor,
	PathsDirection,
	PathsInclude,
} from "@maple/query-model"

const ProductEventsFunnelFields = {
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	/** 1–10 steps, in order. */
	steps: Schema.Array(FunnelStep),
	keyBy: FunnelKeyBy,
	/** The whole chain must complete within this many seconds of the step-1 event. */
	windowSeconds: Schema.Number,
	...WebAnalyticsFilterFields,
} as const

export class ProductEventsFunnelRequest extends Schema.Class<ProductEventsFunnelRequest>(
	"ProductEventsFunnelRequest",
)(ProductEventsFunnelFields) {}

export class ProductEventsFunnelResponse extends Schema.Class<ProductEventsFunnelResponse>(
	"ProductEventsFunnelResponse",
)({
	/** Exactly one row per step, in step order (1-based `step`). */
	data: Schema.Array(Schema.Struct({ step: Schema.Number, count: Schema.Number })),
}) {}

export class ProductEventsFunnelBreakdownRequest extends Schema.Class<ProductEventsFunnelBreakdownRequest>(
	"ProductEventsFunnelBreakdownRequest",
)({
	...ProductEventsFunnelFields,
	breakdownBy: FunnelBreakdownBy,
	/** Groups to keep, ranked by step-1 count. Default 10, max 20. */
	limit: Schema.optional(RowLimit),
}) {}

export class ProductEventsFunnelBreakdownResponse extends Schema.Class<ProductEventsFunnelBreakdownResponse>(
	"ProductEventsFunnelBreakdownResponse",
)({
	data: Schema.Array(Schema.Struct({ group: Schema.String, step: Schema.Number, count: Schema.Number })),
}) {}

// Drop-off details for the same funnel definition. Two endpoints rather than
// flags on the funnel request so the plain funnel (and `query_funnel`) keep
// their one-query cost; the drop-off widget asks for all three.

export class ProductEventsFunnelTimingRequest extends Schema.Class<ProductEventsFunnelTimingRequest>(
	"ProductEventsFunnelTimingRequest",
)(ProductEventsFunnelFields) {}

export class ProductEventsFunnelTimingResponse extends Schema.Class<ProductEventsFunnelTimingResponse>(
	"ProductEventsFunnelTimingResponse",
)({
	/**
	 * One row per step 2..N, over persons who reached it: milliseconds from the previous step, and
	 * (`sinceStart*`) from step 1.
	 */
	data: Schema.Array(
		Schema.Struct({
			step: Schema.Number,
			p50Ms: Schema.Number,
			p90Ms: Schema.Number,
			sinceStartP50Ms: Schema.Number,
			sinceStartP90Ms: Schema.Number,
		}),
	),
}) {}

export class ProductEventsFunnelLeaversRequest extends Schema.Class<ProductEventsFunnelLeaversRequest>(
	"ProductEventsFunnelLeaversRequest",
)(ProductEventsFunnelFields) {}

export class ProductEventsFunnelLeaversResponse extends Schema.Class<ProductEventsFunnelLeaversResponse>(
	"ProductEventsFunnelLeaversResponse",
)({
	/** Per step 2..N, the most common next event of persons who did not reach it; `next` is `''` when nothing followed. */
	data: Schema.Array(Schema.Struct({ step: Schema.Number, next: Schema.String, count: Schema.Number })),
}) {}

// Paths: the hops after (or before) one anchor event or page.

export class ProductEventsPathsRequest extends Schema.Class<ProductEventsPathsRequest>(
	"ProductEventsPathsRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	anchor: PathsAnchor,
	direction: PathsDirection,
	/** Hops from the anchor, 1..5. */
	depth: Schema.Number,
	/** Named nodes per column, 1..10; the rest fold into `$other`. */
	branches: Schema.Number,
	keyBy: FunnelKeyBy,
	/** How far from the anchor a hop may be. */
	windowSeconds: Schema.Number,
	include: Schema.optional(PathsInclude),
	exclude: Schema.optional(Schema.Array(Schema.String)),
	...WebAnalyticsFilterFields,
}) {}

export class ProductEventsPathsResponse extends Schema.Class<ProductEventsPathsResponse>(
	"ProductEventsPathsResponse",
)({
	/** `toNode` is `''` for a sequence that ended and `$other` for a folded node. */
	data: Schema.Array(
		Schema.Struct({
			hop: Schema.Number,
			fromNode: Schema.String,
			toNode: Schema.String,
			count: Schema.Number,
		}),
	),
}) {}

export class ProductEventNamesRequest extends Schema.Class<ProductEventNamesRequest>(
	"ProductEventNamesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	/** Default 100. */
	limit: Schema.optional(RowLimit),
	...WebAnalyticsFilterFields,
}) {}

export class ProductEventNamesResponse extends Schema.Class<ProductEventNamesResponse>(
	"ProductEventNamesResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			eventName: Schema.String,
			/** `navigation` for page views, `custom` for `track()` calls, `screen` for mobile screens. */
			kind: Schema.String,
			count: Schema.Number,
			sessions: Schema.Number,
			persons: Schema.Number,
		}),
	),
}) {}

/**
 * The product events one trace produced. `traceId` is the branded `TraceId`:
 * it rejects `""`, which would otherwise match every non-trace row in the window.
 */
export class ProductEventsForTraceRequest extends Schema.Class<ProductEventsForTraceRequest>(
	"ProductEventsForTraceRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	traceId: TraceId,
	/** Default 50, max 1000. */
	limit: Schema.optional(RowLimit),
}) {}

export class ProductEventsForTraceResponse extends Schema.Class<ProductEventsForTraceResponse>(
	"ProductEventsForTraceResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			timestamp: Schema.String,
			eventName: Schema.String,
			/** The annotated span within the trace. */
			spanId: Schema.String,
			serviceName: Schema.String,
			userId: Schema.String,
			groupId: Schema.String,
			visitorId: Schema.String,
			sessionId: Schema.String,
			/** The span's attributes as projected by `maple.product_event.include` / `prop.*`. */
			attributes: Schema.Record(Schema.String, Schema.String),
		}),
	),
}) {}

/** Recent traces behind one event name — the analytics side of the same link. */
export class ProductEventTraceSamplesRequest extends Schema.Class<ProductEventTraceSamplesRequest>(
	"ProductEventTraceSamplesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	eventName: Schema.String,
	/** Default 20, max 1000. */
	limit: Schema.optional(RowLimit),
}) {}

export class ProductEventTraceSamplesResponse extends Schema.Class<ProductEventTraceSamplesResponse>(
	"ProductEventTraceSamplesResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			traceId: Schema.String,
			spanId: Schema.String,
			timestamp: Schema.String,
			serviceName: Schema.String,
			userId: Schema.String,
			visitorId: Schema.String,
		}),
	),
}) {}

export class PodFacetsRequest extends Schema.Class<PodFacetsRequest>("PodFacetsRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	search: Schema.optional(Schema.String),
	podNames: Schema.optional(StringArray),
	namespaces: Schema.optional(StringArray),
	nodeNames: Schema.optional(StringArray),
	clusters: Schema.optional(StringArray),
	deployments: Schema.optional(StringArray),
	statefulsets: Schema.optional(StringArray),
	daemonsets: Schema.optional(StringArray),
	jobs: Schema.optional(StringArray),
	environments: Schema.optional(StringArray),
	computeTypes: Schema.optional(StringArray),
	excludedPodNames: Schema.optional(StringArray),
	excludedNamespaces: Schema.optional(StringArray),
	excludedNodeNames: Schema.optional(StringArray),
	excludedClusters: Schema.optional(StringArray),
	excludedDeployments: Schema.optional(StringArray),
	excludedStatefulsets: Schema.optional(StringArray),
	excludedDaemonsets: Schema.optional(StringArray),
	excludedJobs: Schema.optional(StringArray),
	excludedEnvironments: Schema.optional(StringArray),
	excludedComputeTypes: Schema.optional(StringArray),
}) {}

export class PodFacetsResponse extends Schema.Class<PodFacetsResponse>("PodFacetsResponse")({
	data: Schema.Struct({
		pods: Schema.Array(FacetRow),
		namespaces: Schema.Array(FacetRow),
		nodes: Schema.Array(FacetRow),
		clusters: Schema.Array(FacetRow),
		deployments: Schema.Array(FacetRow),
		statefulsets: Schema.Array(FacetRow),
		daemonsets: Schema.Array(FacetRow),
		jobs: Schema.Array(FacetRow),
		environments: Schema.Array(FacetRow),
		computeTypes: Schema.Array(FacetRow),
	}),
}) {}

export class PodDetailSummaryRequest extends Schema.Class<PodDetailSummaryRequest>("PodDetailSummaryRequest")(
	{
		startTime: TinybirdDateTime,
		endTime: TinybirdDateTime,
		podName: Schema.String,
		namespace: Schema.optional(Schema.String),
	},
) {}

export class PodDetailSummaryResponse extends Schema.Class<PodDetailSummaryResponse>(
	"PodDetailSummaryResponse",
)({
	data: Schema.NullOr(
		Schema.Struct({
			podName: Schema.String,
			namespace: Schema.String,
			nodeName: Schema.String,
			clusterName: Schema.optionalKey(Schema.String),
			deploymentName: Schema.String,
			statefulsetName: Schema.String,
			daemonsetName: Schema.String,
			qosClass: Schema.String,
			podUid: Schema.String,
			computeType: Schema.String,
			podStartTime: Schema.String,
			/** The `src_` id of the source it last reported through; `""` if unstamped. */
			sourceId: Schema.optionalKey(Schema.String),
			firstSeen: Schema.String,
			lastSeen: Schema.String,
			cpuUsage: Schema.Number,
			cpuLimitPct: Schema.Number,
			memoryLimitPct: Schema.Number,
			cpuRequestPct: Schema.Number,
			memoryRequestPct: Schema.Number,
			/** `k8s.pod.memory.usage`, window average; 0 or absent when not sent. */
			memoryUsage: Schema.optionalKey(Schema.Number),
			/**
			 * What each share divides by, as usage ÷ share per sample: 0 or absent when unset or it changed
			 * within the window (no figure then, rather than a limit no sample had).
			 */
			cpuLimitCores: Schema.optionalKey(Schema.Number),
			memoryLimitBytes: Schema.optionalKey(Schema.Number),
			cpuRequestCores: Schema.optionalKey(Schema.Number),
			memoryRequestBytes: Schema.optionalKey(Schema.Number),
		}),
	),
}) {}

/**
 * Container restarts for a set of pods, from the cluster receiver's
 * `k8s.container.restarts`. One row per container; the pod list sends its page.
 */
export class PodRestartsRequest extends Schema.Class<PodRestartsRequest>("PodRestartsRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	podNames: Schema.optional(StringArray),
	namespace: Schema.optional(Schema.String),
	limit: Schema.optional(RowLimit),
}) {}

export class PodRestartsResponse extends Schema.Class<PodRestartsResponse>("PodRestartsResponse")({
	data: Schema.Array(
		Schema.Struct({
			podName: Schema.String,
			namespace: Schema.String,
			containerName: Schema.String,
			/** Restarts inside the window (last - first of the running total, floored at 0). */
			restarts: Schema.Number,
			/** The running total at the window's newest sample. */
			totalRestarts: Schema.Number,
			/** Why the container last terminated (OOMKilled, Error, ...); empty when it never has. */
			lastTerminatedReason: Schema.String,
		}),
	),
}) {}

export class PodInfraTimeseriesRequest extends Schema.Class<PodInfraTimeseriesRequest>(
	"PodInfraTimeseriesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	podName: Schema.String,
	namespace: Schema.optional(Schema.String),
	metric: Schema.Literals(["cpu_usage", "cpu_limit", "cpu_request", "memory_limit", "memory_request"]),
	bucketSeconds: Schema.optional(BucketSeconds),
}) {}

export class PodInfraTimeseriesResponse extends Schema.Class<PodInfraTimeseriesResponse>(
	"PodInfraTimeseriesResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			bucket: Schema.String,
			attributeValue: Schema.String,
			value: Schema.Number,
		}),
	),
	unit: Schema.Literals(["percent", "cores"]),
}) {}

export class ListNodesRequest extends Schema.Class<ListNodesRequest>("ListNodesRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	search: Schema.optional(Schema.String),
	nodeNames: Schema.optional(StringArray),
	clusters: Schema.optional(StringArray),
	environments: Schema.optional(StringArray),
	limit: Schema.optional(RowLimit),
	offset: Schema.optional(RowOffset),
}) {}

// Allocatable is 0 when the k8s_cluster receiver did not report it; utilizations are
// usage / allocatable fractions (0-1) and are 0 in that case.
const NodeCapacityFields = {
	cpuUsage: Schema.Number,
	cpuAllocatable: Schema.Number,
	cpuUtilization: Schema.Number,
	memoryUsage: Schema.Number,
	memoryAllocatable: Schema.Number,
	memoryUtilization: Schema.Number,
	uptime: Schema.Number,
}

const NodeRow = Schema.Struct({
	nodeName: Schema.String,
	nodeUid: Schema.String,
	clusterName: Schema.String,
	environment: Schema.String,
	kubeletVersion: Schema.String,
	lastSeen: Schema.String,
	...NodeCapacityFields,
})

export class ListNodesResponse extends Schema.Class<ListNodesResponse>("ListNodesResponse")({
	data: Schema.Array(NodeRow),
}) {}

export class NodeFacetsRequest extends Schema.Class<NodeFacetsRequest>("NodeFacetsRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	search: Schema.optional(Schema.String),
	nodeNames: Schema.optional(StringArray),
	clusters: Schema.optional(StringArray),
	environments: Schema.optional(StringArray),
}) {}

export class NodeFacetsResponse extends Schema.Class<NodeFacetsResponse>("NodeFacetsResponse")({
	data: Schema.Struct({
		nodes: Schema.Array(FacetRow),
		clusters: Schema.Array(FacetRow),
		environments: Schema.Array(FacetRow),
	}),
}) {}

export class NodeDetailSummaryRequest extends Schema.Class<NodeDetailSummaryRequest>(
	"NodeDetailSummaryRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	nodeName: Schema.String,
	/** Optional narrowing — node names collide across clusters (`""` matches untagged telemetry). */
	clusterName: Schema.optional(Schema.String),
}) {}

export class NodeDetailSummaryResponse extends Schema.Class<NodeDetailSummaryResponse>(
	"NodeDetailSummaryResponse",
)({
	data: Schema.NullOr(
		Schema.Struct({
			nodeName: Schema.String,
			clusterName: Schema.optionalKey(Schema.String),
			nodeUid: Schema.String,
			kubeletVersion: Schema.String,
			containerRuntime: Schema.String,
			/** The `src_` id of the source it last reported through; `""` if unstamped. */
			sourceId: Schema.optionalKey(Schema.String),
			firstSeen: Schema.String,
			lastSeen: Schema.String,
			...NodeCapacityFields,
		}),
	),
}) {}

export class NodeInfraTimeseriesRequest extends Schema.Class<NodeInfraTimeseriesRequest>(
	"NodeInfraTimeseriesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	nodeName: Schema.String,
	/** Optional narrowing — node names collide across clusters (`""` matches untagged telemetry). */
	clusterName: Schema.optional(Schema.String),
	metric: Schema.Literals(["cpu_usage", "cpu_utilization", "memory_usage", "memory_utilization", "uptime"]),
	bucketSeconds: Schema.optional(BucketSeconds),
}) {}

export class NodeInfraTimeseriesResponse extends Schema.Class<NodeInfraTimeseriesResponse>(
	"NodeInfraTimeseriesResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			bucket: Schema.String,
			attributeValue: Schema.String,
			value: Schema.Number,
		}),
	),
	unit: Schema.Literals(["cores", "percent", "bytes", "seconds"]),
}) {}

export class ListWorkloadsRequest extends Schema.Class<ListWorkloadsRequest>("ListWorkloadsRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	kind: WorkloadKindLiteral,
	search: Schema.optional(Schema.String),
	workloadNames: Schema.optional(StringArray),
	namespaces: Schema.optional(StringArray),
	clusters: Schema.optional(StringArray),
	environments: Schema.optional(StringArray),
	computeTypes: Schema.optional(StringArray),
	limit: Schema.optional(RowLimit),
	offset: Schema.optional(RowOffset),
}) {}

const WorkloadRow = Schema.Struct({
	workloadName: Schema.String,
	namespace: Schema.String,
	clusterName: Schema.String,
	environment: Schema.String,
	podCount: Schema.Number,
	lastSeen: Schema.String,
	/**
	 * Latest desired / ready count from the cluster collector: replicas for a
	 * Deployment or StatefulSet, scheduled nodes for a DaemonSet, completions for a
	 * Job. Null when the cluster collector isn't reporting for this workload.
	 */
	desiredReplicas: Schema.NullOr(Schema.Number),
	readyReplicas: Schema.NullOr(Schema.Number),
	/** Jobs only: pods that failed. 0 for every other kind. */
	failedPods: Schema.Number,
	/** Container restarts in the window, across every pod. */
	restarts: Schema.Number,
	/** Why a restarting container last terminated (OOMKilled, Error, ...); empty without restarts. */
	lastTerminatedReason: Schema.String,
	/** The worst pod's peak against its limit, 0..1. */
	peakCpuLimitPct: Schema.Number,
	peakMemoryLimitPct: Schema.Number,
	/** Cores in use at the window's end, summed over the pods still reporting. */
	cpuUsage: Schema.Number,
	/** The one limit every pod ran under, so a peak reads as cores or bytes of it; 0 or absent when unset or the pods disagree. */
	cpuLimitCores: Schema.optionalKey(Schema.Number),
	memoryLimitBytes: Schema.optionalKey(Schema.Number),
})

export class ListWorkloadsResponse extends Schema.Class<ListWorkloadsResponse>("ListWorkloadsResponse")({
	data: Schema.Array(WorkloadRow),
}) {}

export class WorkloadFacetsRequest extends Schema.Class<WorkloadFacetsRequest>("WorkloadFacetsRequest")({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	kind: WorkloadKindLiteral,
	search: Schema.optional(Schema.String),
	workloadNames: Schema.optional(StringArray),
	namespaces: Schema.optional(StringArray),
	clusters: Schema.optional(StringArray),
	environments: Schema.optional(StringArray),
	computeTypes: Schema.optional(StringArray),
}) {}

export class WorkloadFacetsResponse extends Schema.Class<WorkloadFacetsResponse>("WorkloadFacetsResponse")({
	data: Schema.Struct({
		workloads: Schema.Array(FacetRow),
		namespaces: Schema.Array(FacetRow),
		clusters: Schema.Array(FacetRow),
		environments: Schema.Array(FacetRow),
		computeTypes: Schema.Array(FacetRow),
	}),
}) {}

export class WorkloadDetailSummaryRequest extends Schema.Class<WorkloadDetailSummaryRequest>(
	"WorkloadDetailSummaryRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	kind: WorkloadKindLiteral,
	workloadName: Schema.String,
	namespace: Schema.optional(Schema.String),
}) {}

export class WorkloadDetailSummaryResponse extends Schema.Class<WorkloadDetailSummaryResponse>(
	"WorkloadDetailSummaryResponse",
)({
	data: Schema.NullOr(
		Schema.Struct({
			workloadName: Schema.String,
			kind: WorkloadKindLiteral,
			namespace: Schema.String,
			podCount: Schema.Number,
			/** The `src_` id of the source it last reported through; `""` if unstamped. */
			sourceId: Schema.optionalKey(Schema.String),
			firstSeen: Schema.String,
			lastSeen: Schema.String,
			avgCpuLimitPct: Schema.Number,
			avgMemoryLimitPct: Schema.Number,
			avgCpuUsage: Schema.Number,
			/** `k8s.pod.memory.usage`, per-pod window average; 0 or absent when not sent. */
			avgMemoryUsage: Schema.optionalKey(Schema.Number),
			/** The one limit every pod ran under; 0 or absent when unset or the pods disagree. */
			cpuLimitCores: Schema.optionalKey(Schema.Number),
			memoryLimitBytes: Schema.optionalKey(Schema.Number),
		}),
	),
}) {}

export class WorkloadInfraTimeseriesRequest extends Schema.Class<WorkloadInfraTimeseriesRequest>(
	"WorkloadInfraTimeseriesRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	kind: WorkloadKindLiteral,
	workloadName: Schema.String,
	namespace: Schema.optional(Schema.String),
	metric: Schema.Literals(["cpu_usage", "cpu_limit", "memory_limit"]),
	groupByPod: Schema.optional(Schema.Boolean),
	bucketSeconds: Schema.optional(BucketSeconds),
}) {}

export class WorkloadInfraTimeseriesResponse extends Schema.Class<WorkloadInfraTimeseriesResponse>(
	"WorkloadInfraTimeseriesResponse",
)({
	data: Schema.Array(
		Schema.Struct({
			bucket: Schema.String,
			attributeValue: Schema.String,
			value: Schema.Number,
		}),
	),
	unit: Schema.Literals(["percent", "cores"]),
}) {}

// Query Builder drafts (persisted by dashboards and alert rules)
//
// Defined in `@maple/query-model`, the leaf both writers can import: alert rules
// persist a draft and so do dashboard widgets, and `@maple/widgets` sits BELOW
// this package (`MapleApi` embeds the widget schemas), so the widget document
// schema cannot reach up here for it. Re-exported so `@maple/domain/http` keeps
// its existing surface.
export {
	LogsQueryDraftSchema,
	MetricsQueryDraftSchema,
	ProductEventsQueryDraftSchema,
	QueryBuilderAddOnsSchema,
	QueryBuilderFormulaSchema,
	type QueryBuilderFormulaPayload,
	type QueryBuilderQueryDraftPayload,
	QueryBuilderQueryDraftSchema,
	TracesQueryDraftSchema,
} from "@maple/query-model"

// Defined in `@maple/widgets` alongside the panel-type table that maps onto it;
// re-exported here so `@maple/domain/http` keeps its existing surface.
export { RawSqlDisplayType }

// Defined alongside the static validator that enforces them; re-exported here
// so `@maple/domain/http` keeps its existing surface.
export {
	MAX_RAW_SQL_ALERT_GROUPS,
	MAX_RAW_SQL_CELL_LENGTH,
	MAX_RAW_SQL_GROUP_KEY_LENGTH,
	MAX_RAW_SQL_LENGTH,
	MAX_RAW_SQL_RESULT_BYTES,
	MAX_RAW_SQL_RESULT_ROWS,
} from "../raw-sql"

export class RawSqlExecuteRequest extends Schema.Class<RawSqlExecuteRequest>("RawSqlExecuteRequest")({
	sql: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_RAW_SQL_LENGTH)),
	displayType: RawSqlDisplayType,
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	granularitySeconds: Schema.optional(Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0))),
}) {}

export class RawSqlExecuteResponse extends Schema.Class<RawSqlExecuteResponse>("RawSqlExecuteResponse")({
	data: Schema.Array(WireRow),
	meta: Schema.Struct({
		rowCount: Schema.Number,
		columns: Schema.Array(Schema.String),
		granularitySeconds: Schema.Number,
	}),
}) {}

/**
 * A PromQL widget query over a window. The server picks the step from the window,
 * `maxDataPoints` and `minStepSeconds`, fills the time built-ins, and shapes the rows
 * for `displayType` with `legendFormat` naming the series.
 */
export class PromqlExecuteRequest extends Schema.Class<PromqlExecuteRequest>("PromqlExecuteRequest")({
	query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_PROMQL_QUERY_LENGTH)),
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	legendFormat: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_PROMQL_LEGEND_LENGTH))),
	minStepSeconds: Schema.optionalKey(Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0))),
	maxDataPoints: Schema.optionalKey(Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0))),
	displayType: Schema.optionalKey(RawSqlDisplayType),
}) {}

export class PromqlExecuteResponse extends Schema.Class<PromqlExecuteResponse>("PromqlExecuteResponse")({
	data: Schema.Array(WireRow),
	meta: Schema.Struct({
		resultType: Schema.Literals(["matrix", "vector", "scalar", "string"]),
		seriesCount: Schema.Number,
		stepSeconds: Schema.Number,
		/** Prometheus-style warnings: the nearest names when a selector matched nothing. */
		warnings: Schema.optionalKey(Schema.Array(Schema.String)),
	}),
}) {}

/**
 * PromQL editor discovery over a window: label names with no `label`, else that label's values
 * (`__name__` lists metric names), narrowed to the series `match` selects.
 */
export class PromqlDiscoverRequest extends Schema.Class<PromqlDiscoverRequest>("PromqlDiscoverRequest")({
	label: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-zA-Z_][a-zA-Z0-9_]*$/))),
	match: Schema.optionalKey(
		Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_PROMQL_QUERY_LENGTH)),
	),
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	limit: Schema.optionalKey(
		Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 1000 })),
	),
}) {}

export class PromqlDiscoverResponse extends Schema.Class<PromqlDiscoverResponse>("PromqlDiscoverResponse")({
	data: Schema.Array(Schema.String),
}) {}

export { RawSqlValidationError }

export class QueryEngineValidationError extends HttpTaggedError<QueryEngineValidationError>()(
	"@maple/http/errors/QueryEngineValidationError",
	{
		message: Schema.String,
		details: Schema.Array(Schema.String),
		/** On a breakdown over a range or span limit: the widest window, ending at end_time, that fits. */
		fittingRangeSeconds: Schema.optionalKey(Schema.Number),
	},
	{
		status: 400,
		code: "query_engine_invalid",
		title: "Invalid query",
		param: "aggregation",
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

/**
 * Internal-API contract member. Production query execution now preserves the
 * underlying warehouse tag, so v2 endpoints must not advertise this wrapper.
 */
export class QueryEngineExecutionError extends HttpTaggedError<QueryEngineExecutionError>()(
	"@maple/http/errors/QueryEngineExecutionError",
	{
		message: Schema.String,
		causeMessage: Schema.optional(Schema.String),
		pipeName: Schema.optional(Schema.String),
	},
	{
		status: 502,
		code: "query_engine_failed",
		title: "Query failed",
		message: "The aggregation query could not be completed.",
		retry: "never",
		recovery: "contact_support",
		exposure: "redacted",
	},
) {}

export class QueryEngineTimeoutError extends HttpTaggedError<QueryEngineTimeoutError>()(
	"@maple/http/errors/QueryEngineTimeoutError",
	{
		message: Schema.String,
	},
	{
		status: 504,
		code: "query_engine_timeout",
		title: "Query timed out",
		message: "The aggregation query timed out. Retry with a narrower time range.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}

/** The query engine returned a result variant that cannot satisfy the requested operation. */
export class QueryEngineResultMismatchError extends HttpTaggedError<QueryEngineResultMismatchError>()(
	"@maple/http/errors/QueryEngineResultMismatchError",
	{
		message: Schema.String,
		expectedKind: Schema.String,
		actualKind: Schema.String,
	},
	{
		status: 500,
		code: "query_engine_result_mismatch",
		title: "Maple returned an invalid query result",
		message: "Maple returned an invalid result for this query.",
		retry: "never",
		recovery: "contact_support",
		exposure: "redacted",
	},
) {}

// Shared arrays — passing the same reference to every endpoint avoids
// constructing dozens of identical inline literals at module load (each one
// drives Effect's HttpApi to build a Schema union internally). This is a perf
// nicety, not a hard requirement: the script-startup CPU concern (Cloudflare
// error 10021) is mitigated at the source by `apps/api/src/worker/http.ts` lazy-
// importing the route graph, so the Schema ASTs never build during upload
// validation.
const queryEngineEndpointErrors = [
	QueryEngineExecutionError,
	QueryEngineTimeoutError,
	...warehouseHttpErrors,
] as const

// The Security Center's telemetry tabs are for engineers and admins, like its findings.
const securityEndpointErrors = [...queryEngineEndpointErrors, DependencyScanForbiddenError] as const

/** What any read of the org's cost can answer with. */
export const costEndpointErrors = [
	CloudCostPersistenceError,
	// A window wider than `COST_MAX_WINDOW_DAYS`.
	QueryEngineValidationError,
	...queryEngineEndpointErrors,
] as const

const validatedQueryEndpointErrors = [
	QueryEngineValidationError,
	QueryEngineExecutionError,
	QueryEngineTimeoutError,
	...warehouseHttpErrors,
] as const

export class QueryEngineApiGroup extends HttpApiGroup.make("queryEngine")
	.add(
		// The one query-execution entry point. Per-item failures ride in the
		// SUCCESS payload (see QueryEngineBatchOutcome); the error list here is
		// for whole-request failures only — auth, decode, a blown batch cap.
		HttpApiEndpoint.post("executeBatch", "/execute-batch", {
			payload: QueryEngineExecuteBatchRequest,
			success: QueryEngineExecuteBatchResponse,
			error: validatedQueryEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("spanHierarchy", "/span-hierarchy", {
			payload: SpanHierarchyRequest,
			success: SpanHierarchyResponse,
			error: queryEngineEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("spanDetail", "/span-detail", {
			payload: SpanDetailRequest,
			success: SpanDetailResponse,
			error: queryEngineEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		// Not `ScopedTelemetry`: `span_links` rows carry no namespace, so a limited role is refused.
		HttpApiEndpoint.post("spanLinkedFrom", "/span-linked-from", {
			payload: SpanLinkedFromRequest,
			success: SpanLinkedFromResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("traceSpanEvents", "/trace-span-events", {
			payload: TraceSpanEventsRequest,
			success: TraceSpanEventsResponse,
			error: queryEngineEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("errorsByType", "/errors-by-type", {
			payload: ErrorsByTypeRequest,
			success: ErrorsByTypeResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("errorsSpark", "/errors-spark", {
			payload: ErrorsSparkRequest,
			success: ErrorsSparkResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("errorsSummary", "/errors-summary", {
			payload: ErrorsSummaryRequest,
			success: ErrorsSummaryResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("errorDetailTraces", "/error-detail-traces", {
			payload: ErrorDetailTracesRequest,
			success: ErrorDetailTracesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("errorRateByService", "/error-rate-by-service", {
			payload: ErrorRateByServiceRequest,
			success: ErrorRateByServiceResponse,
			error: queryEngineEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("serviceOverview", "/service-overview", {
			payload: ServiceOverviewRequest,
			success: ServiceOverviewResponse,
			error: queryEngineEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("serviceHealthSnapshot", "/service-health-snapshot", {
			payload: ServiceHealthSnapshotRequest,
			success: ServiceHealthSnapshotResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("serviceHealthBaseline", "/service-health-baseline", {
			payload: ServiceHealthBaselineRequest,
			success: ServiceHealthBaselineResponse,
			error: queryEngineEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("serviceApdex", "/service-apdex", {
			payload: ServiceApdexRequest,
			success: ServiceApdexResponse,
			error: queryEngineEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("serviceCloudflareStats", "/service-cloudflare-stats", {
			payload: ServiceCloudflareStatsRequest,
			success: ServiceCloudflareStatsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("servicePlanetScaleStats", "/service-planetscale-stats", {
			payload: ServicePlanetScaleStatsRequest,
			success: ServicePlanetScaleStatsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("planetscaleInfraTimeseries", "/planetscale-infra-timeseries", {
			payload: PlanetScaleInfraTimeseriesRequest,
			success: PlanetScaleInfraTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("railwayInfraServices", "/railway-infra-services", {
			payload: RailwayInfraServicesRequest,
			success: RailwayInfraRowsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("railwayInfraServiceTimeseries", "/railway-infra-service-timeseries", {
			payload: RailwayInfraServiceTimeseriesRequest,
			success: RailwayInfraRowsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("supabaseInfraProjects", "/supabase-infra-projects", {
			payload: SupabaseInfraProjectsRequest,
			success: SupabaseInfraRowsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("supabaseInfraProjectTimeseries", "/supabase-infra-project-timeseries", {
			payload: SupabaseInfraProjectTimeseriesRequest,
			success: SupabaseInfraRowsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("supabaseApiTraffic", "/supabase-api-traffic", {
			payload: SupabaseInfraProjectTimeseriesRequest,
			success: SupabaseApiTrafficResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("supabaseApiTopPaths", "/supabase-api-top-paths", {
			payload: SupabaseProjectWindowRequest,
			success: SupabaseApiTopPathsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("supabaseProjectCallers", "/supabase-project-callers", {
			payload: SupabaseInfraProjectTimeseriesRequest,
			success: SupabaseProjectCallersResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("supabaseLogIssues", "/supabase-log-issues", {
			payload: SupabaseLogIssuesRequest,
			success: SupabaseLogIssuesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("awsInfraPresence", "/aws-infra-presence", {
			payload: AwsInfraPresenceRequest,
			success: AwsInfraPresenceResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("awsInfraMetrics", "/aws-infra-metrics", {
			payload: AwsInfraMetricsRequest,
			success: AwsInfraMetricsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("awsInfraSparklines", "/aws-infra-sparklines", {
			payload: AwsInfraSparklinesRequest,
			success: AwsInfraSparklinesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("awsInfraTimeseries", "/aws-infra-timeseries", {
			payload: AwsInfraTimeseriesRequest,
			success: AwsInfraTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("vercelInfraProjects", "/vercel-infra-projects", {
			payload: VercelInfraProjectsRequest,
			success: VercelInfraProjectsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("vercelInfraRequestTimeseries", "/vercel-infra-request-timeseries", {
			payload: VercelInfraTimeseriesRequest,
			success: VercelInfraRequestTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("vercelInfraLatencyTimeseries", "/vercel-infra-latency-timeseries", {
			payload: VercelInfraTimeseriesRequest,
			success: VercelInfraLatencyTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("vercelInfraBreakdown", "/vercel-infra-breakdown", {
			payload: VercelInfraBreakdownRequest,
			success: VercelInfraBreakdownResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("vercelInfraProjectDetail", "/vercel-infra-project-detail", {
			payload: VercelInfraProjectDetailRequest,
			success: VercelInfraProjectDetailResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("vercelAiGateway", "/vercel-ai-gateway", {
			payload: VercelInfraTimeseriesRequest,
			success: VercelAiGatewayResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("vercelInfraFunctions", "/vercel-infra-functions", {
			payload: VercelInfraProjectDetailRequest,
			success: VercelInfraFunctionsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("vercelInfraFunctionTimeseries", "/vercel-infra-function-timeseries", {
			payload: VercelInfraFunctionTimeseriesRequest,
			success: VercelInfraFunctionTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("vercelInfraDependencies", "/vercel-infra-dependencies", {
			payload: VercelInfraProjectDetailRequest,
			success: VercelInfraDependenciesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("vercelSpeedInsights", "/vercel-speed-insights", {
			payload: VercelInfraWindowRequest,
			success: VercelSpeedInsightsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("vercelWebAnalytics", "/vercel-web-analytics", {
			payload: VercelInfraWindowRequest,
			success: VercelWebAnalyticsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("gcpInfraPresence", "/gcp-infra-presence", {
			payload: GcpInfraPresenceRequest,
			success: GcpInfraPresenceResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("gcpInfraMetrics", "/gcp-infra-metrics", {
			payload: GcpInfraMetricsRequest,
			success: GcpInfraMetricsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("gcpInfraTimeseries", "/gcp-infra-timeseries", {
			payload: GcpInfraTimeseriesRequest,
			success: GcpInfraTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("gcpInfraSparklines", "/gcp-infra-sparklines", {
			payload: GcpInfraSparklinesRequest,
			success: GcpInfraSparklinesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("gcpCloudSqlTopQueries", "/gcp-cloudsql-top-queries", {
			payload: GcpCloudSqlInstanceRequest,
			success: GcpCloudSqlTopQueriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("gcpCloudSqlDatabases", "/gcp-cloudsql-databases", {
			payload: GcpCloudSqlInstanceRequest,
			success: GcpCloudSqlDatabasesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("gcpCloudSqlStatementSpans", "/gcp-cloudsql-statement-spans", {
			payload: GcpCloudSqlStatementSpansRequest,
			success: GcpCloudSqlStatementSpansResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("cloudflareInfraZones", "/cloudflare-infra-zones", {
			payload: CloudflareInfraZonesRequest,
			success: CloudflareInfraZonesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("cloudflareInfraZoneTimeseries", "/cloudflare-infra-zone-timeseries", {
			payload: CloudflareInfraZoneTimeseriesRequest,
			success: CloudflareInfraZoneTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("cloudflareInfraZoneDetail", "/cloudflare-infra-zone-detail", {
			payload: CloudflareInfraZoneDetailRequest,
			success: CloudflareInfraZoneDetailResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("cloudflareInfraWorkerDetail", "/cloudflare-infra-worker-detail", {
			payload: CloudflareInfraWorkerDetailRequest,
			success: CloudflareInfraWorkerDetailResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("cloudflareInfraZoneSecurity", "/cloudflare-infra-zone-security", {
			payload: CloudflareInfraZoneSecurityRequest,
			success: CloudflareInfraZoneSecurityResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("cloudflareInfraZoneDns", "/cloudflare-infra-zone-dns", {
			payload: CloudflareInfraZoneDnsRequest,
			success: CloudflareInfraZoneDnsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("cloudflareInfraZoneBreakdown", "/cloudflare-infra-zone-breakdown", {
			payload: CloudflareInfraZoneBreakdownRequest,
			success: CloudflareInfraZoneBreakdownResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("cloudflareInfraZoneFacets", "/cloudflare-infra-zone-facets", {
			payload: CloudflareInfraZoneFacetsRequest,
			success: CloudflareInfraZoneFacetsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("cloudflareInfraPlatformResources", "/cloudflare-infra-platform-resources", {
			payload: CloudflareInfraPlatformResourcesRequest,
			success: CloudflareInfraPlatformResourcesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("cloudflareInfraWorkers", "/cloudflare-infra-workers", {
			payload: CloudflareInfraWorkersRequest,
			success: CloudflareInfraWorkersResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("serviceDetailOverview", "/service-detail-overview", {
			payload: ServiceDetailOverviewRequest,
			success: ServiceDetailOverviewResponse,
			// Embeds an `execute` sub-query, so it can also surface QueryEngineValidationError.
			error: validatedQueryEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("deploymentTraffic", "/deployment-traffic", {
			payload: DeploymentTrafficRequest,
			success: DeploymentTrafficResponse,
			error: validatedQueryEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("serviceDeploys", "/service-deploys", {
			payload: ServiceDeploysRequest,
			success: ServiceDeploysResponse,
			error: queryEngineEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("releasesList", "/releases", {
			payload: ReleasesListRequest,
			success: ReleasesListResponse,
			error: queryEngineEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("uptimePhaseTimings", "/uptime-phase-timings", {
			payload: UptimePhaseTimingsRequest,
			success: UptimePhaseTimingsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("uptimeChecks", "/uptime-checks", {
			payload: UptimeChecksRequest,
			success: UptimeChecksResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("serviceDependenciesBundle", "/service-dependencies-bundle", {
			payload: ServiceDependenciesBundleRequest,
			success: ServiceDependenciesBundleResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("serviceMapBundle", "/service-map-bundle", {
			payload: ServiceMapBundleRequest,
			success: ServiceMapBundleResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("serviceDbQuerySummary", "/service-db-query-summary", {
			payload: ServiceDbQuerySummaryRequest,
			success: ServiceDbQuerySummaryResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("serviceWorkloads", "/service-workloads", {
			payload: ServiceWorkloadsRequest,
			success: ServiceWorkloadsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("serviceRuntimes", "/service-runtimes", {
			payload: ServiceRuntimesRequest,
			success: ServiceRuntimesResponse,
			error: queryEngineEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	// Not scoped telemetry: `service_runtimes_hourly` carries no namespace to keep a limited role to.
	.add(
		HttpApiEndpoint.post("serviceProcessRuntimes", "/service-process-runtimes", {
			payload: ServiceProcessRuntimesRequest,
			success: ServiceProcessRuntimesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("profileSampleTypes", "/profile-sample-types", {
			payload: ProfileSampleTypesRequest,
			success: ProfileSampleTypesResponse,
			error: validatedQueryEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("profileDimensions", "/profile-dimensions", {
			payload: ProfileSampleTypesRequest,
			success: ProfileDimensionsResponse,
			error: validatedQueryEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("profileStacks", "/profile-stacks", {
			payload: ProfileStacksRequest,
			success: ProfileStacksResponse,
			error: validatedQueryEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("serviceUsage", "/service-usage", {
			payload: ServiceUsageRequest,
			success: ServiceUsageResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("serviceOperations", "/service-operations", {
			payload: ServiceOperationsRequest,
			success: ServiceOperationsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("serviceEndpoints", "/service-endpoints", {
			payload: ServiceEndpointsRequest,
			success: ServiceEndpointsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("serviceApiOverview", "/service-api-overview", {
			payload: ServiceApiOverviewRequest,
			success: ServiceApiOverviewResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("serviceEndpointsTimeseries", "/service-endpoints-timeseries", {
			payload: ServiceEndpointsTimeseriesRequest,
			success: ServiceEndpointsTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("serviceEndpointStatusBreakdown", "/service-endpoint-status-breakdown", {
			payload: ServiceEndpointStatusBreakdownRequest,
			success: ServiceEndpointStatusBreakdownResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("serviceEndpointDetail", "/service-endpoint-detail", {
			payload: ServiceEndpointDetailRequest,
			success: ServiceEndpointDetailResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("listLogs", "/list-logs", {
			payload: ListLogsRequest,
			success: ListLogsResponse,
			error: queryEngineEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("getLog", "/get-log", {
			payload: GetLogRequest,
			success: GetLogResponse,
			error: queryEngineEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("listMetrics", "/list-metrics", {
			payload: ListMetricsRequest,
			success: ListMetricsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("metricsSummary", "/metrics-summary", {
			payload: MetricsSummaryRequest,
			success: MetricsSummaryResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("metricDistribution", "/metric-distribution", {
			payload: MetricDistributionRequest,
			success: MetricDistributionResponse,
			error: queryEngineEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("metricExemplars", "/metric-exemplars", {
			payload: MetricExemplarsRequest,
			success: MetricExemplarsResponse,
			error: queryEngineEndpointErrors,
		}).annotate(ScopedTelemetry, true),
	)
	.add(
		HttpApiEndpoint.post("infraPresence", "/infra-presence", {
			payload: InfraPresenceRequest,
			success: InfraPresenceResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("listHosts", "/list-hosts", {
			payload: ListHostsRequest,
			success: ListHostsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("hostDetailSummary", "/host-detail-summary", {
			payload: HostDetailSummaryRequest,
			success: HostDetailSummaryResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("hostInfraTimeseries", "/host-infra-timeseries", {
			payload: HostInfraTimeseriesRequest,
			success: HostInfraTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("listPods", "/list-pods", {
			payload: ListPodsRequest,
			success: ListPodsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("podsSummary", "/pods-summary", {
			payload: PodsSummaryRequest,
			success: PodsSummaryResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("podDetailSummary", "/pod-detail-summary", {
			payload: PodDetailSummaryRequest,
			success: PodDetailSummaryResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("podRestarts", "/pod-restarts", {
			payload: PodRestartsRequest,
			success: PodRestartsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("podInfraTimeseries", "/pod-infra-timeseries", {
			payload: PodInfraTimeseriesRequest,
			success: PodInfraTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("listNodes", "/list-nodes", {
			payload: ListNodesRequest,
			success: ListNodesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("nodeDetailSummary", "/node-detail-summary", {
			payload: NodeDetailSummaryRequest,
			success: NodeDetailSummaryResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("nodeInfraTimeseries", "/node-infra-timeseries", {
			payload: NodeInfraTimeseriesRequest,
			success: NodeInfraTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("listWorkloads", "/list-workloads", {
			payload: ListWorkloadsRequest,
			success: ListWorkloadsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("workloadDetailSummary", "/workload-detail-summary", {
			payload: WorkloadDetailSummaryRequest,
			success: WorkloadDetailSummaryResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("workloadInfraTimeseries", "/workload-infra-timeseries", {
			payload: WorkloadInfraTimeseriesRequest,
			success: WorkloadInfraTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("listContainers", "/list-containers", {
			payload: ListContainersRequest,
			success: ListContainersResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("containersSummary", "/containers-summary", {
			payload: ContainersSummaryRequest,
			success: ContainersSummaryResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("containerDetailSummary", "/container-detail-summary", {
			payload: ContainerDetailSummaryRequest,
			success: ContainerDetailSummaryResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("containerInfraTimeseries", "/container-infra-timeseries", {
			payload: ContainerInfraTimeseriesRequest,
			success: ContainerInfraTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("containerFacets", "/container-facets", {
			payload: ContainerFacetsRequest,
			success: ContainerFacetsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("podFacets", "/pod-facets", {
			payload: PodFacetsRequest,
			success: PodFacetsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("nodeFacets", "/node-facets", {
			payload: NodeFacetsRequest,
			success: NodeFacetsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("workloadFacets", "/workload-facets", {
			payload: WorkloadFacetsRequest,
			success: WorkloadFacetsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("webAnalyticsSummary", "/web-analytics-summary", {
			payload: WebAnalyticsSummaryRequest,
			success: WebAnalyticsSummaryResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("webAnalyticsLive", "/web-analytics-live", {
			payload: WebAnalyticsLiveRequest,
			success: WebAnalyticsLiveResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("webAnalyticsTimeseries", "/web-analytics-timeseries", {
			payload: WebAnalyticsTimeseriesRequest,
			success: WebAnalyticsTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("webAnalyticsPageviews", "/web-analytics-pageviews", {
			payload: WebAnalyticsPageviewsRequest,
			success: WebAnalyticsPageviewsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("webAnalyticsPages", "/web-analytics-pages", {
			payload: WebAnalyticsPagesRequest,
			success: WebAnalyticsPagesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("webAnalyticsEvents", "/web-analytics-events", {
			payload: WebAnalyticsEventsRequest,
			success: WebAnalyticsEventsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("webAnalyticsBreakdowns", "/web-analytics-breakdowns", {
			payload: WebAnalyticsBreakdownsRequest,
			success: WebAnalyticsBreakdownsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("webAnalyticsAiReferrals", "/web-analytics-ai-referrals", {
			payload: WebAnalyticsAiReferralsRequest,
			success: WebAnalyticsAiReferralsResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("webAnalyticsAiCrawlers", "/web-analytics-ai-crawlers", {
			payload: WebAnalyticsAiCrawlersRequest,
			success: WebAnalyticsAiCrawlersResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("searchConsoleOverview", "/search-console-overview", {
			payload: SearchConsoleOverviewRequest,
			success: SearchConsoleOverviewResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("searchConsoleTimeseries", "/search-console-timeseries", {
			payload: SearchConsoleTimeseriesRequest,
			success: SearchConsoleTimeseriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("searchConsoleTopQueries", "/search-console-top-queries", {
			payload: SearchConsoleTopQueriesRequest,
			success: SearchConsoleTopQueriesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("searchConsoleTopPages", "/search-console-top-pages", {
			payload: SearchConsoleTopPagesRequest,
			success: SearchConsoleTopPagesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("searchConsoleLandingPages", "/search-console-landing-pages", {
			payload: SearchConsoleLandingPagesRequest,
			success: SearchConsoleLandingPagesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("costTotals", "/cost-totals", {
			payload: CostTotalsRequest,
			success: CostTotalsResponse,
			error: costEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("costTimeseries", "/cost-timeseries", {
			payload: CostTimeseriesRequest,
			success: CostTimeseriesResponse,
			error: costEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("costBreakdown", "/cost-breakdown", {
			payload: CostBreakdownRequest,
			success: CostBreakdownResponse,
			error: costEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.get("costSources", "/cost-sources", {
			success: CostSourcesResponse,
			error: [CloudCostPersistenceError] as const,
		}),
	)
	.add(
		HttpApiEndpoint.post("securityExposure", "/security-exposure", {
			payload: SecurityExposureRequest,
			success: SecurityExposureResponse,
			error: securityEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("securityRuntimes", "/security-runtimes", {
			payload: SecurityRuntimesRequest,
			success: SecurityRuntimesResponse,
			error: securityEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("productEventsFunnel", "/product-events-funnel", {
			payload: ProductEventsFunnelRequest,
			success: ProductEventsFunnelResponse,
			// A funnel the builder rejects (no steps, >10, session step past step 1,
			// non-positive window) is a 400, not a warehouse failure.
			error: validatedQueryEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("productEventsFunnelBreakdown", "/product-events-funnel-breakdown", {
			payload: ProductEventsFunnelBreakdownRequest,
			success: ProductEventsFunnelBreakdownResponse,
			error: validatedQueryEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("productEventsFunnelTiming", "/product-events-funnel-timing", {
			payload: ProductEventsFunnelTimingRequest,
			success: ProductEventsFunnelTimingResponse,
			error: validatedQueryEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("productEventsFunnelLeavers", "/product-events-funnel-leavers", {
			payload: ProductEventsFunnelLeaversRequest,
			success: ProductEventsFunnelLeaversResponse,
			error: validatedQueryEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("productEventsPaths", "/product-events-paths", {
			payload: ProductEventsPathsRequest,
			success: ProductEventsPathsResponse,
			error: validatedQueryEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("productEventNames", "/product-event-names", {
			payload: ProductEventNamesRequest,
			success: ProductEventNamesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("productEventsForTrace", "/product-events-for-trace", {
			payload: ProductEventsForTraceRequest,
			success: ProductEventsForTraceResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("productEventTraceSamples", "/product-event-trace-samples", {
			payload: ProductEventTraceSamplesRequest,
			success: ProductEventTraceSamplesResponse,
			error: queryEngineEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("executePromql", "/execute-promql", {
			payload: PromqlExecuteRequest,
			success: PromqlExecuteResponse,
			error: validatedQueryEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("discoverPromql", "/discover-promql", {
			payload: PromqlDiscoverRequest,
			success: PromqlDiscoverResponse,
			error: validatedQueryEndpointErrors,
		}),
	)
	.add(
		HttpApiEndpoint.post("executeRawSql", "/execute-raw-sql", {
			payload: RawSqlExecuteRequest,
			success: RawSqlExecuteResponse,
			error: [
				RawSqlValidationError,
				QueryEngineExecutionError,
				QueryEngineTimeoutError,
				...warehouseHttpErrors,
			] as const,
		}).annotate(EndpointAccess, requires("query:sql")),
	)
	.prefix("/internal/query-engine")
	.middleware(SessionAuthorization)
	// Every endpoint here only reads, so an analyst may call it. The ones marked `ScopedTelemetry`
	// answer only from datasources that carry a namespace, so a role limited to namespaces may too.
	.annotate(EndpointAccess, requires("telemetry:read"))
	// Every endpoint here reads telemetry for the dashboard.
	.annotate(AuditedRead, "telemetry.read") {}
