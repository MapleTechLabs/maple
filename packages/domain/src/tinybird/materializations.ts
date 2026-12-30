import { defineMaterializedView, node } from "@maple-dev/effect-orm/tinybird"
import { AWS_METRIC_PREFIX } from "../aws-infra"
import {
	GCP_DATABASE_ATTRIBUTE,
	GCP_METRIC_PREFIX,
	GCP_ROLLUP_RESOURCE_KEYS,
	GCP_STATEMENT_METRIC_PREFIX,
} from "../gcp-infra"
import {
	INFRA_ROLLUP_METRICS_SQL,
	INFRA_ROLLUP_POINT_KEYS_SQL,
	INFRA_ROLLUP_RESOURCE_KEYS_SQL,
} from "../infra-rollup"
import { ALTER_AFTER_RETENTION_ROLLOUT } from "./retention-rollout"
import { steppedSelectSql, type SqlStep } from "./stepped-select"
import {
	chPattern,
	chRedactChain,
	CUSTOM_FINGERPRINT_ATTRIBUTE,
	CUSTOM_FINGERPRINT_DEFAULT_PATTERN,
	CUSTOM_FINGERPRINT_EXTENSION_REDACTIONS,
	CUSTOM_FINGERPRINT_MAX_CHARS,
	CUSTOM_FINGERPRINT_REDACTIONS,
	EFFECT_SPAN_FRAME_MARKER,
	ERROR_MSG_REDACTIONS,
	FINGERPRINT_HASH_SALT,
	LIBRARY_FRAME_PATTERN,
	PREVIOUS_ERROR_MSG_REDACTIONS,
	PREVIOUS_FINGERPRINT_HASH_SALT,
	PREVIOUS_FRAME_LINE_PATTERN,
	PREVIOUS_FRAME_REDACTIONS,
	FRAME_LINE_PATTERN,
	FRAME_REDACTIONS,
	JSON_LABEL_KEYS,
	JSON_TYPE_KEY,
	JSON_TYPE_VALUE_REDACTIONS,
	JSON_VALUE_REDACTIONS,
	INTERNAL_FRAME_PATTERN,
	MAX_FINGERPRINT_FRAMES,
	MAX_NORMALIZED_FRAMES,
	MSG_SCAN_CHARS,
	MSG_SIGNATURE_CHARS,
	NAMESPACED_TYPE_MAX_FRAMES,
	PYTHON_FRAME_PATTERN,
	SCHEMA_PATH_LINE_PATTERN,
	SPAN_LABEL_CHARS,
	SPAN_LABEL_NO_TYPE,
	SPAN_NAME_FRAME_PATTERN,
	SPAN_SIGNATURE_PREFIX,
	STATUS_ONLY_TYPE_PATTERN,
	type Redactions,
} from "./fingerprint"
import {
	serviceUsage,
	sourceUsageHourly,
	serviceMapEdgesHourly,
	serviceMapSpans,
	serviceMapChildren,
	serviceMapDbEdgesHourly,
	serviceMapDbEdgesMinutely,
	serviceMapDbQuerySignaturesHourly,
	serviceExternalEdgesHourly,
	servicePlatformsHourly,
	serviceOverviewSpans,
	SLO_LATENCY_COVERAGE_COLUMN,
	sloLatencyColumnName,
	serviceOverviewHourly,
	serviceOverviewMinutely,
	errorEvents,
	errorEventsByTime,
	errorFingerprintsMinutely,
	errorFingerprintLineage,
	aiEvaluations,
	aiTraceIndex,
	aiCrawlerRequests,
	scannerRequests,
	serviceRuntimesHourly,
	userActivityHourly,
	userActivityDaily,
	userActiveDays,
	USER_ACTIVE_DAYS_BUCKETS,
	USER_ACTIVE_DAYS_ORIGINS,
	CI_SERVICE_NAME,
	ciJobs,
	ciRuns,
	SPAN_LINKS_MAX_PER_SPAN,
	spanLinks,
	TRACE_BUCKET_EXPR,
	traceIndex,
	traceListMv,
	traceFacetsHourly,
	attributeKeysHourly,
	attributeValuesHourly,
	tracesAggregatesHourly,
	logsAggregatesHourly,
	metricCatalog,
	metricResources,
	awsMetricsHourly,
	gcpMetricsHourly,
	infraMetricsHourly,
	spanMetricsCallsHourly,
	spanCallsHourly,
	serviceOperationsMinutely,
	serviceOperationsHourly,
	serviceEndpointDetailsHourly,
	productEvents,
	identityLinks,
	personProperties,
} from "./datasources"
import {
	DB_NAMESPACE_ATTR_SQL,
	DB_QUERY_KEY_SQL,
	DB_QUERY_LABEL_SQL,
	DB_STATEMENT_SQL,
	DB_SYSTEM_ATTR_SQL,
	DB_SYSTEM_RAW_ATTR_SQL,
} from "./db-query-shape-sql"
import {
	EXTERNAL_TARGET_NAME_SQL,
	EXTERNAL_TARGET_PRESENT_SQL,
	EXTERNAL_TARGET_SYSTEM_SQL,
	EXTERNAL_TARGET_TYPE_SQL,
} from "./external-edge-sql"
import { MAPLE_AI_SESSION_ID_ATTR, MAPLE_AI_VENDOR_ID_ATTR, MAPLE_AI_VENDOR_VERSION_ATTR } from "../gen-ai"
import {
	PERSON_PROPERTY_NEVER_SQL,
	personPropertyAttributeKeySql,
	personPropertySpanKeySql,
	PRODUCT_EVENT_ATTRIBUTE_NAMESPACE,
	PRODUCT_EVENT_GROUP_ID_KEY,
	PRODUCT_EVENT_USER_ID_KEY,
	PRODUCT_EVENTS_TRACE_FILTER,
	PRODUCT_EVENTS_TRACE_PROJECTION_SQL,
} from "./product-event-attributes"
import { DEPLOYMENT_ENV_SQL } from "./semconv-renames"
import { ATTRIBUTE_SCOPES, PER_INSTANCE_RESOURCE_KEYS } from "./attribute-scopes"
import { METRIC_TEMPORALITIES_SQL } from "./metric-temporality"
import { SPAN_CALLS_KEY_SQL, SPAN_CALLS_METRICS_SQL } from "../span-calls"
import { evaluationColumnsSql } from "./gen-ai-evaluation-sql"
import { GEN_AI_EVALUATION_EVENT } from "../gen-ai-evaluation"
import {
	HTTP_SERVER_SPAN_SQL,
	HTTP_STATUS_CODE_SQL,
	REQUEST_BODY_SIZE_SQL,
	SERVICE_OPERATIONS_HTTP_MEASURES as HTTP,
	USER_AGENT_SQL,
} from "./http-endpoint-sql"
import {
	AI_CRAWLER_INDEX_SQL,
	AI_CRAWLER_NAME_SQL,
	REQUEST_HOST_SQL,
	REQUEST_PATH_SQL,
	RESPONSE_STATUS_SQL,
} from "./ai-crawler-columns"
import {
	CLIENT_ADDRESS_SQL,
	CRITICAL_PROBE_INDEX_SQL,
	EXECUTABLE_NAME_SQL,
	OTHER_PROBE_INDEX_SQL,
	PROBE_SIGNATURE_SQL,
	RUNTIME_NAME_SQL,
	RUNTIME_VERSION_SQL,
	SCANNER_HOST_SQL,
	SCANNER_INDEX_SQL,
	SCANNER_NAME_SQL,
	SCANNER_USER_AGENT_SQL,
	SDK_LANGUAGE_SQL,
	SDK_NAME_SQL,
	SDK_VERSION_SQL,
} from "./security-telemetry-columns"
import {
	GENAI_AGENT_NAME_SQL,
	GENAI_CACHE_READ_TOKENS_SQL,
	GENAI_CACHE_WRITE_TOKENS_SQL,
	GENAI_COST_SQL,
	GENAI_ERROR_FINGERPRINT_SQL,
	GENAI_ERROR_TYPE_SQL,
	GENAI_FAILED_TOOL_CALL_RESULT_SQL,
	GENAI_INPUT_TOKENS_SQL,
	GENAI_IS_ERROR_SQL,
	GENAI_IS_LLM_CALL_SQL,
	GENAI_IS_TOOL_CALL_SQL,
	GENAI_OPERATION_SQL,
	GENAI_PROVIDER_SQL,
	GENAI_MODEL_SQL,
	GENAI_OUTPUT_TOKENS_SQL,
	GENAI_REASONING_TOKENS_SQL,
	GENAI_RESPONSE_ID_SQL,
	GENAI_STATUS_MESSAGE_SQL,
	GENAI_TOKENS_SQL,
	GENAI_TOOL_DESCRIPTION_SQL,
	GENAI_TOOL_NAME_SQL,
} from "./gen-ai-columns"
import { NORMALIZED_SPAN_NAME_SQL } from "./span-display-name"
import {
	LOG_USER_EMAIL_AT_SQL,
	LOG_USER_EMAIL_STATE_SQL,
	LOG_USER_NAME_AT_SQL,
	LOG_USER_ID_SQL,
	LOG_USER_NAME_STATE_SQL,
	MOBILE_REQUEST_SQL,
	SERVICE_NAMESPACE_SQL,
	SPAN_USER_EMAIL_AT_SQL,
	SPAN_USER_EMAIL_STATE_SQL,
	SPAN_USER_NAME_AT_SQL,
	SPAN_USER_ID_SQL,
	SPAN_USER_NAME_STATE_SQL,
	WEB_REQUEST_SQL,
} from "./user-activity-sql"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { SLO_LATENCY_THRESHOLDS_MS } from "@maple/primitives"

export const serviceUsageLogsMv = defineMaterializedView("service_usage_logs_mv", {
	description: "Materialized view to aggregate log usage statistics per service per hour",
	datasource: serviceUsage,
	nodes: [
		node({
			name: "service_usage_logs_mv_node",
			sql: `
        SELECT
          OrgId,
          ServiceName,
          toStartOfHour(TimestampTime) AS Hour,
          count() AS LogCount,
          sum(length(Body) + 200) AS LogSizeBytes,
          0 AS TraceCount,
          0 AS TraceSizeBytes,
          0 AS SumMetricCount,
          0 AS SumMetricSizeBytes,
          0 AS GaugeMetricCount,
          0 AS GaugeMetricSizeBytes,
          0 AS HistogramMetricCount,
          0 AS HistogramMetricSizeBytes,
          0 AS ExpHistogramMetricCount,
          0 AS ExpHistogramMetricSizeBytes,
          0 AS ProfileRowCount,
          0 AS ProfileSizeBytes
        FROM logs
        GROUP BY OrgId, ServiceName, Hour
      `,
		}),
	],
})

export const serviceUsageTracesMv = defineMaterializedView("service_usage_traces_mv", {
	description: "Materialized view to aggregate trace/span usage statistics per service per hour",
	datasource: serviceUsage,
	nodes: [
		node({
			name: "service_usage_traces_mv_node",
			sql: `
        SELECT
          OrgId,
          ServiceName,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          0 AS LogCount,
          0 AS LogSizeBytes,
          count() AS TraceCount,
          sum(length(SpanName) + 300) AS TraceSizeBytes,
          0 AS SumMetricCount,
          0 AS SumMetricSizeBytes,
          0 AS GaugeMetricCount,
          0 AS GaugeMetricSizeBytes,
          0 AS HistogramMetricCount,
          0 AS HistogramMetricSizeBytes,
          0 AS ExpHistogramMetricCount,
          0 AS ExpHistogramMetricSizeBytes,
          0 AS ProfileRowCount,
          0 AS ProfileSizeBytes
        FROM traces
        GROUP BY OrgId, ServiceName, Hour
      `,
		}),
	],
})

export const serviceUsageMetricsSumMv = defineMaterializedView("service_usage_metrics_sum_mv", {
	description: "Materialized view to aggregate sum metric usage statistics per service per hour",
	datasource: serviceUsage,
	nodes: [
		node({
			name: "service_usage_metrics_sum_mv_node",
			sql: `
        SELECT
          OrgId,
          ServiceName,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          0 AS LogCount,
          0 AS LogSizeBytes,
          0 AS TraceCount,
          0 AS TraceSizeBytes,
          count() AS SumMetricCount,
          count() * 150 AS SumMetricSizeBytes,
          0 AS GaugeMetricCount,
          0 AS GaugeMetricSizeBytes,
          0 AS HistogramMetricCount,
          0 AS HistogramMetricSizeBytes,
          0 AS ExpHistogramMetricCount,
          0 AS ExpHistogramMetricSizeBytes,
          0 AS ProfileRowCount,
          0 AS ProfileSizeBytes
        FROM metrics_sum
        GROUP BY OrgId, ServiceName, Hour
      `,
		}),
	],
})

export const serviceUsageMetricsGaugeMv = defineMaterializedView("service_usage_metrics_gauge_mv", {
	description: "Materialized view to aggregate gauge metric usage statistics per service per hour",
	datasource: serviceUsage,
	nodes: [
		node({
			name: "service_usage_metrics_gauge_mv_node",
			sql: `
        SELECT
          OrgId,
          ServiceName,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          0 AS LogCount,
          0 AS LogSizeBytes,
          0 AS TraceCount,
          0 AS TraceSizeBytes,
          0 AS SumMetricCount,
          0 AS SumMetricSizeBytes,
          count() AS GaugeMetricCount,
          count() * 150 AS GaugeMetricSizeBytes,
          0 AS HistogramMetricCount,
          0 AS HistogramMetricSizeBytes,
          0 AS ExpHistogramMetricCount,
          0 AS ExpHistogramMetricSizeBytes,
          0 AS ProfileRowCount,
          0 AS ProfileSizeBytes
        FROM metrics_gauge
        GROUP BY OrgId, ServiceName, Hour
      `,
		}),
	],
})

export const serviceUsageMetricsHistogramMv = defineMaterializedView("service_usage_metrics_histogram_mv", {
	description: "Materialized view to aggregate histogram metric usage statistics per service per hour",
	datasource: serviceUsage,
	nodes: [
		node({
			name: "service_usage_metrics_histogram_mv_node",
			sql: `
        SELECT
          OrgId,
          ServiceName,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          0 AS LogCount,
          0 AS LogSizeBytes,
          0 AS TraceCount,
          0 AS TraceSizeBytes,
          0 AS SumMetricCount,
          0 AS SumMetricSizeBytes,
          0 AS GaugeMetricCount,
          0 AS GaugeMetricSizeBytes,
          count() AS HistogramMetricCount,
          count() * 250 AS HistogramMetricSizeBytes,
          0 AS ExpHistogramMetricCount,
          0 AS ExpHistogramMetricSizeBytes,
          0 AS ProfileRowCount,
          0 AS ProfileSizeBytes
        FROM metrics_histogram
        GROUP BY OrgId, ServiceName, Hour
      `,
		}),
	],
})

export const serviceUsageMetricsExpHistogramMv = defineMaterializedView(
	"service_usage_metrics_exp_histogram_mv",
	{
		description:
			"Materialized view to aggregate exponential histogram metric usage statistics per service per hour",
		datasource: serviceUsage,
		nodes: [
			node({
				name: "service_usage_metrics_exp_histogram_mv_node",
				sql: `
        SELECT
          OrgId,
          ServiceName,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          0 AS LogCount,
          0 AS LogSizeBytes,
          0 AS TraceCount,
          0 AS TraceSizeBytes,
          0 AS SumMetricCount,
          0 AS SumMetricSizeBytes,
          0 AS GaugeMetricCount,
          0 AS GaugeMetricSizeBytes,
          0 AS HistogramMetricCount,
          0 AS HistogramMetricSizeBytes,
          count() AS ExpHistogramMetricCount,
          count() * 300 AS ExpHistogramMetricSizeBytes,
          0 AS ProfileRowCount,
          0 AS ProfileSizeBytes
        FROM metrics_exponential_histogram
        GROUP BY OrgId, ServiceName, Hour
      `,
			}),
		],
	},
)

// One profiles row is one call stack. Like logs (body + 200), the estimate is the variable part,
// 16 bytes per frame reference, plus 200 for the value, attributes and links. The billing chart
// rescales it to the metered total, so only the daily shape matters.
export const serviceUsageProfilesMv = defineMaterializedView("service_usage_profiles_mv", {
	description: "Materialized view to aggregate continuous profiling usage statistics per service per hour",
	datasource: serviceUsage,
	nodes: [
		node({
			name: "service_usage_profiles_mv_node",
			sql: `
        SELECT
          OrgId,
          ServiceName,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          0 AS LogCount,
          0 AS LogSizeBytes,
          0 AS TraceCount,
          0 AS TraceSizeBytes,
          0 AS SumMetricCount,
          0 AS SumMetricSizeBytes,
          0 AS GaugeMetricCount,
          0 AS GaugeMetricSizeBytes,
          0 AS HistogramMetricCount,
          0 AS HistogramMetricSizeBytes,
          0 AS ExpHistogramMetricCount,
          0 AS ExpHistogramMetricSizeBytes,
          count() AS ProfileRowCount,
          sum(length(Frames) * 16 + 200) AS ProfileSizeBytes
        FROM profiles
        GROUP BY OrgId, ServiceName, Hour
      `,
		}),
	],
})

/**
 * One `source_usage_hourly` row per (org, source, hour) from a signal table.
 * Consumed by `sourceUsageHourlyQuery` and `sourceUsageTotalsQuery`; byte
 * estimates match the `service_usage_*_mv` views.
 */
const sourceUsageSql = (opts: {
	readonly table: string
	readonly hour: string
	readonly spans?: readonly [string, string]
	readonly logs?: readonly [string, string]
	readonly metrics?: readonly [string, string]
}) => `
        SELECT
          OrgId,
          ResourceAttributes['maple_source_id'] AS SourceId,
          toStartOfHour(${opts.hour}) AS Hour,
          ${opts.spans?.[0] ?? "0"} AS SpanCount,
          ${opts.spans?.[1] ?? "0"} AS SpanSizeBytes,
          ${opts.logs?.[0] ?? "0"} AS LogCount,
          ${opts.logs?.[1] ?? "0"} AS LogSizeBytes,
          ${opts.metrics?.[0] ?? "0"} AS MetricCount,
          ${opts.metrics?.[1] ?? "0"} AS MetricSizeBytes
        FROM ${opts.table}
        WHERE ResourceAttributes['maple_source_id'] != ''
        GROUP BY OrgId, SourceId, Hour
      `

const sourceUsageMv = (name: string, signal: string, sql: string) =>
	defineMaterializedView(name, {
		description: `Materialized view to aggregate ${signal} usage per source per hour`,
		datasource: sourceUsageHourly,
		nodes: [node({ name: `${name}_node`, sql })],
	})

export const sourceUsageLogsMv = sourceUsageMv(
	"source_usage_logs_mv",
	"log",
	sourceUsageSql({ table: "logs", hour: "TimestampTime", logs: ["count()", "sum(length(Body) + 200)"] }),
)

export const sourceUsageTracesMv = sourceUsageMv(
	"source_usage_traces_mv",
	"span",
	sourceUsageSql({
		table: "traces",
		hour: "toDateTime(Timestamp)",
		spans: ["count()", "sum(length(SpanName) + 300)"],
	}),
)

export const sourceUsageMetricsSumMv = sourceUsageMv(
	"source_usage_metrics_sum_mv",
	"sum metric",
	sourceUsageSql({
		table: "metrics_sum",
		hour: "toDateTime(TimeUnix)",
		metrics: ["count()", "count() * 150"],
	}),
)

export const sourceUsageMetricsGaugeMv = sourceUsageMv(
	"source_usage_metrics_gauge_mv",
	"gauge metric",
	sourceUsageSql({
		table: "metrics_gauge",
		hour: "toDateTime(TimeUnix)",
		metrics: ["count()", "count() * 150"],
	}),
)

export const sourceUsageMetricsHistogramMv = sourceUsageMv(
	"source_usage_metrics_histogram_mv",
	"histogram metric",
	sourceUsageSql({
		table: "metrics_histogram",
		hour: "toDateTime(TimeUnix)",
		metrics: ["count()", "count() * 250"],
	}),
)

export const sourceUsageMetricsExpHistogramMv = sourceUsageMv(
	"source_usage_metrics_exp_histogram_mv",
	"exponential histogram metric",
	sourceUsageSql({
		table: "metrics_exponential_histogram",
		hour: "toDateTime(TimeUnix)",
		metrics: ["count()", "count() * 300"],
	}),
)

export const serviceMapSpansMv = defineMaterializedView("service_map_spans_mv", {
	description:
		"Materialized view projecting trace spans needed for service dependency map. Extracts deployment.environment from Map columns at write time.",
	datasource: serviceMapSpans,
	nodes: [
		node({
			name: "service_map_spans_mv_node",
			sql: `
        SELECT
          OrgId,
          toDateTime(Timestamp) AS Timestamp,
          TraceId,
          SpanId,
          ParentSpanId,
          ServiceName,
          SpanKind,
          Duration,
          StatusCode,
          TraceState,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          RetentionDays
        FROM traces
        WHERE SpanKind IN ('Client', 'Producer', 'Server', 'Consumer')
      `,
		}),
	],
})

/**
 * Materialized view projecting service entry point spans for service overview queries.
 * Includes Server/Consumer spans (service entry points per OTel semantics) plus root spans
 * as a fallback for services with Internal/unset SpanKind (cron jobs, workers).
 * Pre-extracts the deployment environment (either semconv spelling) and `vcs.ref.head.revision`
 * from ResourceAttributes so the service overview query avoids scanning heavy Map columns.
 */
export const serviceOverviewSpansMv = defineMaterializedView("service_overview_spans_mv", {
	description:
		"Materialized view projecting service entry point spans (Server/Consumer + root) for service overview queries. Pre-extracts deployment attributes from ResourceAttributes at write time.",
	datasource: serviceOverviewSpans,
	// Migration 0037's SpanKind/IsRoot are additive and older rows may read ''/0.
	// Without this, Tinybird rebuilds the target by replaying 30 days of `traces`.
	// Held off while the RetentionDays rollout copies `traces` (see retention-rollout.ts).
	...ALTER_AFTER_RETENTION_ROLLOUT,
	nodes: [
		node({
			name: "service_overview_spans_mv_node",
			sql: `
        SELECT
          OrgId,
          toDateTime(Timestamp) AS Timestamp,
          ServiceName,
          Duration,
          StatusCode,
          TraceState,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          ResourceAttributes['vcs.ref.head.revision'] AS CommitSha,
          SampleRate,
          ResourceAttributes['service.namespace'] AS ServiceNamespace,
          SpanKind,
          toUInt8(ParentSpanId = '') AS IsRoot,
          RetentionDays
        FROM traces
        WHERE SpanKind IN ('Server', 'Consumer') OR ParentSpanId = ''
      `,
		}),
	],
})

// The coverage total, then one sampling-weighted count per SLO latency rung; Duration is
// nanoseconds, status is ignored.
const SLO_LATENCY_LADDER_SQL = Arr.join(
	[
		`sum(SampleRate) AS ${SLO_LATENCY_COVERAGE_COLUMN}`,
		...Arr.map(
			SLO_LATENCY_THRESHOLDS_MS,
			(ms) =>
				`sumIf(SampleRate, Duration < ${Num.multiply(ms, 1_000_000)}) AS ${sloLatencyColumnName(ms)}`,
		),
	],
	",\n          ",
)

/**
 * Durable service-level rollup for one-year overview and catalog queries.
 * Entry-point semantics intentionally match service_overview_spans_mv.
 */
export const serviceOverviewHourlyMv = defineMaterializedView("service_overview_hourly_mv", {
	description:
		"Pre-aggregates service entry-point spans hourly by environment, namespace, and commit for one-year service history.",
	datasource: serviceOverviewHourly,
	// Migration 0059 adds the SLO latency ladder columns. A rebuild would replay `traces`
	// (30 days) into this longer-retained target and drop the rest; `alter` adds them in place.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "service_overview_hourly_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          ServiceName,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          ResourceAttributes['service.namespace'] AS ServiceNamespace,
          ResourceAttributes['vcs.ref.head.revision'] AS CommitSha,
          count() AS SpanCount,
          sum(SampleRate) AS EstimatedSpanCount,
          countIf(StatusCode = 'Error') AS ErrorCount,
          sumIf(SampleRate, StatusCode = 'Error') AS EstimatedErrorCount,
          sum(toFloat64(Duration)) AS DurationSum,
          quantilesTDigestState(0.5, 0.95, 0.99)(Duration) AS DurationQuantiles,
          min(toDateTime(Timestamp)) AS FirstSeen,
          countIf(StatusCode != 'Error' AND Duration < 500000000) AS ApdexSatisfiedCount,
          countIf(StatusCode != 'Error' AND Duration >= 500000000 AND Duration < 2000000000) AS ApdexToleratingCount,
          ${SLO_LATENCY_LADDER_SQL}
        FROM traces
        WHERE SpanKind IN ('Server', 'Consumer') OR ParentSpanId = ''
        GROUP BY OrgId, Hour, ServiceName, DeploymentEnv, ServiceNamespace, CommitSha
      `,
		}),
	],
})

/**
 * Minute-grain twin of `service_overview_hourly_mv`.
 *
 * Reads `traces` directly rather than cascading `service_overview_hourly_mv` off
 * this table (the shape `service_operations` uses). A cascade would make the
 * minutely backfill — an `INSERT INTO … SELECT`, which fires every MV attached to
 * its target — pour 30 days of duplicate rows into `service_overview_hourly`, the
 * one table that is retained for a year and cannot be rebuilt past its 30-day
 * source. There is no statement ordering that makes that safe, because
 * `service_overview_hourly` can never be truncated.
 *
 * Entry-point semantics intentionally match `service_overview_spans_mv` and
 * `service_overview_hourly_mv`.
 */
export const serviceOverviewMinutelyMv = defineMaterializedView("service_overview_minutely_mv", {
	description:
		"Pre-aggregates service entry-point spans minutely by environment, namespace, and commit, for windows whose bucket size is under an hour.",
	datasource: serviceOverviewMinutely,
	// Same as service_overview_hourly_mv: a rebuild would drop the history past `traces`' 30 days.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "service_overview_minutely_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfMinute(toDateTime(Timestamp)) AS Minute,
          ServiceName,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          ResourceAttributes['service.namespace'] AS ServiceNamespace,
          ResourceAttributes['vcs.ref.head.revision'] AS CommitSha,
          count() AS SpanCount,
          sum(SampleRate) AS EstimatedSpanCount,
          countIf(StatusCode = 'Error') AS ErrorCount,
          sumIf(SampleRate, StatusCode = 'Error') AS EstimatedErrorCount,
          sum(toFloat64(Duration)) AS DurationSum,
          quantilesTDigestState(0.5, 0.95, 0.99)(Duration) AS DurationQuantiles,
          min(toDateTime(Timestamp)) AS FirstSeen,
          countIf(StatusCode != 'Error' AND Duration < 500000000) AS ApdexSatisfiedCount,
          countIf(StatusCode != 'Error' AND Duration >= 500000000 AND Duration < 2000000000) AS ApdexToleratingCount,
          ${SLO_LATENCY_LADDER_SQL}
        FROM traces
        WHERE SpanKind IN ('Server', 'Consumer') OR ParentSpanId = ''
        GROUP BY OrgId, Minute, ServiceName, DeploymentEnv, ServiceNamespace, CommitSha
      `,
		}),
	],
})

/**
 * Materialized view populating service_map_children from Server/Consumer spans.
 * Pre-filters to only spans with a parent and extracts deployment.environment
 * so the service map JOIN query scans far fewer rows on the child side.
 */
export const serviceMapChildrenMv = defineMaterializedView("service_map_children_mv", {
	description:
		"Populates service_map_children with Server/Consumer spans that have a parent for efficient JOIN lookups.",
	datasource: serviceMapChildren,
	nodes: [
		node({
			name: "service_map_children_mv_node",
			sql: `
        SELECT
          OrgId,
          toDateTime(Timestamp) AS Timestamp,
          TraceId,
          ParentSpanId,
          ServiceName,
          SpanKind,
          Duration,
          StatusCode,
          TraceState,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          RetentionDays
        FROM traces
        WHERE SpanKind IN ('Server', 'Consumer')
          AND ParentSpanId != ''
      `,
		}),
	],
})

// The cross-span service-map JOIN remains in `ServiceMapRollupService`: an
// incremental MV cannot recover the downstream service name by joining a
// Client/Producer span to its child Server/Consumer span. The MV below does no
// aggregation or joining; it is only an ingestion bridge. Tinybird's Events
// API writes plain columns with JSONPaths into a Null-engine source, which
// immediately forwards them to the JSONPath-free aggregate target.
//
// Why not a *refreshable* MV (`REFRESH EVERY 1 HOUR`), which can run a join?
//  - This schema deploys to both Tinybird and ClickHouse; Tinybird has no
//    refreshable-MV equivalent, so the rollup (routed via WarehouseQueryService)
//    is the only mechanism that works for both backends.
//  - Refreshable MVs are still experimental on the deployed ClickHouse (24.8).
//  - The job adds bounded-lookback catch-up + skip-existing idempotency that a
//    `REFRESH ... APPEND` MV does not provide.

export const serviceMapEdgesHourlyIngestMv = defineMaterializedView("service_map_edges_hourly_ingest_mv", {
	description:
		"Forwards scheduled service-map rollup rows from the Events API-compatible Null source into the aggregate target.",
	datasource: serviceMapEdgesHourly,
	nodes: [
		node({
			name: "service_map_edges_hourly_ingest_mv_node",
			sql: `
        SELECT
          OrgId,
          Hour,
          SourceService,
          TargetService,
          DeploymentEnv,
          CallCount,
          ErrorCount,
          DurationSumMs,
          MaxDurationMs,
          SampledSpanCount,
          UnsampledSpanCount,
          SampleRateSum
        FROM service_map_edges_hourly_ingest
      `,
		}),
	],
})

/**
 * Materialized view pre-aggregating service-to-database edges per hour.
 * Aggregates Client/Producer spans with a database system set into hourly
 * buckets at write time so the database-node query reads pre-aggregated rows
 * instead of scanning raw span attributes.
 *
 * `DbSystem` uses the `db.system.name` → `db.system` coalesce (`DB_SYSTEM_ATTR_SQL`),
 * matching `service_map_db_query_shapes_hourly_mv`, so spans that emit only the
 * legacy `db.system` attribute are captured here too. The value is canonical: lowercased,
 * with an alias (`postgres`, `mssql`) mapped to its current name, so one database stays
 * one node while an SDK moves between spellings. `DbNamespace`
 * (`DB_NAMESPACE_ATTR_SQL`: `db.namespace` → `db.name` → `server.address` →
 * `net.peer.name`) splits distinct databases of the same system into distinct
 * service-map nodes; '' when the instrumentation identifies none.
 */
export const serviceMapDbEdgesHourlyMv = defineMaterializedView("service_map_db_edges_hourly_mv", {
	description:
		"Pre-aggregates Client/Producer spans with db.system.name into hourly service-to-database edge buckets for fast service map db-node queries.",
	datasource: serviceMapDbEdgesHourly,
	// The target keeps a year and `traces` 30 days: a rebuild would replay `traces` and drop the
	// rest. `alter` swaps the query in place; rows already stored keep the shape they were written in.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "service_map_db_edges_hourly_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          ServiceName,
          ${DB_SYSTEM_ATTR_SQL} AS DbSystem,
          ${DB_NAMESPACE_ATTR_SQL} AS DbNamespace,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          count() AS CallCount,
          countIf(StatusCode = 'Error') AS ErrorCount,
          sum(Duration / 1000000) AS DurationSumMs,
          max(Duration / 1000000) AS MaxDurationMs,
          countIf(TraceState LIKE '%th:%') AS SampledSpanCount,
          countIf(TraceState = '' OR TraceState NOT LIKE '%th:%') AS UnsampledSpanCount,
          sum(SampleRate) AS SampleRateSum,
          quantilesTDigestWeightedState(0.5, 0.95)(Duration, toUInt32(greatest(SampleRate, 1.0))) AS DurationQuantiles
        FROM traces
        WHERE SpanKind IN ('Client', 'Producer')
          AND ${DB_SYSTEM_RAW_ATTR_SQL} != ''
          AND ServiceName != ''
        GROUP BY OrgId, Hour, ServiceName, DbSystem, DbNamespace, DeploymentEnv
      `,
		}),
	],
})

/**
 * Minute twin of `service_map_db_edges_hourly_mv`, read by `serviceDbEdges` for
 * the partial hours at the ends of a window (see `serviceMapDbEdgesMinutely`).
 * Same filter, keys and derivation as the hourly view, so the two tiers merge; keep
 * them in step. It omits the hourly view's sampled/unsampled counts, which no read uses.
 */
export const serviceMapDbEdgesMinutelyMv = defineMaterializedView("service_map_db_edges_minutely_mv", {
	description:
		"Pre-aggregates Client/Producer spans with db.system.name into per-minute service-to-database edge buckets for the edges of a service map window.",
	datasource: serviceMapDbEdgesMinutely,
	// A rebuild would restamp `FirstInsertedAt` and replay 30 days of `traces`; `alter` swaps the query.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "service_map_db_edges_minutely_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfMinute(toDateTime(Timestamp)) AS Minute,
          ServiceName,
          ${DB_SYSTEM_ATTR_SQL} AS DbSystem,
          ${DB_NAMESPACE_ATTR_SQL} AS DbNamespace,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          count() AS CallCount,
          countIf(StatusCode = 'Error') AS ErrorCount,
          sum(Duration / 1000000) AS DurationSumMs,
          max(Duration / 1000000) AS MaxDurationMs,
          sum(SampleRate) AS SampleRateSum,
          quantilesTDigestWeightedState(0.5, 0.95)(Duration, toUInt32(greatest(SampleRate, 1.0))) AS DurationQuantiles,
          now() AS FirstInsertedAt
        FROM traces
        WHERE SpanKind IN ('Client', 'Producer')
          AND ${DB_SYSTEM_RAW_ATTR_SQL} != ''
          AND ServiceName != ''
        GROUP BY OrgId, Minute, ServiceName, DbSystem, DbNamespace, DeploymentEnv
      `,
		}),
	],
})

/**
 * Materialized view pre-aggregating database *query shapes* per hour for the
 * service map's database detail panel. For each Client/Producer DB span it
 * derives a normalized shape key + readable label (see `db-query-shape-sql.ts`,
 * shared byte-for-byte with the query-engine read path's raw-fallback branch)
 * and rolls up call/error/sample counts plus a sample-weighted t-digest of
 * duration.
 *
 * NOTE: `DbSystem` is the canonical `db.system.name` → `db.system` coalesce
 * (`DB_SYSTEM_ATTR_SQL`), the same as `service_map_db_edges_hourly_mv`.
 */
export const serviceMapDbQuerySignaturesHourlyMv = defineMaterializedView(
	"service_map_db_query_shapes_hourly_mv",
	{
		description:
			"Pre-aggregates Client/Producer DB spans into hourly query-shape buckets (normalized fingerprint + label + sample-weighted t-digest) for the service map's database detail panel.",
		datasource: serviceMapDbQuerySignaturesHourly,
		// Same as service_map_db_edges_hourly_mv: a rebuild would drop the history past `traces`' 30 days.
		deploymentMethod: "alter",
		nodes: [
			node({
				name: "service_map_db_query_shapes_hourly_mv_node",
				sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          ServiceName,
          ${DB_SYSTEM_ATTR_SQL} AS DbSystem,
          ${DB_NAMESPACE_ATTR_SQL} AS DbNamespace,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          ${DB_QUERY_KEY_SQL} AS QueryKey,
          any(substring(${DB_QUERY_LABEL_SQL}, 1, 220)) AS QueryLabel,
          any(substring(${DB_STATEMENT_SQL}, 1, 1000)) AS SampleStatement,
          count() AS CallCount,
          countIf(StatusCode = 'Error') AS ErrorCount,
          sum(SampleRate) AS EstimatedCount,
          sumIf(SampleRate, StatusCode = 'Error') AS EstimatedErrorCount,
          sum(toFloat64(Duration) * SampleRate / 1000000) AS WeightedDurationSumMs,
          quantilesTDigestWeightedState(0.5, 0.95)(Duration, toUInt32(greatest(SampleRate, 1.0))) AS DurationQuantiles
        FROM traces
        WHERE SpanKind IN ('Client', 'Producer')
          AND ${DB_SYSTEM_RAW_ATTR_SQL} != ''
          AND ServiceName != ''
        GROUP BY OrgId, Hour, ServiceName, DbSystem, DbNamespace, DeploymentEnv, QueryKey
      `,
			}),
		],
	},
)

/**
 * Materialized view pre-aggregating service-to-external-target edges per hour.
 * Captures Client/Producer spans with no database system (DB calls go to
 * `service_map_db_edges_hourly_mv`): plain HTTP outbound, messaging producers,
 * and RPC clients. The exclusion uses the same `db.system.name` → `db.system` coalesce
 * as the db MV, so a span carrying only the legacy `db.system` is never both.
 *
 * `TargetType` precedence is messaging > rpc > http, and each kind names its own
 * target: the destination, the rpc service (also read out of the current
 * `rpc.method`), or the host, with `peer.service` as the last resort. The fragments
 * and the full order live in `external-edge-sql.ts`, shared with the read's raw branch.
 */
export const serviceExternalEdgesHourlyMv = defineMaterializedView("service_external_edges_hourly_mv", {
	description:
		"Pre-aggregates Client/Producer spans without a database system into hourly service-to-external-target edges (http / messaging / rpc) for the service-detail Dependencies tab.",
	datasource: serviceExternalEdgesHourly,
	// Same as service_map_db_edges_hourly_mv: a rebuild would drop the history past `traces`' 30 days.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "service_external_edges_hourly_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          ServiceName,
          ${EXTERNAL_TARGET_TYPE_SQL} AS TargetType,
          ${EXTERNAL_TARGET_SYSTEM_SQL} AS TargetSystem,
          ${EXTERNAL_TARGET_NAME_SQL} AS TargetName,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          count() AS CallCount,
          countIf(StatusCode = 'Error') AS ErrorCount,
          sum(Duration / 1000000) AS DurationSumMs,
          max(Duration / 1000000) AS MaxDurationMs,
          sum(SampleRate) AS SampleRateSum,
          quantilesTDigestWeightedState(0.5, 0.95)(Duration, toUInt32(greatest(SampleRate, 1.0))) AS DurationQuantiles
        FROM traces
        WHERE SpanKind IN ('Client', 'Producer')
          AND ${DB_SYSTEM_RAW_ATTR_SQL} = ''
          AND ServiceName != ''
          AND ${EXTERNAL_TARGET_PRESENT_SQL}
        GROUP BY OrgId, Hour, ServiceName, TargetType, TargetSystem, TargetName, DeploymentEnv
        HAVING TargetName != ''
      `,
		}),
	],
})

/**
 * Materialized view pre-aggregating per-service hosting-platform attributes per hour.
 * Picks `max()` per attribute string so non-empty values dominate empty ones —
 * "did any span in this window carry this resource attribute" semantics, which
 * is what the platform classifier needs (kubernetes / cloudflare / lambda).
 */
export const servicePlatformsHourlyMv = defineMaterializedView("service_platforms_hourly_mv", {
	description:
		"Pre-aggregates per-service hosting-platform resource attributes (k8s.*, cloud.*, faas.*), instrumentation scopes, SDK self-report and span-kind counts into hourly buckets for the service map's platform and service-identity resolvers.",
	datasource: servicePlatformsHourly,
	// Migration 0074 adds the service-identity columns. A rebuild would replay `traces` (30 days)
	// into this 365-day target and drop the rest; `alter` adds them in place.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "service_platforms_hourly_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          ServiceName,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          max(ResourceAttributes['k8s.cluster.name']) AS K8sCluster,
          max(ResourceAttributes['k8s.pod.name']) AS K8sPodName,
          max(ResourceAttributes['k8s.deployment.name']) AS K8sDeploymentName,
          max(ResourceAttributes['k8s.statefulset.name']) AS K8sStatefulSetName,
          max(ResourceAttributes['k8s.daemonset.name']) AS K8sDaemonSetName,
          max(ResourceAttributes['k8s.namespace.name']) AS K8sNamespaceName,
          max(ResourceAttributes['cloud.platform']) AS CloudPlatform,
          max(ResourceAttributes['cloud.provider']) AS CloudProvider,
          max(ResourceAttributes['faas.name']) AS FaasName,
          max(ResourceAttributes['maple.sdk.type']) AS MapleSdkType,
          max(ResourceAttributes['process.runtime.name']) AS ProcessRuntimeName,
          count() AS SpanCount,
          -- Scope names are code-defined, not data; 32 per insert bounds a pathological one (the read caps again).
          groupUniqArray(32)(ScopeName) AS ScopeNames,
          max(ResourceAttributes['telemetry.sdk.name']) AS TelemetrySdkName,
          max(ResourceAttributes['telemetry.sdk.language']) AS TelemetrySdkLanguage,
          max(ResourceAttributes['os.name']) AS OsName,
          count() AS ClassifiedSpanCount,
          countIf(SpanKind = 'Server') AS ServerSpanCount,
          countIf(SpanKind = 'Consumer') AS ConsumerSpanCount,
          countIf(ParentSpanId = '') AS RootSpanCount
        FROM traces
        WHERE ServiceName != ''
        GROUP BY OrgId, Hour, ServiceName, DeploymentEnv
      `,
		}),
	],
})

/**
 * Materialized view populating error_events from traces where StatusCode='Error'.
 * Unwraps the first OTel `exception` event. When both the event and StatusMessage
 * are absent, reads `exception.*` then `error.*` span attributes, and when those are
 * absent too, keys the error on its span. Computes a cityHash64 FingerprintHash used
 * to group occurrences into Issues.
 *
 * Fingerprint inputs: (OrgId, ServiceName, ExceptionType, top-3 normalized frames
 * (1 for a namespaced type), message signature, FINGERPRINT_HASH_SALT), or
 * (OrgId, ServiceName, 'maple.fingerprint', value) when the error carries that key.
 * - Stack lines are filtered by frame SHAPE — one alternative per runtime's frame
 *   syntax — not by "contains `:NUMBER`". The old rule accepted any colon-digit
 *   line, so Drizzle's `params:` line (actual row values) and `Type: message`
 *   headers were hashed as frames. Over 90 days that produced 68,550 fingerprints
 *   from 114 distinct error labels; shape matching plus the signature below brings
 *   the same corpus to 2,080.
 * - Line numbers (`:123`), hex pointers (`0x...`), URL origins and Vite bundle
 *   content hashes are stripped so minor code moves, preview hosts and redeploys
 *   don't rotate the fingerprint.
 * - Top 3 frames are hashed (not just 1) so errors raised inside shared library
 *   code still distinguish between different call sites.
 * - A redacted signature of StatusMessage is folded in ALWAYS, not only when
 *   frames are absent. Bundled runtimes minify every module into one file, so the
 *   top frames alone cannot separate two bugs in the same Worker, and generic
 *   types ("HttpServerError", "Error") would monopolize one bucket per service.
 *   Redaction runs before hashing, so the signature discriminates without
 *   reintroducing cardinality.
 *
 * DeploymentEnv is intentionally NOT part of the hash: the same bug across
 * staging/prod should stay one issue; filter by env at query/triage time.
 *
 * The normalization below is mirrored in `./fingerprint.ts` (TS) for unit tests
 * across Node/Python/Java/Go stack shapes. If you change one, change both.
 */
/**
 * Shared SELECT for the error-events materializations. `error_events` (sorted by
 * FingerprintHash) and `error_events_by_time` (sorted by Timestamp) are populated
 * from the SAME projection of `traces WHERE StatusCode='Error'`; only their target
 * datasource's sort key differs. Keep the fingerprint/label logic in ONE place so the
 * two tables can never diverge — see the long note above about mirroring `fingerprint.ts`.
 */
/**
 * Exported so the fingerprint tests can assert the SQL is really rendered from
 * the shared constants. The tests exercise the TypeScript mirror; without this
 * they would prove nothing about what the warehouse actually computes.
 */
export { errorEventsSelectSql as ERROR_EVENTS_MV_SQL }

const jsonStringIsSet = (key: string) =>
	`JSONType(_msgText, '${key}') = 'String' AND JSONExtractString(_msgText, '${key}') != ''`

/**
 * The frames one FINGERPRINT_VERSION hashes, one expression per stage. Lines are matched by SHAPE
 * (the old "contains :NUMBER" rule let Drizzle's `params:` line and `Type: message`
 * headers in: 23,035 fingerprints for six real call sites), then stripped of volatile
 * tokens, read from the raise site, collapsed where they repeat, and cut to the
 * application's own. `alias` names each stage, so two versions can sit in one query.
 */
const hashedFramesSql = (
	alias: (name: string) => string,
	rules: { readonly linePattern: string; readonly redactions: Redactions; readonly msgSig: string },
) => {
	const lines = alias("frameLines")
	const norm = alias("normFrames")
	const distinct = alias("distinctFrames")
	const app = alias("appFrames")
	const max = alias("maxFrames")
	return {
		lines: {
			[lines]: `arrayFilter(
            line -> match(line, ${chPattern(rules.linePattern)})
              AND position(line, ${chPattern(EFFECT_SPAN_FRAME_MARKER)}) = 0
              AND NOT match(line, ${chPattern(SCHEMA_PATH_LINE_PATTERN)})
              AND NOT match(line, ${chPattern(SPAN_NAME_FRAME_PATTERN)})
              AND NOT match(line, ${chPattern(INTERNAL_FRAME_PATTERN)}),
            splitByChar('\\n', _exStack)
          )`,
		},
		normalized: {
			// Python prints the outermost frame first: read it from the raise site.
			[norm]: `arrayMap(
            line -> ${chRedactChain("line", rules.redactions)},
            arraySlice(
              if(match(${lines}[1], ${chPattern(PYTHON_FRAME_PATTERN)}), arrayReverse(${lines}), ${lines}),
              1, ${MAX_NORMALIZED_FRAMES}
            )
          )`,
		},
		application: {
			// A repeat (two anonymous closures in one bundle, or recursion) collapses
			// so it does not use up the frames the hash keeps.
			[distinct]: `arrayFilter((frame, i) -> i = 1 OR frame != ${norm}[i - 1], ${norm}, arrayEnumerate(${norm}))`,
			// The application's own frames: a dependency's or a runtime's frames vary with
			// its internals and version. A stack with none keeps every frame.
			[app]: `arrayFilter(frame -> NOT match(frame, ${chPattern(LIBRARY_FRAME_PATTERN)}), ${distinct})`,
		},
		top: {
			// A namespaced type plus its message names one failure: keep only the
			// throw site. With no message the frames are all that is left; keep 3.
			[max]: `if(position(_exType, '/') > 0 AND ${rules.msgSig} != '', ${NAMESPACED_TYPE_MAX_FRAMES}, ${MAX_FINGERPRINT_FRAMES})`,
			[alias("topFrames")]: `arraySlice(if(length(${app}) > 0, ${app}, ${distinct}), 1, ${max})`,
		},
	}
}

const currentFrames = hashedFramesSql((name) => `_${name}`, {
	linePattern: FRAME_LINE_PATTERN,
	redactions: FRAME_REDACTIONS,
	msgSig: "_msgSig",
})
const previousFrames = hashedFramesSql((name) => `_prev${Str.capitalize(name)}`, {
	linePattern: PREVIOUS_FRAME_LINE_PATTERN,
	redactions: PREVIOUS_FRAME_REDACTIONS,
	msgSig: "_prevMsgSig",
})

/** The redacted prefix of a plain-text message, under one version's redactions. */
const textSignatureSql = (text: string, redactions: Redactions) => `substringUTF8(
              ${chRedactChain(`substringUTF8(${text}, 1, ${MSG_SCAN_CHARS})`, redactions)},
              1, ${MSG_SIGNATURE_CHARS}
            )`

/**
 * Everything the error projections derive from a span, in the order it is derived. Each step is
 * its own subquery. As one WITH block ClickHouse expanded every alias wherever it was used, and
 * analysing the result cost more than two CPU seconds on every insert into `traces`, errors or not.
 * An expression reads names from earlier steps, or from above it in its own.
 */
export const ERROR_SPAN_STEPS: ReadonlyArray<SqlStep> = [
	{
		where: "StatusCode = 'Error'",
		columns: {
			_ei: "arrayFirstIndex(n -> n = 'exception', EventsName)",
			// Span attributes are read only when the span has neither an exception
			// event nor a status message.
			_useAttrs: "_ei = 0 AND StatusMessage = ''",
			// Both semconv spellings; the current key wins when both are present.
			_httpStatus: `toUInt16OrZero(
            if(
              SpanAttributes['http.response.status_code'] != '',
              SpanAttributes['http.response.status_code'],
              SpanAttributes['http.status_code']
            )
          )`,
		},
	},
	{
		// Client-side runtimes (notably the native Cloudflare Workers
		// observability) mark ANY non-2xx fetch span as Error, so 404s from bot
		// traffic arrived here as unlabelled "Unknown Error" issues. Drop a
		// span only when all hold: 4xx, no exception event, no exception.type
		// attribute, and no error.type beyond the status code itself (HTTP
		// semconv sets error.type to the bare status on a non-2xx response,
		// which carries no exception). 5xx and anything carrying a real
		// exception still count, and SpanKind is deliberately not consulted:
		// these are Client spans.
		where: `NOT (
            _httpStatus >= 400 AND _httpStatus < 500
            AND _ei = 0
            AND SpanAttributes['exception.type'] = ''
            AND (SpanAttributes['error.type'] = '' OR SpanAttributes['error.type'] = toString(_httpStatus))
          )`,
		columns: {
			_exType: `if(
            _ei > 0, EventsAttributes[_ei]['exception.type'],
            if(_useAttrs, coalesce(nullIf(SpanAttributes['exception.type'], ''), SpanAttributes['error.type']), '')
          )`,
			_exMsg: `if(
            _ei > 0, EventsAttributes[_ei]['exception.message'],
            if(_useAttrs, coalesce(nullIf(SpanAttributes['exception.message'], ''), SpanAttributes['error.message']), StatusMessage)
          )`,
			_exStack: `if(
            _ei > 0, EventsAttributes[_ei]['exception.stacktrace'],
            if(_useAttrs, SpanAttributes['exception.stacktrace'], '')
          )`,
			// The status message, else the exception's own: an event's message went
			// unread, so one throw site with four different failures was one issue.
			_msgText: "if(StatusMessage = '', _exMsg, StatusMessage)",
			// A user key replaces type, frames, message and salt in the hash: the
			// exception event's value unless blank after trimming, then the span's.
			// Trimmed and capped.
			_customFp: `substringUTF8(
            ${chRedactChain(
				`coalesce(nullIf(${chRedactChain(`if(_ei > 0, EventsAttributes[_ei][${chPattern(CUSTOM_FINGERPRINT_ATTRIBUTE)}], '')`, CUSTOM_FINGERPRINT_REDACTIONS)}, ''), SpanAttributes[${chPattern(CUSTOM_FINGERPRINT_ATTRIBUTE)}])`,
				CUSTOM_FINGERPRINT_REDACTIONS,
			)},
            1, ${CUSTOM_FINGERPRINT_MAX_CHARS}
          )`,
			_customExtension: chRedactChain("_customFp", CUSTOM_FINGERPRINT_EXTENSION_REDACTIONS),
			...currentFrames.lines,
			...previousFrames.lines,
		},
	},
	{
		columns: {
			// Nothing names this failure but its span (a status code in the type is a
			// class, not a name). Without it every such error in a service hashed alike.
			_spanKeyed: `(_exType = '' OR match(_exType, ${chPattern(STATUS_ONLY_TYPE_PATTERN)}))
            AND _msgText = '' AND _exStack = '' AND SpanName != ''`,
			// A user key holding the default placeholder keeps the default grouping and adds the rest.
			_customExtends: `match(_customFp, ${chPattern(CUSTOM_FINGERPRINT_DEFAULT_PATTERN)})`,
			// JSON detection for the message signature below.
			_isJson: "isValidJSON(_msgText)",
			// General, KEY-NAME-AGNOSTIC canonical signature: iterate ALL top-level
			// keys, redact volatile tokens (long hex / numbers) in each raw value, then
			// sort by "key=value" so key order & whitespace don't matter. No assumption
			// about which keys exist, so it works for any producer's JSON shape. (Nested
			// objects are hashed as their raw substring; only top-level is canonicalized.)
			_jsonSig: `arrayStringConcat(
            arraySort(
              arrayMap(
                kv -> concat(kv.1, '=', if(
                  kv.1 = ${chPattern(JSON_TYPE_KEY)},
                  ${chRedactChain("kv.2", JSON_TYPE_VALUE_REDACTIONS)},
                  ${chRedactChain("kv.2", JSON_VALUE_REDACTIONS)}
                )),
                JSONExtractKeysAndValuesRaw(_msgText)
              )
            ),
            '|'
          )`,
			// Display-only, best-effort human label (decoupled from the fingerprint:
			// many labels may map to one hash). The broad key list here is a DISPLAY
			// heuristic only; the fingerprint makes no key-name assumption.
			// Only string values: JSONExtractString renders a number or an object
			// as its JSON text, which titled `{"error":{"code":5}}` with the object.
			_jsonLabel: `multiIf(
            ${Arr.join(
				Arr.map(
					JSON_LABEL_KEYS,
					(key) => `${jsonStringIsSet(key)}, JSONExtractString(_msgText, '${key}'),`,
				),
				"\n            ",
			)}
            ${jsonStringIsSet("type")}, extract(JSONExtractString(_msgText, 'type'), '([^/]+)$'),
            'JSON error'
          )`,
			...currentFrames.normalized,
			...previousFrames.normalized,
		},
	},
	{
		columns: {
			_sigText: "if(_spanKeyed, SpanName, _msgText)",
			_isJsonObj: "_isJson AND JSONType(_msgText) = 'Object'",
			// The message signature is folded in ALWAYS, not only when there are no
			// frames. Bundled runtimes minify every module into one file, so the top
			// three frames of a Worker error are `toDatabaseError (worker.js)` for
			// every failing query alike: on frames alone, 25 distinct DatabaseError
			// bugs (316k occurrences) collapse into a single issue. Everything
			// variable is redacted first, so it cannot reinflate cardinality. See
			// ERROR_MSG_REDACTIONS for the order and what is deliberately kept.
			_msgSig: `multiIf(
            _isJsonObj, _jsonSig,
            concat(
              if(_spanKeyed, concat(${chPattern(SPAN_SIGNATURE_PREFIX)}, SpanKind, ' '), ''),
              ${textSignatureSql("_sigText", ERROR_MSG_REDACTIONS)}
            )
          )`,
			// The previous version's signature, for the re-key: it read no message
			// from an exception event, and nothing from the span.
			_prevMsgSig: `multiIf(
            _ei > 0 AND StatusMessage = '', '',
            _isJsonObj, _jsonSig,
            ${textSignatureSql("_msgText", PREVIOUS_ERROR_MSG_REDACTIONS)}
          )`,
			// UTF8 variants throughout: a byte cut split a character and
			// left U+FFFD at the end of a non-ASCII title.
			_statusLabel: `multiIf(
            _spanKeyed, concat(
              leftUTF8(SpanName, ${SPAN_LABEL_CHARS}),
              ' (', if(_exType = '', ${chPattern(SPAN_LABEL_NO_TYPE)}, _exType), ')'
            ),
            _msgText = '', 'Unknown Error',
            position(_msgText, '{ readonly') = 1 OR position(_msgText, '└─') > 0,
              if(
                extract(_msgText, 'readonly (\\\\w+)') != '',
                concat('Schema parse error: ', extract(_msgText, 'readonly (\\\\w+)')),
                'Schema parse error'
              ),
            _isJsonObj OR position(_msgText, '[') = 1, _jsonLabel,
            leftUTF8(_msgText, multiIf(
              positionUTF8(_msgText, ': ')  > 3, toInt64(positionUTF8(_msgText, ': '))  - 1,
              positionUTF8(_msgText, ' (')  > 3, toInt64(positionUTF8(_msgText, ' (')) - 1,
              positionUTF8(_msgText, '\\n') > 3, toInt64(positionUTF8(_msgText, '\\n')) - 1,
              150
            ))
          )`,
			...currentFrames.application,
			...previousFrames.application,
		},
	},
	{
		columns: {
			...currentFrames.top,
			...previousFrames.top,
			_topFrame: "if(length(_topFrames) > 0, _topFrames[1], '')",
			_fpFrames: "arrayStringConcat(_topFrames, '\\n')",
			_prevFpFrames: "arrayStringConcat(_prevTopFrames, '\\n')",
			_hash: `multiIf(
            _customExtends AND _customExtension != '',
            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, ${chPattern(FINGERPRINT_HASH_SALT)}, ${chPattern(CUSTOM_FINGERPRINT_ATTRIBUTE)}, _customExtension),
            _customFp != '' AND NOT _customExtends,
            cityHash64(OrgId, ServiceName, ${chPattern(CUSTOM_FINGERPRINT_ATTRIBUTE)}, _customFp),
            cityHash64(OrgId, ServiceName, _exType, _fpFrames, _msgSig, ${chPattern(FINGERPRINT_HASH_SALT)})
          )`,
			// A span-keyed error leaves a bucket that held every span: no previous hash.
			_prevHash: `multiIf(
            (_customFp != '' AND NOT _customExtends) OR _spanKeyed,
            _hash,
            _customExtends AND _customExtension != '',
            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _prevMsgSig, ${chPattern(PREVIOUS_FINGERPRINT_HASH_SALT)}, ${chPattern(CUSTOM_FINGERPRINT_ATTRIBUTE)}, _customExtension),
            cityHash64(OrgId, ServiceName, _exType, _prevFpFrames, _prevMsgSig, ${chPattern(PREVIOUS_FINGERPRINT_HASH_SALT)})
          )`,
			_errorLabel: "if(_exType != '' AND NOT _spanKeyed, _exType, _statusLabel)",
		},
	},
]

/** The `traces` columns the steps and the projections read. */
const ERROR_SPAN_COLUMNS = [
	"OrgId",
	"Timestamp",
	"TraceId",
	"SpanId",
	"ParentSpanId",
	"ServiceName",
	"SpanName",
	"SpanKind",
	"StatusMessage",
	"Duration",
	"ResourceAttributes",
	"SpanAttributes",
	"EventsName",
	"EventsAttributes",
]

const errorEventsSelectSql = steppedSelectSql({
	table: "traces",
	tableColumns: ERROR_SPAN_COLUMNS,
	steps: ERROR_SPAN_STEPS,
	select: `
          OrgId,
          toDateTime(Timestamp) AS Timestamp,
          TraceId,
          SpanId,
          ParentSpanId,
          ServiceName,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          _exType AS ExceptionType,
          _exMsg AS ExceptionMessage,
          _exStack AS ExceptionStacktrace,
          _topFrame AS TopFrame,
          _hash AS FingerprintHash,
          StatusMessage,
          Duration,
          _errorLabel AS ErrorLabel,
          ResourceAttributes['service.version'] AS ServiceVersion,
          ${SPAN_USER_ID_SQL} AS UserId,
          _prevHash AS PreviousFingerprintHash`,
})

export const errorEventsMv = defineMaterializedView("error_events_mv", {
	description:
		"Materializes per-occurrence error events from traces. Unwraps the first OTel exception event (falling back to exception.* / error.* span attributes) and computes a cityHash64 FingerprintHash for issue grouping.",
	datasource: errorEvents,
	// A fingerprint change must never replay `traces` into this 90-day target: that
	// drops the 60 days `traces` no longer holds and re-keys every stored occurrence.
	// `alter` swaps the view query in place; stored rows keep their hashes.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "error_events_mv_node",
			sql: errorEventsSelectSql,
		}),
	],
})

/**
 * Copies each `error_events` row to the time-ordered table. Cascades because planning the
 * fingerprint costs about 100 ms of CPU per insert into `traces`, errors or not.
 */
export const errorEventsByTimeMv = defineMaterializedView("error_events_by_time_cascade_mv", {
	description:
		"Time-ordered copy of error_events, written to error_events_by_time (sorted by OrgId, Timestamp, FingerprintHash) for recent-window error scans.",
	datasource: errorEventsByTime,
	nodes: [
		node({
			name: "error_events_by_time_cascade_mv_node",
			sql: `
        SELECT
          OrgId,
          Timestamp,
          TraceId,
          SpanId,
          ParentSpanId,
          ServiceName,
          DeploymentEnv,
          ExceptionType,
          ExceptionMessage,
          ExceptionStacktrace,
          TopFrame,
          FingerprintHash,
          StatusMessage,
          Duration,
          ErrorLabel,
          ServiceVersion,
          UserId
        FROM error_events
      `,
		}),
	],
})

/**
 * Compact source for the per-minute error issue evaluator. This cascades from
 * `error_events`, so fingerprint extraction happens once at ingest and the tick
 * scans one aggregate row per fingerprint/minute instead of raw span payloads.
 */
export const errorFingerprintsMinutelyMv = defineMaterializedView("error_fingerprints_minutely_mv", {
	description:
		"Pre-aggregates error_events by org, minute, and fingerprint for the scheduled issue evaluator.",
	datasource: errorFingerprintsMinutely,
	nodes: [
		node({
			name: "error_fingerprints_minutely_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfMinute(Timestamp) AS Minute,
          FingerprintHash,
          anyLast(ServiceName) AS ServiceName,
          anyLast(ExceptionType) AS ExceptionType,
          anyLast(ExceptionMessage) AS ExceptionMessage,
          anyLast(ErrorLabel) AS ErrorLabel,
          anyLast(TopFrame) AS TopFrame,
          count() AS OccurrenceCount,
          min(Timestamp) AS FirstSeen,
          max(Timestamp) AS LastSeen,
          -- Distinct builds, not a sample: see ServiceVersions on the datasource.
          groupUniqArray(ServiceVersion) AS ServiceVersions
        FROM error_events
        GROUP BY OrgId, Minute, FingerprintHash
      `,
		}),
	],
})

/**
 * Each fingerprint's previous-version hashes, for every error a version bump re-keyed. Cascades
 * from `error_events`, which holds both hashes of one evaluation; 0 is a row from before the column.
 */
export const errorFingerprintLineageMv = defineMaterializedView("error_fingerprint_lineage_cascade_mv", {
	description:
		"Records the previous-version fingerprint hashes of each error fingerprint a version bump re-keyed, for the issue evaluator.",
	datasource: errorFingerprintLineage,
	nodes: [
		node({
			name: "error_fingerprint_lineage_cascade_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfMinute(Timestamp) AS Minute,
          FingerprintHash,
          PreviousFingerprintHash
        FROM error_events
        WHERE PreviousFingerprintHash != 0 AND PreviousFingerprintHash != FingerprintHash
      `,
		}),
	],
})

/**
 * Populates `trace_index` with each (trace, service, bucket) a batch of spans
 * lands in. Partial rows from separate inserts merge on `min`/`max`/`sum`; trace-id
 * readers only test membership, and a reader of the counts sums them, so an
 * unmerged duplicate is harmless.
 */
export const traceIndexMv = defineMaterializedView("trace_index_mv", {
	description:
		"Populates trace_index with the (service, 5-minute bucket) ranges each trace's spans occupy in traces, each range's span count, whether it holds the root span, and the marker that its spans were counted",
	datasource: traceIndex,
	// A rebuild would replay every retained span to refill the locator each trace read seeks
	// through; `alter` adds the three columns in place and fills them from the deploy on.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "trace_index_mv_node",
			sql: `
        SELECT
          OrgId,
          TraceId,
          ServiceName,
          ${TRACE_BUCKET_EXPR} AS Bucket,
          min(Timestamp) AS MinTimestamp,
          max(Timestamp) AS MaxTimestamp,
          RetentionDays,
          count() AS SpanCount,
          max(ParentSpanId = '') AS HasRoot,
          toUInt8(1) AS AllSpansCounted
        FROM traces
        GROUP BY OrgId, TraceId, ServiceName, Bucket, RetentionDays
      `,
		}),
	],
})

/**
 * Populates `span_links` with one row per link of every span that carries links, at most
 * `SPAN_LINKS_MAX_PER_SPAN` a span: the cardinality bound on the fan-out. A link with no
 * trace id names nothing and is dropped. The span ids are resized to the trace ids, so a
 * row whose two link arrays differ in length cannot fail the insert into `traces`.
 */
export const spanLinksMv = defineMaterializedView("span_links_mv", {
	description:
		"Populates span_links with one row per span link (at most 128 a span), keyed by the linked trace and span, for the linked-from lookup.",
	datasource: spanLinks,
	// A rebuilt view would replay every retained span. Its first deploy (2026-12-17) had to go
	// without `alter`, which Tinybird refuses on a view that does not exist yet.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "span_links_mv_node",
			sql: `
        SELECT
          OrgId,
          tupleElement(Link, 1) AS LinkedTraceId,
          tupleElement(Link, 2) AS LinkedSpanId,
          Timestamp,
          TraceId,
          SpanId,
          ServiceName,
          SpanName,
          SpanKind,
          RetentionDays
        FROM traces
        ARRAY JOIN arraySlice(arrayZip(LinksTraceId, arrayResize(LinksSpanId, length(LinksTraceId))), 1, ${SPAN_LINKS_MAX_PER_SPAN}) AS Link
        WHERE notEmpty(LinksTraceId)
          AND tupleElement(Link, 1) != ''
      `,
		}),
	],
})

/**
 * Populates `ai_trace_index` with only the spans the ingest gateway stamped as
 * GenAI (`maple_ai.vendor.id`). This filter IS Agent Sessions' detection
 * predicate, moved to insert time: the read side
 * (`query-engine-integrations/src/ai/ai-sessions.ts`) carries no vendor
 * predicate at all any more and treats membership in this table as the guard.
 * Narrowing this filter narrows detection.
 *
 * A missing Map key reads back as `''`, so the single `!= ''` comparison is
 * both the presence check and the non-empty check.
 *
 * Every other GenAI column is a projection of the facts the gateway decided
 * for the span and stamped on it (`MAPLE_AI_STAMP_ATTRS`, SQL from
 * `gen-ai-columns.ts`) since migration 0035: the view holds no vendor rule,
 * and a dialect is taught to the gateway instead. Rows materialized before it
 * keep the values the view's own rules gave them until the 30-day TTL. Before
 * 0035 the view coalesced the dialects and classified the span itself.
 * Migration 0026 added the columns; rows materialized before
 * it carry `''`/0 throughout, which the facets drop, the filters never match
 * and the sums count as nothing. Migration 0027 changed `Tokens` to count a
 * nested cache or reasoning bucket once, under the reporter's usage
 * convention; rows materialized between the two keep the over-count.
 * Migration 0031 added the vendor version and the five token buckets, which
 * is what lets the list render a row without touching the raw spans;
 * rows materialized before it carry `''`/0 for those too. Migration 0032 added
 * the failure's type, the status message, the tool's description, a failed tool
 * call's result and the failure's fingerprint, which does the same for the tool
 * detail page; rows before it read `''`/0 there, so a failure older than the
 * migration groups under `unknown` and a tool whose only calls predate it shows
 * no description. Migration 0086 added the provider and the operation, read off the span's own
 * semconv attributes; rows before it read `''`, which the facets drop and no filter matches.
 */
export const aiTraceIndexMv = defineMaterializedView("ai_trace_index_mv", {
	description:
		"Populates ai_trace_index with GenAI agent spans (maple_ai.vendor.id stamped), projecting the facts the ingest gateway stamped on each (maple_ai.*: identity, model/agent/tool, kind, usage, failure, a failed tool call's result, the tool's description) plus the environment, the error.type, the status message and the failure's fingerprint, to plain columns.",
	datasource: aiTraceIndex,
	// Migration 0026's columns are additive, and the rows already in the target
	// are explicitly allowed to carry ''/0 for them (see above). Without this,
	// Tinybird migrates the target by replaying `traces` through this pipe: the
	// backfill that crashed the maple_us deploy with an internal error. `alter`
	// adds the columns at promotion with no data movement. Held off while the
	// RetentionDays rollout copies `traces` (see retention-rollout.ts).
	...ALTER_AFTER_RETENTION_ROLLOUT,
	nodes: [
		node({
			name: "ai_trace_index_mv_node",
			sql: `
        SELECT
          OrgId,
          Timestamp,
          TraceId,
          SpanAttributes['${MAPLE_AI_SESSION_ID_ATTR}'] AS SessionId,
          SpanAttributes['${MAPLE_AI_VENDOR_ID_ATTR}'] AS VendorId,
          ServiceName,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          ${GENAI_MODEL_SQL} AS Model,
          ${GENAI_AGENT_NAME_SQL} AS AgentName,
          ${GENAI_TOOL_NAME_SQL} AS ToolName,
          SpanId,
          ParentSpanId,
          Duration,
          ${GENAI_IS_ERROR_SQL} AS IsError,
          ${GENAI_IS_LLM_CALL_SQL} AS IsLlmCall,
          ${GENAI_IS_TOOL_CALL_SQL} AS IsToolCall,
          ${GENAI_TOKENS_SQL} AS Tokens,
          ${GENAI_COST_SQL} AS Cost,
          ${GENAI_RESPONSE_ID_SQL} AS ResponseId,
          SpanAttributes['${MAPLE_AI_VENDOR_VERSION_ATTR}'] AS VendorVersion,
          ${GENAI_INPUT_TOKENS_SQL} AS InputTokens,
          ${GENAI_CACHE_READ_TOKENS_SQL} AS CacheReadTokens,
          ${GENAI_CACHE_WRITE_TOKENS_SQL} AS CacheWriteTokens,
          ${GENAI_OUTPUT_TOKENS_SQL} AS OutputTokens,
          ${GENAI_REASONING_TOKENS_SQL} AS ReasoningTokens,
          ${GENAI_ERROR_TYPE_SQL} AS ErrorType,
          ${GENAI_STATUS_MESSAGE_SQL} AS StatusMessage,
          ${GENAI_TOOL_DESCRIPTION_SQL} AS ToolDescription,
          ${GENAI_FAILED_TOOL_CALL_RESULT_SQL} AS FailedToolCallResult,
          ${GENAI_ERROR_FINGERPRINT_SQL} AS ErrorFingerprint,
          RetentionDays,
          ${GENAI_PROVIDER_SQL} AS Provider,
          ${GENAI_OPERATION_SQL} AS Operation
        FROM traces
        WHERE SpanAttributes['${MAPLE_AI_VENDOR_ID_ATTR}'] != ''
      `,
		}),
	],
})

/**
 * Populates `ai_evaluations` from OTLP log records named `gen_ai.evaluation.result`, the OTel
 * spec's encoding of an evaluation. The ingest gateway copies the record's `event_name` into
 * `LogAttributes['event.name']`; an emitter that sets the attribute itself lands here too. The
 * record's span context is the evaluated span (the spec parents the event to it).
 *
 * Read by `ch/queries/ai-evaluations.ts` in the query engine: the evaluator summary, series, breakdown
 * and score lists behind `/internal/ai-evaluations`, the Evals pages and the evaluation MCP tools.
 * Raw logs cannot serve them: every read would scan 30 days of logs for one event name.
 */
export const aiEvaluationsMv = defineMaterializedView("ai_evaluations_mv", {
	description:
		"Populates ai_evaluations with OTLP log records named gen_ai.evaluation.result, one row per score, keyed to the span the record's context names.",
	datasource: aiEvaluations,
	nodes: [
		node({
			name: "ai_evaluations_mv_node",
			sql: `
        SELECT
          OrgId,
          Timestamp,${evaluationColumnsSql({ attrs: "LogAttributes", traceId: "TraceId", spanId: "SpanId", source: "otel" })},
          ServiceName,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv
        FROM logs
        WHERE LogAttributes['event.name'] = '${GEN_AI_EVALUATION_EVENT}'
      `,
		}),
	],
})

/**
 * Populates `ai_evaluations` from span events named `gen_ai.evaluation.result`: the encoding SDKs
 * used before events moved to the Logs API (OTEP 4430), and what OpenLIT still emits. The span
 * carrying the event is the evaluated span unless the event names a target. The row takes the carrying
 * span's time and service, not the event's, so a scoped delete removes the scores with the span that
 * sent them; a score is the evaluator's telemetry, like a log that names a trace.
 *
 * Read by the same evaluation queries as `ai_evaluations_mv`, so scores from either encoding meet in
 * one table.
 */
export const aiEvaluationsSpanEventsMv = defineMaterializedView("ai_evaluations_span_events_mv", {
	description:
		"Populates ai_evaluations with span events named gen_ai.evaluation.result, one row per score at the event's own time, keyed to the span carrying the event.",
	datasource: aiEvaluations,
	nodes: [
		node({
			name: "ai_evaluations_span_events_mv_node",
			sql: `
        SELECT
          OrgId,
          EventTimestamp AS Timestamp,${evaluationColumnsSql({ attrs: "EventAttributes", traceId: "TraceId", spanId: "SpanId", source: "otel" })},
          ServiceName,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv
        FROM traces
        ARRAY JOIN
          EventsName AS EventName,
          EventsAttributes AS EventAttributes,
          EventsTimestamp AS EventTimestamp
        WHERE has(EventsName, '${GEN_AI_EVALUATION_EVENT}')
          AND EventName = '${GEN_AI_EVALUATION_EVENT}'
      `,
		}),
	],
})

/**
 * Populates `ai_crawler_requests` with Server spans whose user agent names an AI
 * crawler from `AI_CRAWLERS`. Spans without a request path are skipped: they
 * cannot be attributed to a page (the ingest gateway's own spans are the bulk).
 */
export const aiCrawlerRequestsMv = defineMaterializedView("ai_crawler_requests_mv", {
	description:
		"Populates ai_crawler_requests with Server spans whose user agent names an AI crawler, pre-extracting the crawler, request host, path and HTTP status.",
	datasource: aiCrawlerRequests,
	nodes: [
		node({
			name: "ai_crawler_requests_mv_node",
			sql: `
        SELECT
          OrgId,
          Timestamp,
          TraceId,
          ServiceName,
          ${AI_CRAWLER_NAME_SQL} AS Crawler,
          ${REQUEST_HOST_SQL} AS Host,
          ${REQUEST_PATH_SQL} AS Path,
          ${RESPONSE_STATUS_SQL} AS HttpStatus,
          RetentionDays
        FROM traces
        WHERE SpanKind = 'Server'
          AND ${AI_CRAWLER_INDEX_SQL} > 0
          AND ${REQUEST_PATH_SQL} != ''
      `,
		}),
	],
})

/**
 * Populates `scanner_requests` with Server spans that probe for something an application should
 * not serve, or come from a named scanning tool. Spans without a request path are skipped.
 */
export const scannerRequestsMv = defineMaterializedView("scanner_requests_mv", {
	description:
		"Populates scanner_requests with Server spans whose path matches a probe signature or whose user agent names a scanning tool, pre-extracting the signature, scanner, host, path, status, client address and user agent.",
	datasource: scannerRequests,
	// A catalog change only renames new rows; without this Tinybird replays 30 days of `traces`.
	// Held off while the RetentionDays rollout copies `traces` (see retention-rollout.ts).
	...ALTER_AFTER_RETENTION_ROLLOUT,
	nodes: [
		node({
			name: "scanner_requests_mv_node",
			sql: `
        SELECT
          OrgId,
          Timestamp,
          TraceId,
          ServiceName,
          ${PROBE_SIGNATURE_SQL} AS Signature,
          ${SCANNER_NAME_SQL} AS Scanner,
          ${SCANNER_HOST_SQL} AS Host,
          ${REQUEST_PATH_SQL} AS Path,
          ${RESPONSE_STATUS_SQL} AS HttpStatus,
          ${CLIENT_ADDRESS_SQL} AS ClientAddress,
          ${SCANNER_USER_AGENT_SQL} AS UserAgent,
          RetentionDays
        FROM traces
        WHERE SpanKind = 'Server'
          AND (${CRITICAL_PROBE_INDEX_SQL} > 0 OR ${OTHER_PROBE_INDEX_SQL} > 0 OR ${SCANNER_INDEX_SQL} > 0)
          AND ${REQUEST_PATH_SQL} != ''
      `,
		}),
	],
})

export const serviceRuntimesHourlyMv = defineMaterializedView("service_runtimes_hourly_mv", {
	description:
		"Counts spans hourly per service, environment, process runtime and telemetry SDK name and version, for the Security Center Runtimes tab.",
	datasource: serviceRuntimesHourly,
	nodes: [
		node({
			name: "service_runtimes_hourly_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          ServiceName,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          ${RUNTIME_NAME_SQL} AS RuntimeName,
          ${RUNTIME_VERSION_SQL} AS RuntimeVersion,
          ${EXECUTABLE_NAME_SQL} AS ExecutableName,
          ${SDK_LANGUAGE_SQL} AS SdkLanguage,
          ${SDK_NAME_SQL} AS SdkName,
          ${SDK_VERSION_SQL} AS SdkVersion,
          count() AS SpanCount
        FROM traces
        WHERE ServiceName != ''
        GROUP BY OrgId, Hour, ServiceName, DeploymentEnv, RuntimeName, RuntimeVersion, ExecutableName, SdkLanguage, SdkName, SdkVersion
      `,
		}),
	],
})

// Both views write every column of `user_activity_hourly` in its order; the other signal's columns
// are zeros and empty `-If` states, so neither view's rows need the other to merge.
// Read by `userActivitySlicesQuery`, `userActivitySummaryQuery` and `userActivityTotalsQuery`.
export const userActivityHourlyTracesMv = defineMaterializedView("user_activity_hourly_traces_mv", {
	description:
		"Rolls up spans that carry user.id (else enduser.id) hourly per user, service and service.namespace: spans, requests, errors, traces, sessions, request latency, top routes, web/mobile requests and the latest user.name and user.email.",
	datasource: userActivityHourly,
	// A 90-day rollup over 30-day `traces`/`logs`: a rebuild would drop days 31-90.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "user_activity_hourly_traces_mv_node",
			sql: `
        SELECT
          OrgId,
          ${SERVICE_NAMESPACE_SQL} AS ServiceNamespace,
          ${SPAN_USER_ID_SQL} AS UserId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          ServiceName,
          count() AS SpanCount,
          countIf(StatusCode = 'Error') AS ErrorSpanCount,
          countIf(IsEntryPoint = 1) AS RequestCount,
          countIf(IsEntryPoint = 1 AND StatusCode = 'Error') AS FailedRequestCount,
          uniqIfState(TraceId, TraceId != '') AS TraceIds,
          uniqIfState(SpanAttributes['session.id'], SpanAttributes['session.id'] != '') AS SessionIds,
          quantilesTDigestIfState(0.5, 0.95)(Duration, IsEntryPoint = 1) AS RequestDurationQuantiles,
          approx_top_kState(10)(if(IsEntryPoint = 1, ${NORMALIZED_SPAN_NAME_SQL}, '')) AS TopRoutes,
          toUInt64(0) AS LogCount,
          toUInt64(0) AS WarnLogCount,
          toUInt64(0) AS ErrorLogCount,
          min(toDateTime(Timestamp)) AS FirstSeen,
          max(toDateTime(Timestamp)) AS LastSeen,
          countIf(IsEntryPoint = 1) AS ClassifiedRequestCount,
          countIf(IsEntryPoint = 1 AND ${WEB_REQUEST_SQL}) AS WebRequestCount,
          countIf(IsEntryPoint = 1 AND ${MOBILE_REQUEST_SQL}) AS MobileRequestCount,
          ${SPAN_USER_NAME_STATE_SQL} AS UserName,
          ${SPAN_USER_EMAIL_STATE_SQL} AS UserEmail,
          ${SPAN_USER_NAME_AT_SQL} AS UserNameAt,
          ${SPAN_USER_EMAIL_AT_SQL} AS UserEmailAt
        FROM traces
        WHERE ${SPAN_USER_ID_SQL} != ''
        GROUP BY OrgId, ServiceNamespace, UserId, Hour, ServiceName
      `,
		}),
	],
})

export const userActivityHourlyLogsMv = defineMaterializedView("user_activity_hourly_logs_mv", {
	description:
		"Rolls up logs that carry user.id (else enduser.id) hourly per user, service and service.namespace: log, warning and error log counts, sessions and the latest user.name and user.email.",
	datasource: userActivityHourly,
	// A 90-day rollup over 30-day `traces`/`logs`: a rebuild would drop days 31-90.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "user_activity_hourly_logs_mv_node",
			sql: `
        SELECT
          OrgId,
          ${SERVICE_NAMESPACE_SQL} AS ServiceNamespace,
          ${LOG_USER_ID_SQL} AS UserId,
          toStartOfHour(TimestampTime) AS Hour,
          ServiceName,
          toUInt64(0) AS SpanCount,
          toUInt64(0) AS ErrorSpanCount,
          toUInt64(0) AS RequestCount,
          toUInt64(0) AS FailedRequestCount,
          uniqIfState(TraceId, toUInt8(0)) AS TraceIds,
          uniqIfState(LogAttributes['session.id'], LogAttributes['session.id'] != '') AS SessionIds,
          quantilesTDigestIfState(0.5, 0.95)(toUInt64(0), toUInt8(0)) AS RequestDurationQuantiles,
          approx_top_kState(10)('') AS TopRoutes,
          count() AS LogCount,
          countIf(SeverityNumber >= 13 AND SeverityNumber < 17) AS WarnLogCount,
          countIf(SeverityNumber >= 17) AS ErrorLogCount,
          min(TimestampTime) AS FirstSeen,
          max(TimestampTime) AS LastSeen,
          toUInt64(0) AS ClassifiedRequestCount,
          toUInt64(0) AS WebRequestCount,
          toUInt64(0) AS MobileRequestCount,
          ${LOG_USER_NAME_STATE_SQL} AS UserName,
          ${LOG_USER_EMAIL_STATE_SQL} AS UserEmail,
          ${LOG_USER_NAME_AT_SQL} AS UserNameAt,
          ${LOG_USER_EMAIL_AT_SQL} AS UserEmailAt
        FROM logs
        WHERE ${LOG_USER_ID_SQL} != ''
        GROUP BY OrgId, ServiceNamespace, UserId, Hour, ServiceName
      `,
		}),
	],
})

// Cascades from `user_activity_hourly`, so spans and logs are rolled up once and the daily table
// adds nothing to their ingest. Read by `userActivityDaysQuery` (the user page's calendar).
export const userActivityDailyMv = defineMaterializedView("user_activity_daily_mv", {
	description:
		"Rolls user_activity_hourly up to UTC days per user, service and service.namespace: request, failed request, error span and log counts and distinct sessions.",
	datasource: userActivityDaily,
	// Tinybird refuses `alter` on a view's first deploy. Once it exists, set `deploymentMethod: "alter"`
	// before changing it: it is a 365-day rollup over the 90-day hourly table, so a rebuild drops days 91-365.
	nodes: [
		node({
			name: "user_activity_daily_mv_node",
			sql: `
        SELECT
          OrgId,
          ServiceNamespace,
          UserId,
          toStartOfDay(Hour) AS Day,
          ServiceName,
          sum(RequestCount) AS RequestCount,
          sum(FailedRequestCount) AS FailedRequestCount,
          sum(ErrorSpanCount) AS ErrorSpanCount,
          sum(LogCount) AS LogCount,
          sum(ErrorLogCount) AS ErrorLogCount,
          uniqIfMergeState(SessionIds) AS SessionIds
        FROM user_activity_hourly
        GROUP BY OrgId, ServiceNamespace, UserId, Day, ServiceName
      `,
		}),
	],
})

/** A month's first UTC day, and the bit of `user_active_days.Days` a UTC day sets in it. */
const monthOf = (day: string): string => `toDateTime(toStartOfMonth(${day}), 'UTC')`
const dayBitOf = (day: string): string => `groupBitOr(bitShiftLeft(toUInt32(1), toDayOfMonth(${day}) - 1))`
const USER_BUCKET_SQL = `toUInt16(cityHash64(UserId) % ${USER_ACTIVE_DAYS_BUCKETS})`

// Cascades from `user_activity_daily`, so spans and logs are rolled up once. Read by the Users page's
// Analytics tab (`user-analytics.ts`). `groupBitOr` makes a day written twice the same day.
export const userActiveDaysTelemetryMv = defineMaterializedView("user_active_days_telemetry_mv", {
	description:
		"Folds user_activity_daily into user_active_days: the UTC days a user sent spans or logs on, as one bitmask per month, service and service.namespace.",
	datasource: userActiveDays,
	nodes: [
		node({
			name: "user_active_days_telemetry_mv_node",
			sql: `
        SELECT
          OrgId,
          '${USER_ACTIVE_DAYS_ORIGINS.telemetry}' AS Origin,
          ServiceNamespace,
          ServiceName,
          ${monthOf("toDate(Day, 'UTC')")} AS Month,
          ${USER_BUCKET_SQL} AS Bucket,
          UserId,
          ${dayBitOf("toDate(Day, 'UTC')")} AS Days
        FROM user_activity_daily
        WHERE UserId != ''
        GROUP BY OrgId, Origin, ServiceNamespace, ServiceName, Month, Bucket, UserId
      `,
		}),
	],
})

// The events half: an event names a service and no namespace, and a browser event names neither.
export const userActiveDaysEventsMv = defineMaterializedView("user_active_days_events_mv", {
	description:
		"Folds product_events into user_active_days: the UTC days a user sent a product event on, as one bitmask per month and service.",
	datasource: userActiveDays,
	nodes: [
		node({
			name: "user_active_days_events_mv_node",
			sql: `
        SELECT
          OrgId,
          '${USER_ACTIVE_DAYS_ORIGINS.events}' AS Origin,
          '' AS ServiceNamespace,
          ServiceName,
          ${monthOf("toDate(Timestamp, 'UTC')")} AS Month,
          ${USER_BUCKET_SQL} AS Bucket,
          UserId,
          ${dayBitOf("toDate(Timestamp, 'UTC')")} AS Days
        FROM product_events
        WHERE UserId != ''
        GROUP BY OrgId, Origin, ServiceNamespace, ServiceName, Month, Bucket, UserId
      `,
		}),
	],
})

/** Populates `ci_runs` with the root span of each CI trace: one row per workflow run attempt. */
export const ciRunsMv = defineMaterializedView("ci_runs_mv", {
	description:
		"Populates ci_runs with the root span of every github-actions trace, pre-extracting repository, workflow, result, branch, revision and pull request.",
	datasource: ciRuns,
	nodes: [
		node({
			name: "ci_runs_mv_node",
			sql: `
        SELECT
          OrgId,
          Timestamp,
          TraceId,
          SpanId,
          ResourceAttributes['vcs.owner.name'] AS Owner,
          ResourceAttributes['vcs.repository.name'] AS Repository,
          SpanAttributes['cicd.pipeline.name'] AS Pipeline,
          SpanAttributes['cicd.pipeline.run.id'] AS RunId,
          toUInt64OrZero(SpanAttributes['maple.cicd.run_number']) AS RunNumber,
          toUInt16OrZero(SpanAttributes['maple.cicd.run_attempt']) AS Attempt,
          SpanAttributes['cicd.pipeline.result'] AS Result,
          Duration,
          SpanAttributes['cicd.pipeline.run.url.full'] AS Url,
          SpanAttributes['vcs.ref.head.name'] AS Branch,
          SpanAttributes['vcs.ref.head.revision'] AS Revision,
          SpanAttributes['maple.cicd.trigger_event'] AS TriggerEvent,
          SpanAttributes['maple.cicd.actor'] AS Actor,
          toUInt32OrZero(SpanAttributes['vcs.change.id']) AS PullRequest,
          SpanAttributes['maple.cicd.workflow_path'] AS WorkflowPath
        FROM traces
        WHERE ServiceName = '${CI_SERVICE_NAME}'
          AND ParentSpanId = ''
      `,
		}),
	],
})

/** Populates `ci_jobs` with each run's jobs: children that name a task but not a step. */
export const ciJobsMv = defineMaterializedView("ci_jobs_mv", {
	description:
		"Populates ci_jobs with the job spans of every github-actions trace, pre-extracting workflow, job, result, queue time, runner and failure reason.",
	datasource: ciJobs,
	nodes: [
		node({
			name: "ci_jobs_mv_node",
			sql: `
        SELECT
          OrgId,
          Timestamp,
          TraceId,
          SpanId,
          ResourceAttributes['vcs.owner.name'] AS Owner,
          ResourceAttributes['vcs.repository.name'] AS Repository,
          SpanAttributes['cicd.pipeline.name'] AS Pipeline,
          SpanAttributes['cicd.pipeline.run.id'] AS RunId,
          toUInt16OrZero(SpanAttributes['maple.cicd.run_attempt']) AS Attempt,
          SpanAttributes['cicd.pipeline.task.name'] AS Job,
          SpanAttributes['cicd.pipeline.task.run.result'] AS Result,
          StatusCode,
          Duration,
          toUInt32OrZero(SpanAttributes['maple.cicd.queue_duration_ms']) AS QueueMs,
          SpanAttributes['cicd.pipeline.task.run.url.full'] AS Url,
          SpanAttributes['maple.cicd.failure.reason'] AS FailureReason,
          SpanAttributes['cicd.worker.name'] AS RunnerName,
          SpanAttributes['maple.cicd.runner_labels'] AS RunnerLabels
        FROM traces
        WHERE ServiceName = '${CI_SERVICE_NAME}'
          AND ParentSpanId != ''
          AND SpanAttributes['cicd.pipeline.task.name'] != ''
          AND SpanAttributes['maple.cicd.step.number'] = ''
      `,
		}),
	],
})

export const traceListMvMv = defineMaterializedView("trace_list_mv_mv", {
	description:
		"Populates trace_list_mv from root spans with pre-extracted HTTP attributes and normalized span names.",
	datasource: traceListMv,
	nodes: [
		node({
			name: "trace_list_mv_node",
			sql: `
        SELECT
          OrgId,
          TraceId,
          toDateTime(Timestamp) AS Timestamp,
          ServiceName,
          if(
            (SpanName LIKE 'http.server %' OR SpanName IN ('GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'))
            AND (SpanAttributes['http.route'] != '' OR SpanAttributes['url.path'] != ''),
            concat(
              if(SpanName LIKE 'http.server %', replaceOne(SpanName, 'http.server ', ''), SpanName),
              ' ',
              if(SpanAttributes['http.route'] != '', SpanAttributes['http.route'], SpanAttributes['url.path'])
            ),
            SpanName
          ) AS SpanName,
          SpanKind,
          Duration,
          StatusCode,
          if(SpanAttributes['http.method'] != '', SpanAttributes['http.method'], SpanAttributes['http.request.method']) AS HttpMethod,
          if(SpanAttributes['http.route'] != '', SpanAttributes['http.route'], if(SpanAttributes['url.path'] != '', SpanAttributes['url.path'], SpanAttributes['http.target'])) AS HttpRoute,
          ${HTTP_STATUS_CODE_SQL} AS HttpStatusCode,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          toUInt8(
            StatusCode = 'Error'
            OR (SpanAttributes['http.status_code'] != '' AND toUInt16OrZero(SpanAttributes['http.status_code']) >= 500)
            OR (SpanAttributes['http.response.status_code'] != '' AND toUInt16OrZero(SpanAttributes['http.response.status_code']) >= 500)
          ) AS HasError,
          TraceState,
          ResourceAttributes['service.namespace'] AS ServiceNamespace,
          RetentionDays
        FROM traces
        WHERE ParentSpanId = ''
      `,
		}),
	],
})

/** Cascaded off `trace_list_mv`, so it groups by the values the trace list filters on. */
export const traceFacetsHourlyMv = defineMaterializedView("trace_facets_hourly_mv", {
	description:
		"Rolls trace_list_mv up hourly by the traces sidebar facet dimensions, with root-span counts and duration state.",
	datasource: traceFacetsHourly,
	nodes: [
		node({
			name: "trace_facets_hourly_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(Timestamp) AS Hour,
          ServiceName,
          SpanName,
          HttpMethod,
          HttpStatusCode,
          DeploymentEnv,
          ServiceNamespace,
          HasError,
          count() AS TraceCount,
          min(Duration) AS DurationMin,
          max(Duration) AS DurationMax,
          quantilesTDigestState(0.5, 0.95)(Duration) AS DurationQuantiles,
          RetentionDays
        FROM trace_list_mv
        GROUP BY OrgId, Hour, ServiceName, SpanName, HttpMethod, HttpStatusCode, DeploymentEnv, ServiceNamespace, HasError, RetentionDays
      `,
		}),
	],
})

export const traceSpanAttributeKeysMv = defineMaterializedView("trace_span_attribute_keys_mv", {
	description: "Aggregates span attribute keys from traces hourly.",
	datasource: attributeKeysHourly,
	nodes: [
		node({
			name: "trace_span_attribute_keys_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          arrayJoin(mapKeys(SpanAttributes)) AS AttributeKey,
          'span' AS AttributeScope,
          count() AS UsageCount
        FROM traces
        WHERE SpanAttributes != map()
        GROUP BY OrgId, Hour, AttributeKey, AttributeScope
      `,
		}),
	],
})

export const traceResourceAttributeKeysMv = defineMaterializedView("trace_resource_attribute_keys_mv", {
	description: "Aggregates resource attribute keys from traces hourly.",
	datasource: attributeKeysHourly,
	nodes: [
		node({
			name: "trace_resource_attribute_keys_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          arrayJoin(mapKeys(ResourceAttributes)) AS AttributeKey,
          'resource' AS AttributeScope,
          count() AS UsageCount
        FROM traces
        WHERE ResourceAttributes != map()
        GROUP BY OrgId, Hour, AttributeKey, AttributeScope
      `,
		}),
	],
})

export const logAttributeKeysMv = defineMaterializedView("log_attribute_keys_mv", {
	description: "Aggregates log attribute keys from logs hourly.",
	datasource: attributeKeysHourly,
	nodes: [
		node({
			name: "log_attribute_keys_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          arrayJoin(mapKeys(LogAttributes)) AS AttributeKey,
          'log' AS AttributeScope,
          count() AS UsageCount
        FROM logs
        WHERE LogAttributes != map()
        GROUP BY OrgId, Hour, AttributeKey, AttributeScope
      `,
		}),
	],
})

export const logResourceAttributeKeysMv = defineMaterializedView("log_resource_attribute_keys_mv", {
	description: "Aggregates resource attribute keys from logs hourly.",
	datasource: attributeKeysHourly,
	nodes: [
		node({
			name: "log_resource_attribute_keys_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          arrayJoin(mapKeys(ResourceAttributes)) AS AttributeKey,
          '${ATTRIBUTE_SCOPES.logResource}' AS AttributeScope,
          count() AS UsageCount
        FROM logs
        WHERE ResourceAttributes != map()
        GROUP BY OrgId, Hour, AttributeKey, AttributeScope
      `,
		}),
	],
})

// Datapoint attribute keys of one raw metric table, in `attribute_keys_hourly`'s column order. One
// view per table, all in the `metric` scope: label suggestions cover every metric type.
const metricAttributeKeysSql = (table: MetricAttributeTable) => `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          arrayJoin(mapKeys(Attributes)) AS AttributeKey,
          '${ATTRIBUTE_SCOPES.metric}' AS AttributeScope,
          count() AS UsageCount
        FROM ${table}
        WHERE Attributes != map()
        GROUP BY OrgId, Hour, AttributeKey, AttributeScope
      `

type MetricAttributeTable =
	| "metrics_sum"
	| "metrics_gauge"
	| "metrics_histogram"
	| "metrics_exponential_histogram"

export const metricAttributeKeysMv = defineMaterializedView("metric_attribute_keys_mv", {
	description: "Aggregates metric attribute keys from metrics_sum hourly.",
	datasource: attributeKeysHourly,
	nodes: [node({ name: "metric_attribute_keys_mv_node", sql: metricAttributeKeysSql("metrics_sum") })],
})

export const metricGaugeAttributeKeysMv = defineMaterializedView("metric_gauge_attribute_keys_mv", {
	description: "Aggregates metric attribute keys from metrics_gauge hourly.",
	datasource: attributeKeysHourly,
	nodes: [
		node({ name: "metric_gauge_attribute_keys_mv_node", sql: metricAttributeKeysSql("metrics_gauge") }),
	],
})

export const metricHistogramAttributeKeysMv = defineMaterializedView("metric_histogram_attribute_keys_mv", {
	description: "Aggregates metric attribute keys from metrics_histogram hourly.",
	datasource: attributeKeysHourly,
	nodes: [
		node({
			name: "metric_histogram_attribute_keys_mv_node",
			sql: metricAttributeKeysSql("metrics_histogram"),
		}),
	],
})

export const metricExpHistogramAttributeKeysMv = defineMaterializedView(
	"metric_exp_histogram_attribute_keys_mv",
	{
		description: "Aggregates metric attribute keys from metrics_exponential_histogram hourly.",
		datasource: attributeKeysHourly,
		nodes: [
			node({
				name: "metric_exp_histogram_attribute_keys_mv_node",
				sql: metricAttributeKeysSql("metrics_exponential_histogram"),
			}),
		],
	},
)

// One row per resource and 5 minutes that reported a point, in `metric_resources`' column order.
// A no-recorded-value point is no report, as in the raw `target_info` read (`targetInfoReports`).
const metricResourcesSql = (table: MetricAttributeTable) => `
        SELECT
          OrgId,
          toStartOfFiveMinutes(toDateTime(TimeUnix)) AS Bucket,
          ServiceName,
          Attributes['job'] AS Job,
          Attributes['instance'] AS Instance,
          ResourceAttributes,
          count() AS Samples,
          min(TimeUnix) AS FirstSeen,
          max(TimeUnix) AS LastSeen,
          now() AS FirstInsertedAt,
          RetentionDays
        FROM ${table}
        WHERE bitAnd(Flags, 1) = 0
        GROUP BY OrgId, Bucket, ServiceName, Job, Instance, ResourceAttributes, RetentionDays
      `

// These four deploy by `alter`: a rebuilt view would replay every raw metric table. Their first
// deploy (2026-12-17) had to go without it, since Tinybird refuses `alter` on a view's first deploy.
export const metricResourcesSumMv = defineMaterializedView("metric_resources_sum_mv", {
	description: "Rolls up the resources that report sum metrics per 5 minutes into metric_resources.",
	datasource: metricResources,
	deploymentMethod: "alter",
	nodes: [node({ name: "metric_resources_sum_mv_node", sql: metricResourcesSql("metrics_sum") })],
})

export const metricResourcesGaugeMv = defineMaterializedView("metric_resources_gauge_mv", {
	description: "Rolls up the resources that report gauge metrics per 5 minutes into metric_resources.",
	datasource: metricResources,
	deploymentMethod: "alter",
	nodes: [node({ name: "metric_resources_gauge_mv_node", sql: metricResourcesSql("metrics_gauge") })],
})

export const metricResourcesHistogramMv = defineMaterializedView("metric_resources_histogram_mv", {
	description: "Rolls up the resources that report histogram metrics per 5 minutes into metric_resources.",
	datasource: metricResources,
	deploymentMethod: "alter",
	nodes: [
		node({ name: "metric_resources_histogram_mv_node", sql: metricResourcesSql("metrics_histogram") }),
	],
})

export const metricResourcesExpHistogramMv = defineMaterializedView("metric_resources_exp_histogram_mv", {
	description:
		"Rolls up the resources that report exponential histogram metrics per 5 minutes into metric_resources.",
	datasource: metricResources,
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "metric_resources_exp_histogram_mv_node",
			sql: metricResourcesSql("metrics_exponential_histogram"),
		}),
	],
})

/**
 * Metric resource keys, folded from `metric_resources` and not from the raw tables: the rollup
 * already holds each resource once per insert, so this costs nothing per datapoint.
 */
export const metricResourceAttributeKeysMv = defineMaterializedView("metric_resource_attribute_keys_mv", {
	description: "Aggregates resource attribute keys of metrics hourly, from metric_resources.",
	datasource: attributeKeysHourly,
	nodes: [
		node({
			name: "metric_resource_attribute_keys_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(Bucket) AS Hour,
          arrayJoin(mapKeys(ResourceAttributes)) AS AttributeKey,
          '${ATTRIBUTE_SCOPES.metricResource}' AS AttributeScope,
          sum(Samples) AS UsageCount
        FROM metric_resources
        WHERE ResourceAttributes != map()
        GROUP BY OrgId, Hour, AttributeKey, AttributeScope
      `,
		}),
	],
})

// Metric catalog — one MV per raw metric table, all feeding `metric_catalog`.
// Each hourly-rolls up distinct metrics so the Metrics page discovery queries
// read the tiny catalog instead of scanning raw datapoints.

// `Temporalities` keeps every temporality an hour saw (`METRIC_TEMPORALITIES_SQL`): one hour of a
// metric that switched from cumulative to delta holds both.

export const metricCatalogSumMv = defineMaterializedView("metric_catalog_sum_mv", {
	description: "Hourly rollup of distinct sum metrics into metric_catalog.",
	datasource: metricCatalog,
	// Changed in place: a rebuild would replay the raw table into the catalog and drop older hours.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "metric_catalog_sum_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          'sum' AS MetricType,
          ServiceName,
          MetricName,
          anyLast(MetricDescription) AS MetricDescription,
          anyLast(MetricUnit) AS MetricUnit,
          anyLast(toUInt8(IsMonotonic)) AS IsMonotonic,
          count() AS DataPointCount,
          min(toDateTime(TimeUnix)) AS FirstSeen,
          max(toDateTime(TimeUnix)) AS LastSeen,
          ${METRIC_TEMPORALITIES_SQL} AS Temporalities
        FROM metrics_sum
        GROUP BY OrgId, Hour, MetricType, ServiceName, MetricName
      `,
		}),
	],
})

/**
 * Hourly per-series argMax(value) rollup of the span-metrics calls counter into
 * span_metrics_calls_hourly. Keyed per series-epoch so per-hour increase can be
 * derived as LastValue(hour) − LastValue(prev hour) at read time. The attribute
 * Maps are folded into cityHash64 fingerprints (fixed-width series identity).
 */
export const spanMetricsCallsHourlyMv = defineMaterializedView("span_metrics_calls_hourly_mv", {
	description:
		"Hourly per-series argMax(value) rollup of the span-metrics calls counter into span_metrics_calls_hourly.",
	datasource: spanMetricsCallsHourly,
	nodes: [
		node({
			name: "span_metrics_calls_hourly_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          ServiceName,
          MetricName,
          Attributes['span.kind'] AS SpanKind,
          cityHash64(mapKeys(Attributes), mapValues(Attributes)) AS AttrFingerprint,
          cityHash64(mapKeys(ResourceAttributes), mapValues(ResourceAttributes)) AS ResourceFingerprint,
          StartTimeUnix,
          argMaxState(Value, TimeUnix) AS LastValue
        FROM metrics_sum
        -- 'traces.span.metrics.calls' is the name the collector actually emits:
        -- spanmetricsconnector output is namespaced by the pipeline it is attached
        -- to. Without it this MV matched nothing and the target sat at 0 rows since
        -- it was created, while ~880k rows / 2 days of the real counter flowed past
        -- into metrics_sum and every read fell back to the raw window-function scan
        -- (~7s p95 -- see queries/metrics.ts). Keep this list in sync with
        -- SPAN_METRICS_CALLS_NAMES on the read side.
        WHERE MetricName IN ('span.metrics.calls', 'calls', 'traces.span.metrics.calls') AND IsMonotonic
        GROUP BY OrgId, Hour, ServiceName, MetricName, SpanKind, AttrFingerprint, ResourceFingerprint, StartTimeUnix
      `,
		}),
	],
})

/** Read by `metricsTimeseriesRateQuery` for whole-hour buckets of the span-metrics calls counter. */
export const spanCallsHourlyMv = defineMaterializedView("span_calls_hourly_mv", {
	description: "Rolls up the span-metrics calls counter hourly per series into span_calls_hourly.",
	datasource: spanCallsHourly,
	// Tinybird refuses `alter` on a view's first deploy. Once it exists, set `deploymentMethod: "alter"`
	// before changing it, so a change does not replay metrics_sum.
	nodes: [
		node({
			name: "span_calls_hourly_mv_node",
			sql: `
        SELECT
          OrgId,
          MetricName,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          ServiceName,
          ResourceAttributes['service.namespace'] AS ServiceNamespace,
          ${SPAN_CALLS_KEY_SQL.SpanKind} AS SpanKind,
          ${SPAN_CALLS_KEY_SQL.ScopeHash} AS ScopeHash,
          ${SPAN_CALLS_KEY_SQL.AttributesHash} AS AttributesHash,
          ${SPAN_CALLS_KEY_SQL.ResourceHash} AS ResourceHash,
          ${SPAN_CALLS_KEY_SQL.IsDelta} AS IsDelta,
          ${SPAN_CALLS_KEY_SQL.CounterStart} AS CounterStart,
          argMinState(Value, TimeUnix) AS FirstValue,
          argMaxState(Value, TimeUnix) AS LastValue,
          max(Value) AS Peak,
          sum(Value) AS Total,
          count() AS Samples,
          min(TimeUnix) AS FirstSeen,
          max(TimeUnix) AS LastSeen,
          RetentionDays
        FROM metrics_sum
        WHERE MetricName IN (${SPAN_CALLS_METRICS_SQL}) AND bitAnd(Flags, 1) = 0
        GROUP BY OrgId, MetricName, Hour, ServiceName, ServiceNamespace, SpanKind, ScopeHash, AttributesHash, ResourceHash, IsDelta, CounterStart, RetentionDays
      `,
		}),
	],
})

export const metricCatalogGaugeMv = defineMaterializedView("metric_catalog_gauge_mv", {
	description: "Hourly rollup of distinct gauge metrics into metric_catalog.",
	datasource: metricCatalog,
	// Changed in place: a rebuild would replay the raw table into the catalog and drop older hours.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "metric_catalog_gauge_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          'gauge' AS MetricType,
          ServiceName,
          MetricName,
          anyLast(MetricDescription) AS MetricDescription,
          anyLast(MetricUnit) AS MetricUnit,
          toUInt8(0) AS IsMonotonic,
          count() AS DataPointCount,
          min(toDateTime(TimeUnix)) AS FirstSeen,
          max(toDateTime(TimeUnix)) AS LastSeen,
          toUInt8(0) AS Temporalities
        FROM metrics_gauge
        GROUP BY OrgId, Hour, MetricType, ServiceName, MetricName
      `,
		}),
	],
})

// One row per AWS series and hour, in `aws_metrics_hourly`'s column order. The filter is the
// prefix every `AWS_INFRA_KINDS` metric carries, so no AWS infra read misses its rollup.
// Read by `awsInfraMetricsSQL`.
const awsMetricsHourlySql = (metricType: "sum" | "gauge") => `
        SELECT
          OrgId,
          '${metricType}' AS MetricType,
          MetricName,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          ServiceName,
          Attributes,
          ResourceAttributes['cloud.region'] AS CloudRegion,
          ResourceAttributes['cloud.account.id'] AS CloudAccountId,
          sum(Value) AS Total,
          count() AS Samples,
          max(Value) AS Peak,
          max(toDateTime(TimeUnix)) AS LastSeen
        FROM metrics_${metricType}
        WHERE startsWith(MetricName, '${AWS_METRIC_PREFIX}')
        GROUP BY OrgId, MetricType, MetricName, Hour, ServiceName, Attributes, CloudRegion, CloudAccountId
      `

export const awsMetricsHourlySumMv = defineMaterializedView("aws_metrics_hourly_sum_mv", {
	description:
		"Rolls up the AWS metric stream's aws.* sum points hourly per series into aws_metrics_hourly.",
	datasource: awsMetricsHourly,
	// Tinybird refuses `alter` on a view's first deploy. Once it exists, set `deploymentMethod: "alter"`
	// before changing it: the target is backfilled by hand (`BACKFILL skip`), so a rebuild empties it.
	nodes: [node({ name: "aws_metrics_hourly_sum_mv_node", sql: awsMetricsHourlySql("sum") })],
})

export const awsMetricsHourlyGaugeMv = defineMaterializedView("aws_metrics_hourly_gauge_mv", {
	description:
		"Rolls up the AWS metric stream's aws.* gauge points hourly per series into aws_metrics_hourly.",
	datasource: awsMetricsHourly,
	// Tinybird refuses `alter` on a view's first deploy. Once it exists, set `deploymentMethod: "alter"`
	// before changing it: the target is backfilled by hand (`BACKFILL skip`), so a rebuild empties it.
	nodes: [node({ name: "aws_metrics_hourly_gauge_mv_node", sql: awsMetricsHourlySql("gauge") })],
})

// One row per Google Cloud series and hour, in `gcp_metrics_hourly`'s column order. Read by the
// `gcpInfra*SQL` builders, whose every metric passes this filter.
const gcpMetricsHourlySql = (metricType: "sum" | "gauge") => `
        SELECT
          OrgId,
          '${metricType}' AS MetricType,
          MetricName,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          ServiceName,
          mapFilter((k, v) -> has([${Arr.join(
				Arr.map(GCP_ROLLUP_RESOURCE_KEYS, (key) => `'${key}'`),
				", ",
			)}], k), ResourceAttributes) AS Resource,
          Attributes,
          sum(Value) AS Total,
          count() AS Samples,
          uniqIfState(toDateTime(TimeUnix), Attributes['${GCP_DATABASE_ATTRIBUTE}'] != '') AS DatabaseMinutes,
          RetentionDays
        FROM metrics_${metricType}
        WHERE startsWith(MetricName, '${GCP_METRIC_PREFIX}') AND NOT startsWith(MetricName, '${GCP_STATEMENT_METRIC_PREFIX}')
        GROUP BY OrgId, MetricType, MetricName, Hour, ServiceName, Resource, Attributes, RetentionDays
      `

export const gcpMetricsHourlySumMv = defineMaterializedView("gcp_metrics_hourly_sum_mv", {
	description:
		"Rolls up the Google Cloud poller's gcp.* sum points hourly per series into gcp_metrics_hourly.",
	datasource: gcpMetricsHourly,
	// Tinybird refuses `alter` on a view's first deploy. Once it exists, set `deploymentMethod: "alter"`
	// before changing it, so a change does not replay the raw metric tables.
	nodes: [node({ name: "gcp_metrics_hourly_sum_mv_node", sql: gcpMetricsHourlySql("sum") })],
})

export const gcpMetricsHourlyGaugeMv = defineMaterializedView("gcp_metrics_hourly_gauge_mv", {
	description:
		"Rolls up the Google Cloud poller's gcp.* gauge points hourly per series into gcp_metrics_hourly.",
	datasource: gcpMetricsHourly,
	// As `gcp_metrics_hourly_sum_mv`.
	nodes: [node({ name: "gcp_metrics_hourly_gauge_mv_node", sql: gcpMetricsHourlySql("gauge") })],
})

// One row per infra series and hour, in `infra_metrics_hourly`'s column order. The infra pages read
// whole hours from it; `INFRA_ROLLUP_METRICS` is the filter every routed read is tested against.
const infraMetricsHourlySql = (metricType: "sum" | "gauge") => `
        SELECT
          OrgId,
          '${metricType}' AS MetricType,
          MetricName,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          mapFilter((k, v) -> has([${INFRA_ROLLUP_RESOURCE_KEYS_SQL}], k), ResourceAttributes) AS Resource,
          mapFilter((k, v) -> has([${INFRA_ROLLUP_POINT_KEYS_SQL}], k), Attributes) AS Point,
          sum(Value) AS Total,
          count() AS Samples,
          max(Value) AS Peak,
          min(Value) AS Floor,
          sumIf(Value, Value > 0) AS PositiveTotal,
          countIf(Value > 0) AS PositiveSamples,
          min(if(Value > 0, Value, inf)) AS PositiveFloor,
          min(TimeUnix) AS FirstSeen,
          max(TimeUnix) AS LastSeen,
          argMinState(Value, TimeUnix) AS Earliest,
          argMaxState(Value, TimeUnix) AS Latest,
          argMaxState(TimeUnix, Value * 4294967296 - toUnixTimestamp(TimeUnix)) AS PeakAt,
          RetentionDays
        FROM metrics_${metricType}
        WHERE MetricName IN (${INFRA_ROLLUP_METRICS_SQL})
        GROUP BY OrgId, MetricType, MetricName, Hour, Resource, Point, RetentionDays
      `

export const infraMetricsHourlySumMv = defineMaterializedView("infra_metrics_hourly_sum_mv", {
	description: "Rolls up the infra pages' sum metrics hourly per series into infra_metrics_hourly.",
	datasource: infraMetricsHourly,
	// Altered in place: the target was backfilled by hand, so a rebuild would empty it.
	deploymentMethod: "alter",
	nodes: [node({ name: "infra_metrics_hourly_sum_mv_node", sql: infraMetricsHourlySql("sum") })],
})

export const infraMetricsHourlyGaugeMv = defineMaterializedView("infra_metrics_hourly_gauge_mv", {
	description: "Rolls up the infra pages' gauge metrics hourly per series into infra_metrics_hourly.",
	datasource: infraMetricsHourly,
	// Altered in place: the target was backfilled by hand, so a rebuild would empty it.
	deploymentMethod: "alter",
	nodes: [node({ name: "infra_metrics_hourly_gauge_mv_node", sql: infraMetricsHourlySql("gauge") })],
})

export const metricCatalogHistogramMv = defineMaterializedView("metric_catalog_histogram_mv", {
	description: "Hourly rollup of distinct histogram metrics into metric_catalog.",
	datasource: metricCatalog,
	// Changed in place: a rebuild would replay the raw table into the catalog and drop older hours.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "metric_catalog_histogram_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          'histogram' AS MetricType,
          ServiceName,
          MetricName,
          anyLast(MetricDescription) AS MetricDescription,
          anyLast(MetricUnit) AS MetricUnit,
          toUInt8(0) AS IsMonotonic,
          count() AS DataPointCount,
          min(toDateTime(TimeUnix)) AS FirstSeen,
          max(toDateTime(TimeUnix)) AS LastSeen,
          ${METRIC_TEMPORALITIES_SQL} AS Temporalities
        FROM metrics_histogram
        GROUP BY OrgId, Hour, MetricType, ServiceName, MetricName
      `,
		}),
	],
})

export const metricCatalogExpHistogramMv = defineMaterializedView("metric_catalog_exp_histogram_mv", {
	description: "Hourly rollup of distinct exponential histogram metrics into metric_catalog.",
	datasource: metricCatalog,
	// Changed in place: a rebuild would replay the raw table into the catalog and drop older hours.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "metric_catalog_exp_histogram_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          'exponential_histogram' AS MetricType,
          ServiceName,
          MetricName,
          anyLast(MetricDescription) AS MetricDescription,
          anyLast(MetricUnit) AS MetricUnit,
          toUInt8(0) AS IsMonotonic,
          count() AS DataPointCount,
          min(toDateTime(TimeUnix)) AS FirstSeen,
          max(toDateTime(TimeUnix)) AS LastSeen,
          ${METRIC_TEMPORALITIES_SQL} AS Temporalities
        FROM metrics_exponential_histogram
        GROUP BY OrgId, Hour, MetricType, ServiceName, MetricName
      `,
		}),
	],
})

/**
 * Cardinality bound shared by every `attribute_values_hourly` materialization.
 *
 * That table is an AUTOCOMPLETE INDEX — it exists so the filter builder can
 * suggest values for a key. It is read a couple of hundred times a week. With
 * `AttributeValue != ''` as its only filter it had grown to 1.59 billion rows /
 * 12.3 GB, because `ARRAY JOIN` over an attribute map turns every distinct value
 * into its own row per (org, key, hour).
 *
 * The three rules below were chosen against what was actually in the table, not
 * from intuition — measured over a 6h slice:
 *
 *   - NUMERIC MEASUREMENTS dominated: `idle_ns` (4.9M rows) and `busy_ns` (1.7M)
 *     alone were ~70% of it, with `http.request.body.size` and the
 *     `maple.ingest.*_bytes` counters behind them. Nobody picks
 *     `idle_ns = 486123904` from a dropdown. Digits-only values longer than four
 *     characters are dropped; the threshold deliberately spares HTTP status
 *     codes and ports, which are low-cardinality and genuinely pickable.
 *   - LONG VALUES: `db.query.text` averaged 864 characters, `body` 334,
 *     `http.response.header.report-to` 241, `url.full` 146. Useless as
 *     suggestions and the bulk of the bytes.
 *   - UNBOUNDED IDENTIFIERS: ids and captured HTTP headers (`cf-ray`,
 *     `x-request-id`, `traceparent`, `date`) are unique per request by
 *     definition. Matched by shape rather than by an exact key list so this
 *     generalizes past whichever keys one customer happens to emit.
 *
 * This narrows VALUE suggestions only. `attribute_keys_hourly` is untouched, so
 * every key stays discoverable and filterable — you just do not get a dropdown
 * of values for a nanosecond counter.
 *
 * Regexes use `[.]` rather than an escaped dot to keep the emitted SQL free of
 * backslash escaping across the TS template → DDL → chDB path.
 */
const attributeValueCardinalityBound = `WHERE AttributeValue != ''
          AND length(AttributeValue) <= 128
          AND NOT (length(AttributeValue) > 4 AND match(AttributeValue, '^[0-9]+([.][0-9]+)?$'))
          AND NOT match(AttributeKey, '(_id|[.]id|Id|_ns)$')
          AND AttributeKey NOT LIKE 'http.request.header.%'
          AND AttributeKey NOT LIKE 'http.response.header.%'`

// The bound of the `log_resource` and `metric_resource` scopes: `PER_INSTANCE_RESOURCE_KEYS` are
// left out too. The trace-fed `resource` scope predates the rule and keeps the shared bound.
const signalResourceValueBound = `${attributeValueCardinalityBound}
          AND NOT match(AttributeKey, '[.](${Arr.join(PER_INSTANCE_RESOURCE_KEYS.lastSegments, "|")})$')
          AND AttributeKey NOT IN (${Arr.join(
				Arr.map(PER_INSTANCE_RESOURCE_KEYS.names, (name) => `'${name}'`),
				", ",
			)})`

export const logAttributeValuesMv = defineMaterializedView("log_attribute_values_mv", {
	description: "Aggregates log attribute values from logs hourly.",
	datasource: attributeValuesHourly,
	nodes: [
		node({
			name: "log_attribute_values_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          AttributeKey,
          AttributeValue,
          'log' AS AttributeScope,
          count() AS UsageCount
        FROM logs
        ARRAY JOIN
          mapKeys(LogAttributes) AS AttributeKey,
          mapValues(LogAttributes) AS AttributeValue
        ${attributeValueCardinalityBound}
        GROUP BY OrgId, Hour, AttributeKey, AttributeValue, AttributeScope
      `,
		}),
	],
})

export const logResourceAttributeValuesMv = defineMaterializedView("log_resource_attribute_values_mv", {
	description: "Aggregates resource attribute values from logs hourly.",
	datasource: attributeValuesHourly,
	nodes: [
		node({
			name: "log_resource_attribute_values_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          AttributeKey,
          AttributeValue,
          '${ATTRIBUTE_SCOPES.logResource}' AS AttributeScope,
          count() AS UsageCount
        FROM logs
        ARRAY JOIN
          mapKeys(ResourceAttributes) AS AttributeKey,
          mapValues(ResourceAttributes) AS AttributeValue
        ${signalResourceValueBound}
        GROUP BY OrgId, Hour, AttributeKey, AttributeValue, AttributeScope
      `,
		}),
	],
})

// Datapoint attribute values of one raw metric table, the twin of `metricAttributeKeysSql`.
const metricAttributeValuesSql = (table: MetricAttributeTable) => `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(TimeUnix)) AS Hour,
          AttributeKey,
          AttributeValue,
          '${ATTRIBUTE_SCOPES.metric}' AS AttributeScope,
          count() AS UsageCount
        FROM ${table}
        ARRAY JOIN
          mapKeys(Attributes) AS AttributeKey,
          mapValues(Attributes) AS AttributeValue
        ${attributeValueCardinalityBound}
        GROUP BY OrgId, Hour, AttributeKey, AttributeValue, AttributeScope
      `

export const metricAttributeValuesMv = defineMaterializedView("metric_attribute_values_mv", {
	description: "Aggregates metric attribute values from metrics_sum hourly.",
	datasource: attributeValuesHourly,
	nodes: [node({ name: "metric_attribute_values_mv_node", sql: metricAttributeValuesSql("metrics_sum") })],
})

export const metricGaugeAttributeValuesMv = defineMaterializedView("metric_gauge_attribute_values_mv", {
	description: "Aggregates metric attribute values from metrics_gauge hourly.",
	datasource: attributeValuesHourly,
	nodes: [
		node({
			name: "metric_gauge_attribute_values_mv_node",
			sql: metricAttributeValuesSql("metrics_gauge"),
		}),
	],
})

export const metricHistogramAttributeValuesMv = defineMaterializedView(
	"metric_histogram_attribute_values_mv",
	{
		description: "Aggregates metric attribute values from metrics_histogram hourly.",
		datasource: attributeValuesHourly,
		nodes: [
			node({
				name: "metric_histogram_attribute_values_mv_node",
				sql: metricAttributeValuesSql("metrics_histogram"),
			}),
		],
	},
)

export const metricExpHistogramAttributeValuesMv = defineMaterializedView(
	"metric_exp_histogram_attribute_values_mv",
	{
		description: "Aggregates metric attribute values from metrics_exponential_histogram hourly.",
		datasource: attributeValuesHourly,
		nodes: [
			node({
				name: "metric_exp_histogram_attribute_values_mv_node",
				sql: metricAttributeValuesSql("metrics_exponential_histogram"),
			}),
		],
	},
)

/** Metric resource values, folded from `metric_resources` like `metricResourceAttributeKeysMv`. */
export const metricResourceAttributeValuesMv = defineMaterializedView("metric_resource_attribute_values_mv", {
	description: "Aggregates resource attribute values of metrics hourly, from metric_resources.",
	datasource: attributeValuesHourly,
	nodes: [
		node({
			name: "metric_resource_attribute_values_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(Bucket) AS Hour,
          AttributeKey,
          AttributeValue,
          '${ATTRIBUTE_SCOPES.metricResource}' AS AttributeScope,
          sum(Samples) AS UsageCount
        FROM metric_resources
        ARRAY JOIN
          mapKeys(ResourceAttributes) AS AttributeKey,
          mapValues(ResourceAttributes) AS AttributeValue
        ${signalResourceValueBound}
        GROUP BY OrgId, Hour, AttributeKey, AttributeValue, AttributeScope
      `,
		}),
	],
})

export const traceSpanAttributeValuesMv = defineMaterializedView("trace_span_attribute_values_mv", {
	description: "Aggregates span attribute values from traces hourly.",
	datasource: attributeValuesHourly,
	nodes: [
		node({
			name: "trace_span_attribute_values_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          AttributeKey,
          AttributeValue,
          'span' AS AttributeScope,
          count() AS UsageCount
        FROM traces
        ARRAY JOIN
          mapKeys(SpanAttributes) AS AttributeKey,
          mapValues(SpanAttributes) AS AttributeValue
        ${attributeValueCardinalityBound}
        GROUP BY OrgId, Hour, AttributeKey, AttributeValue, AttributeScope
      `,
		}),
	],
})

export const traceResourceAttributeValuesMv = defineMaterializedView("trace_resource_attribute_values_mv", {
	description: "Aggregates resource attribute values from traces hourly.",
	datasource: attributeValuesHourly,
	nodes: [
		node({
			name: "trace_resource_attribute_values_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          AttributeKey,
          AttributeValue,
          'resource' AS AttributeScope,
          count() AS UsageCount
        FROM traces
        ARRAY JOIN
          mapKeys(ResourceAttributes) AS AttributeKey,
          mapValues(ResourceAttributes) AS AttributeValue
        ${attributeValueCardinalityBound}
        GROUP BY OrgId, Hour, AttributeKey, AttributeValue, AttributeScope
      `,
		}),
	],
})

/**
 * Populates traces_aggregates_hourly with sample-weighted -State aggregates.
 * One row per (OrgId, Hour, ServiceName, SpanName, SpanKind, StatusCode,
 * IsEntryPoint, DeploymentEnv) tuple. The query layer routes timeseries +
 * breakdown queries here when filters/groupBy align.
 *
 * Cardinality note: SpanName is in the sort key. If any tenant emits high-
 * cardinality span names (per-request data instead of templated routes),
 * the row count grows quickly. See the cardinality pre-flight in docs/persistence.md.
 */
export const tracesAggregatesHourlyMv = defineMaterializedView("traces_aggregates_hourly_mv", {
	description:
		"Pre-aggregates spans hourly with sample-weighted state columns (count, duration sum, t-digest quantiles, error count). Sample-correct from day one via SampleRate materialized column on traces.",
	datasource: tracesAggregatesHourly,
	nodes: [
		node({
			name: "traces_aggregates_hourly_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          ServiceName,
          SpanName,
          SpanKind,
          StatusCode,
          IsEntryPoint,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          sum(SampleRate) AS WeightedCount,
          sum(toFloat64(Duration) * SampleRate) AS WeightedDurationSum,
          sumIf(SampleRate, StatusCode = 'Error') AS WeightedErrorCount,
          quantilesTDigestWeightedState(0.5, 0.95, 0.99)(Duration, toUInt32(SampleRate)) AS DurationQuantiles,
          min(Duration) AS DurationMin,
          max(Duration) AS DurationMax
        FROM traces
        GROUP BY OrgId, Hour, ServiceName, SpanName, SpanKind, StatusCode, IsEntryPoint, DeploymentEnv
      `,
		}),
	],
})

/**
 * Precomputes the operation display name and minute-grain aggregates used by
 * the service detail page. All spans are included: internal operations are a
 * deliberate part of the ranking, matching the previous raw query.
 */
export const serviceOperationsMinutelyMv = defineMaterializedView("service_operations_minutely_mv", {
	description:
		"Pre-aggregates every span by service operation and minute with normalized HTTP names, exact/estimated counts, errors, duration sum, and unweighted t-digest state.",
	datasource: serviceOperationsMinutely,
	// Migration 0023 adds three counter columns to the target. Without this,
	// Tinybird treats a changed MV node as a reason to REBUILD the target by
	// replaying its source — and the source here is `traces`, which keeps 30 days
	// against this rollup's 90. The deploy warns and then drops eight months of
	// history that cannot be reconstructed. `alter` applies the column addition
	// with no data movement at promotion, which is what an additive change
	// actually needs, and is also why these rollups need no FORWARD_QUERY (a
	// leftover one makes every later deploy fail — see the note in datasources).
	// Migration 0048's six HTTP measures rely on the same directive.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "service_operations_minutely_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfMinute(toDateTime(Timestamp)) AS Minute,
          ServiceName,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          ${NORMALIZED_SPAN_NAME_SQL} AS SpanName,
          count() AS SpanCount,
          sum(SampleRate) AS EstimatedSpanCount,
          countIf(StatusCode = 'Error') AS ErrorCount,
          sumIf(SampleRate, StatusCode = 'Error') AS EstimatedErrorCount,
          sum(toFloat64(Duration)) AS DurationSum,
          quantilesTDigestState(0.5, 0.95)(Duration) AS DurationQuantiles,
          count() AS ClassifiedSpanCount,
          countIf(SpanKind IN ('Server', 'Consumer')) AS ServerSpanCount,
          countIf(SpanAttributes['http.route'] != '') AS RoutedSpanCount,
          ${HTTP.HttpClassifiedSpanCount} AS HttpClassifiedSpanCount,
          ${HTTP.HttpStatusCount} AS HttpStatusCount,
          ${HTTP.Http4xxCount} AS Http4xxCount,
          ${HTTP.Http5xxCount} AS Http5xxCount,
          ${HTTP.RequestBodyBytes} AS RequestBodyBytes,
          ${HTTP.RequestBodyCount} AS RequestBodyCount
        FROM traces
        GROUP BY OrgId, Minute, ServiceName, DeploymentEnv, SpanName
      `,
		}),
	],
})

/**
 * Cascading hourly rollup. It consumes the already-normalized minutely insert
 * stream, so HTTP route normalization happens once and the t-digest state is
 * merged rather than finalized and rebuilt.
 */
export const serviceOperationsHourlyMv = defineMaterializedView("service_operations_hourly_mv", {
	description: "Merges minutely service-operation aggregates into an hour-grain one-year rollup.",
	datasource: serviceOperationsHourly,
	// Same reason as the minutely view, one tier worse: this target keeps 365 days
	// and its source keeps 90, so a rebuild silently truncates the annual rollup
	// to a quarter.
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "service_operations_hourly_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(Minute) AS Hour,
          ServiceName,
          DeploymentEnv,
          SpanName,
          sum(SpanCount) AS SpanCount,
          sum(EstimatedSpanCount) AS EstimatedSpanCount,
          sum(ErrorCount) AS ErrorCount,
          sum(EstimatedErrorCount) AS EstimatedErrorCount,
          sum(DurationSum) AS DurationSum,
          quantilesTDigestMergeState(0.5, 0.95)(DurationQuantiles) AS DurationQuantiles,
          sum(ClassifiedSpanCount) AS ClassifiedSpanCount,
          sum(ServerSpanCount) AS ServerSpanCount,
          sum(RoutedSpanCount) AS RoutedSpanCount,
          sum(HttpClassifiedSpanCount) AS HttpClassifiedSpanCount,
          sum(HttpStatusCount) AS HttpStatusCount,
          sum(Http4xxCount) AS Http4xxCount,
          sum(Http5xxCount) AS Http5xxCount,
          sum(RequestBodyBytes) AS RequestBodyBytes,
          sum(RequestBodyCount) AS RequestBodyCount
        FROM service_operations_minutely
        GROUP BY OrgId, Hour, ServiceName, DeploymentEnv, SpanName
      `,
		}),
	],
})

/** Request body bytes as Int64 with -1 for none, so `argMax` keeps the slowest row either way. */
const SLOWEST_BODY_SIZE_SQL = `ifNull(toInt64(${REQUEST_BODY_SIZE_SQL}), -1)`

/**
 * Hourly HTTP endpoint detail off raw `traces`, for the service API tab. Reads Server
 * spans with a response status; the SpanName expression is the operations rollup's so
 * the two tables join on it.
 */
export const serviceEndpointDetailsHourlyMv = defineMaterializedView("service_endpoint_details_hourly_mv", {
	description:
		"Pre-aggregates HTTP server spans hourly per normalized endpoint, status code and error.type: counts, latency and body-size t-digests, top user agents and the slowest request.",
	datasource: serviceEndpointDetailsHourly,
	// The target keeps 90 days and `traces` 30, so a rebuild at promotion would cut it to a
	// month. `alter` keeps every later change in place (live in US and EU since 2026-10-24).
	deploymentMethod: "alter",
	nodes: [
		node({
			name: "service_endpoint_details_hourly_mv_node",
			sql: `
        SELECT
          OrgId,
          ServiceName,
          toStartOfHour(toDateTime(Timestamp)) AS Hour,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          ${NORMALIZED_SPAN_NAME_SQL} AS SpanName,
          ${HTTP_STATUS_CODE_SQL} AS HttpStatusCode,
          SpanAttributes['error.type'] AS ErrorType,
          count() AS SpanCount,
          sum(SampleRate) AS EstimatedSpanCount,
          quantilesTDigestState(0.5, 0.95, 0.99)(Duration) AS DurationQuantiles,
          quantilesTDigestIfState(0.5, 0.95, 0.99)(ifNull(${REQUEST_BODY_SIZE_SQL}, 0), ${REQUEST_BODY_SIZE_SQL} IS NOT NULL) AS BodySizeQuantiles,
          maxIf(ifNull(${REQUEST_BODY_SIZE_SQL}, 0), ${REQUEST_BODY_SIZE_SQL} IS NOT NULL) AS BodySizeMax,
          countIf(${REQUEST_BODY_SIZE_SQL} IS NOT NULL) AS BodyCount,
          approx_top_kState(10)(${USER_AGENT_SQL}) AS UserAgents,
          max(Duration) AS SlowestDuration,
          argMaxState(TraceId, Duration) AS SlowestTraceId,
          argMaxState(Timestamp, Duration) AS SlowestTimestamp,
          argMaxState(${SLOWEST_BODY_SIZE_SQL}, Duration) AS SlowestBodySize
        FROM traces
        WHERE ${HTTP_SERVER_SPAN_SQL}
          AND ${HTTP_STATUS_CODE_SQL} != ''
        GROUP BY OrgId, ServiceName, Hour, DeploymentEnv, SpanName, HttpStatusCode, ErrorType
      `,
		}),
	],
})

export const logsAggregatesHourlyMv = defineMaterializedView("logs_aggregates_hourly_mv", {
	description:
		"Pre-aggregates logs hourly by service × severity × deployment env. Drop-in for severity-distribution and log-volume queries.",
	datasource: logsAggregatesHourly,
	nodes: [
		node({
			name: "logs_aggregates_hourly_mv_node",
			sql: `
        SELECT
          OrgId,
          toStartOfHour(TimestampTime) AS Hour,
          ServiceName,
          SeverityText,
          ${DEPLOYMENT_ENV_SQL} AS DeploymentEnv,
          count() AS Count,
          sum(length(Body) + 200) AS SizeBytes,
          ResourceAttributes['service.namespace'] AS ServiceNamespace
        FROM logs
        GROUP BY OrgId, Hour, ServiceName, SeverityText, DeploymentEnv, ServiceNamespace
      `,
		}),
	],
})

/**
 * Populates the browser half of `product_events` — the product events fact table.
 *
 * A pure row-wise projection: filter to the two product-analytics event types,
 * pre-extract `domain(Url)`/`path(Url)`, re-sort by time in the target. No
 * aggregation, which is what makes this safe as a materialized view.
 *
 * That distinction is load-bearing, because the neighbouring table is not.
 * `session_replays` is a `ReplacingMergeTree(Version)` whose SDK writes a v1 row
 * at session start and a v2 row at session end. A materialized view fires per
 * *inserted block*, so it would see those as two independent sessions and
 * evaluate any per-session predicate against half a session — `PageViews <= 1`
 * against the v1 row (where `PageViews` is 0) would report every session as a
 * bounce, which is exactly the bug `webAnalyticsSummaryQuery`'s doc comment
 * records having shipped once already. `session_events` has no such hazard: it
 * is an append-only MergeTree with no dedup and no versioning, so per-block
 * firing is irrelevant here.
 *
 * `Type` is carried through as `Kind` rather than folded into `EventName`, so
 * the page-view predicate stays provably identical to the pre-rollup
 * `Type = 'navigation'` even if a customer calls `track('$pageview')`.
 *
 * `Source` is the literal `'browser'`: this view is the only writer of browser
 * rows, and the backfill deletes by it. Identity columns are copied through from
 * the SDK-stamped `session_events` row — never joined from `session_replays`,
 * whose v1/v2 rows may land after the event.
 *
 * Column order must match the `product_events` SCHEMA order — enforced by
 * `materialized-projection-order.test.ts`.
 */
export const productEventsMv = defineMaterializedView("product_events_mv", {
	description:
		"Populates product_events from session_events navigation and custom rows, with domain(Url)/path(Url) pre-extracted, the event name normalized and the SDK-stamped identity copied through.",
	datasource: productEvents,
	nodes: [
		node({
			name: "product_events_mv_node",
			sql: `
        SELECT
          OrgId,
          Timestamp,
          'browser' AS Source,
          SessionId,
          Seq,
          VisitorId,
          UserId,
          GroupId,
          Type AS Kind,
          if(Type = 'navigation', '$pageview', Message) AS EventName,
          domain(Url) AS Host,
          path(Url) AS PagePath,
          Url,
          '' AS ServiceName,
          Attributes,
          '' AS TraceId,
          '' AS SpanId,
          EventsRetentionDays AS RetentionDays
        FROM session_events
        WHERE Type IN ('navigation', 'custom')
      `,
		}),
	],
})

/**
 * Populates `product_events` from spans carrying `maple.product_event.name` —
 * the only feed that carries `TraceId`. The predicate is one map lookup per
 * incoming span (an MV sees the insert block, so no skip index helps). Column
 * order must match the `product_events` SCHEMA order, enforced by
 * `materialized-projection-order.test.ts`.
 */
export const productEventsTracesMv = defineMaterializedView("product_events_traces_mv", {
	description:
		"Populates product_events from spans carrying the maple.product_event.name attribute, projecting the span's identity, attributes (narrowed by maple.product_event.include, merged with maple.product_event.prop.*), service and TraceId/SpanId so the event links back to the trace that produced it.",
	datasource: productEvents,
	nodes: [
		node({
			name: "product_events_traces_mv_node",
			sql: `
        SELECT
          ${PRODUCT_EVENTS_TRACE_PROJECTION_SQL}
        FROM traces
        WHERE ${PRODUCT_EVENTS_TRACE_FILTER}
      `,
		}),
	],
})

/**
 * Populates `identity_links` from `session_replays` rows that carry both a
 * visitor and a user id.
 *
 * Per-block firing is harmless here for the same reason it is fatal for
 * per-session aggregates: this is a pure filter+project of one row, and the
 * target is a ReplacingMergeTree keyed on the pair, so seeing the v1 and v2 rows
 * of one session just re-inserts the same link.
 */
/**
 * Populates `identity_links` from server, mobile and trace product events that
 * carry both ids, so a backend or app that sends an anonymous id before sign-in
 * and a user id after stitches the same way a browser session does. Browser rows
 * are left to `identity_links_mv`, which sees them once per session rather than
 * once per event.
 */
export const identityLinksEventsMv = defineMaterializedView("identity_links_events_mv", {
	description:
		"Populates identity_links with every (VisitorId, UserId) pair on a server, mobile or trace product event.",
	datasource: identityLinks,
	nodes: [
		node({
			name: "identity_links_events_mv_node",
			sql: `
        SELECT
          OrgId,
          VisitorId,
          UserId,
          min(Timestamp) AS FirstSeen
        FROM product_events
        WHERE Source != 'browser' AND VisitorId != '' AND UserId != ''
        GROUP BY OrgId, VisitorId, UserId
      `,
		}),
	],
})

/**
 * The `person_properties` projection of property operations, one output row per
 * (Kind, Id, Key) in the insert block. `arrayJoin` names each operation's
 * `$<op>.<property>` key `OpKey`; `value` reads its value.
 * Expressions are repeated rather than aliased: `Kind` and `Key` would shadow
 * source columns in the GROUP BY.
 */
const personPropertyOpsSql = (args: {
	readonly source: string
	readonly arrayJoin: string
	readonly value: string
	readonly userId: string
	readonly groupId: string
	readonly where?: string
}): string => {
	const isGroup = `startsWith(OpKey, '$group_')`
	const kind = `if(${isGroup}, 'group', 'user')`
	const id = `if(${isGroup}, ${args.groupId}, ${args.userId})`
	const key = `substring(OpKey, position(OpKey, '.') + 1)`
	const op = (name: string) =>
		`replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = '${name}'`
	return `
        SELECT
          OrgId,
          ${kind} AS Kind,
          ${id} AS Id,
          ${key} AS Key,
          maxIf(Timestamp, ${op("set")}) AS SetAt,
          argMaxIfState(${args.value}, Timestamp, ${op("set")}) AS SetValue,
          if(countIf(${op("set_once")}) = 0, ${PERSON_PROPERTY_NEVER_SQL}, minIf(Timestamp, ${op("set_once")})) AS OnceAt,
          argMinIfState(${args.value}, Timestamp, ${op("set_once")}) AS OnceValue,
          maxIf(Timestamp, ${op("unset")}) AS UnsetAt,
          max(Timestamp) AS LastSeen
        FROM ${args.source}
        ARRAY JOIN ${args.arrayJoin}
        WHERE ${args.where === undefined ? "" : `${args.where} AND `}${id} != '' AND ${key} != ''
        GROUP BY OrgId, ${kind}, ${id}, ${key}
      `
}

/** Applies the `$<op>.<property>` keys on product events to `person_properties`. */
export const personPropertiesEventsMv = defineMaterializedView("person_properties_events_mv", {
	description:
		"Populates person_properties from the $set, $set_once and $unset (and $group_*) keys in product event attributes.",
	datasource: personProperties,
	nodes: [
		node({
			name: "person_properties_events_mv_node",
			sql: personPropertyOpsSql({
				source: "product_events",
				arrayJoin: `arrayFilter(k -> ${personPropertyAttributeKeySql("k")}, mapKeys(Attributes)) AS OpKey`,
				value: "Attributes[OpKey]",
				userId: "UserId",
				groupId: "GroupId",
				// Page views come in on a sessions-only key, and trace rows carry their span's
				// operations, which `person_properties_traces_mv` applies. Qualified: `Kind` is
				// also this view's own output alias.
				where: "product_events.Kind != 'navigation' AND Source != 'trace'",
			}),
		}),
	],
})

/**
 * Applies a product-event span's `maple.product_event.<op>.<property>` attributes
 * to `person_properties`, under the same predicate `product_events_traces_mv`
 * uses, so a span that is not an event sets nothing.
 */
export const personPropertiesTracesMv = defineMaterializedView("person_properties_traces_mv", {
	description:
		"Populates person_properties from the maple.product_event.set.*, set_once.*, unset.* (and group_*) attributes of product-event spans.",
	datasource: personProperties,
	nodes: [
		node({
			name: "person_properties_traces_mv_node",
			sql: personPropertyOpsSql({
				source: "traces",
				arrayJoin: `arrayMap(
          k -> concat('$', substring(k, ${Num.increment(PRODUCT_EVENT_ATTRIBUTE_NAMESPACE.length)})),
          arrayFilter(k -> ${personPropertySpanKeySql("k")}, mapKeys(SpanAttributes))
        ) AS OpKey`,
				value: `SpanAttributes[concat('${PRODUCT_EVENT_ATTRIBUTE_NAMESPACE}', substring(OpKey, 2))]`,
				userId: `SpanAttributes['${PRODUCT_EVENT_USER_ID_KEY}']`,
				groupId: `SpanAttributes['${PRODUCT_EVENT_GROUP_ID_KEY}']`,
				where: PRODUCT_EVENTS_TRACE_FILTER,
			}),
		}),
	],
})

/**
 * Applies browser `identify()` traits and the group's name to `person_properties`
 * as `set`s stamped with the session's start: every row of a session repeats the
 * identity it started with, so a later stamp would let a closing session overwrite
 * a backend `set` made during it. A trait set to `''` is stored as `''`.
 * `UserEmail` and `UserName` stay out: users' PII is kept 90 days
 * (`user_activity_hourly`), and this table keeps a year.
 */
export const personPropertiesTraitsMv = defineMaterializedView("person_properties_traits_mv", {
	description:
		"Populates person_properties from session_replays identity: UserTraits on the user, GroupName on the group.",
	datasource: personProperties,
	nodes: [
		node({
			name: "person_properties_traits_mv_node",
			sql: `
        SELECT
          OrgId,
          Trait.1 AS Kind,
          if(Trait.1 = 'group', GroupId, UserId) AS Id,
          Trait.2 AS Key,
          max(StartTime) AS SetAt,
          argMaxIfState(Trait.3, StartTime, toUInt8(1)) AS SetValue,
          ${PERSON_PROPERTY_NEVER_SQL} AS OnceAt,
          argMinIfState('', StartTime, toUInt8(0)) AS OnceValue,
          toDateTime64(0, 9, 'UTC') AS UnsetAt,
          max(ifNull(EndTime, StartTime)) AS LastSeen
        FROM session_replays
        ARRAY JOIN arrayConcat(
          arrayMap((k, v) -> ('user', k, v), mapKeys(UserTraits), mapValues(UserTraits)),
          [('group', 'name', GroupName)]
        ) AS Trait
        WHERE if(Trait.1 = 'group', GroupId, UserId) != '' AND Trait.2 != '' AND (Trait.1 = 'user' OR Trait.3 != '')
        GROUP BY OrgId, Trait.1, if(Trait.1 = 'group', GroupId, UserId), Trait.2
      `,
		}),
	],
})

export const identityLinksMv = defineMaterializedView("identity_links_mv", {
	description:
		"Populates identity_links with every (VisitorId, UserId) pair observed on a session_replays row.",
	datasource: identityLinks,
	nodes: [
		node({
			name: "identity_links_mv_node",
			sql: `
        SELECT
          OrgId,
          VisitorId,
          UserId,
          StartTime AS FirstSeen
        FROM session_replays
        WHERE VisitorId != '' AND UserId != ''
      `,
		}),
	],
})
