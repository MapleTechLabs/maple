// The local-store migration chain after v0 -> v1, one row per schema version.
// Append-only: a row's position and slug (its id), operations and journal keys are
// what an unfinished migration resumes against, so never edit a row that has shipped.
import {
	PRODUCT_EVENTS_BROWSER_BACKFILL,
	PRODUCT_EVENTS_SOURCE_FILTER,
	IDENTITY_LINKS_SOURCE_FILTER,
	PRODUCT_EVENTS_TRACE_BACKFILL,
	PRODUCT_EVENTS_TRACE_FILTER,
	errorRollupBackfill,
	serviceMapSpansTraceKeyRekey,
	tracesTraceKeyRekey,
} from "./backfills"
import {
	addColumns,
	addIndex,
	addSortingColumn,
	backfill,
	dropColumns,
	dropTables,
	dropViews,
	modifyTtl,
	stepSpecs,
	unchangedRowCount,
	type StepRow,
	type StepSpec,
} from "./step-executor"
import type { StateDispositionEntry } from "../local-store-migration-module"
import { Array as Arr } from "effect"

/** Rebuilds the facet rollup from every retained root span; the truncate makes a resumed step converge. */
const TRACE_FACETS_HOURLY_BACKFILL = [
	"TRUNCATE TABLE IF EXISTS trace_facets_hourly",
	"INSERT INTO trace_facets_hourly (OrgId, Hour, ServiceName, SpanName, HttpMethod, HttpStatusCode, DeploymentEnv, ServiceNamespace, HasError, TraceCount, DurationMin, DurationMax, DurationQuantiles) SELECT OrgId, toStartOfHour(Timestamp) AS Hour, ServiceName, SpanName, HttpMethod, HttpStatusCode, DeploymentEnv, ServiceNamespace, HasError, count() AS TraceCount, min(Duration) AS DurationMin, max(Duration) AS DurationMax, quantilesTDigestState(0.5, 0.95)(Duration) AS DurationQuantiles FROM trace_list_mv GROUP BY OrgId, Hour, ServiceName, SpanName, HttpMethod, HttpStatusCode, DeploymentEnv, ServiceNamespace, HasError",
] as const

/** Indexes every retained span; the truncate makes a resumed step converge. */
const TRACE_INDEX_BACKFILL = [
	"TRUNCATE TABLE IF EXISTS trace_index",
	"INSERT INTO trace_index (OrgId, TraceId, ServiceName, Bucket, MinTimestamp, MaxTimestamp) SELECT OrgId, TraceId, ServiceName, toStartOfFiveMinutes(Timestamp) AS Bucket, min(Timestamp) AS MinTimestamp, max(Timestamp) AS MaxTimestamp FROM traces GROUP BY OrgId, TraceId, ServiceName, Bucket",
] as const

/** v74: re-indexes every retained span with its measures, all counted; the truncate makes a resumed step converge. */
const TRACE_INDEX_SPAN_COUNT_BACKFILL = [
	"TRUNCATE TABLE IF EXISTS trace_index",
	"INSERT INTO trace_index (OrgId, TraceId, ServiceName, Bucket, MinTimestamp, MaxTimestamp, RetentionDays, SpanCount, HasRoot, AllSpansCounted) SELECT OrgId, TraceId, ServiceName, toStartOfFiveMinutes(Timestamp) AS Bucket, min(Timestamp) AS MinTimestamp, max(Timestamp) AS MaxTimestamp, RetentionDays, count() AS SpanCount, max(ParentSpanId = '') AS HasRoot, toUInt8(1) AS AllSpansCounted FROM traces GROUP BY OrgId, TraceId, ServiceName, Bucket, RetentionDays",
] as const

/** v74: one row per link of every retained span; the truncate makes a resumed step converge. */
const SPAN_LINKS_BACKFILL = [
	"TRUNCATE TABLE IF EXISTS span_links",
	"INSERT INTO span_links (OrgId, LinkedTraceId, LinkedSpanId, Timestamp, TraceId, SpanId, ServiceName, SpanName, SpanKind, RetentionDays) SELECT OrgId, tupleElement(Link, 1) AS LinkedTraceId, tupleElement(Link, 2) AS LinkedSpanId, Timestamp, TraceId, SpanId, ServiceName, SpanName, SpanKind, RetentionDays FROM traces ARRAY JOIN arraySlice(arrayZip(LinksTraceId, arrayResize(LinksSpanId, length(LinksTraceId))), 1, 128) AS Link WHERE notEmpty(LinksTraceId) AND tupleElement(Link, 1) != ''",
] as const

/** Existing rollup rows keep what the old view bodies wrote and age out with their TTL. */
const ERROR_RETENTION = {
	preservationInterval: "error retention horizon",
	sourceRetentionDays: 90,
	targetRetentionDays: 90,
} as const

/** v68 -> v69: the span projections that copy their span's RetentionDays (trace_index apart, it sorts by it), and the views that fill them and product_events. */
const RETENTION_STORAGE_SPAN_PROJECTIONS = [
	"service_map_spans",
	"service_map_children",
	"service_overview_spans",
	"trace_list_mv",
	"ai_trace_index",
	"ai_crawler_requests",
	"scanner_requests",
] as const
const RETENTION_STORAGE_VIEWS = [
	"service_map_spans_mv",
	"service_map_children_mv",
	"service_overview_spans_mv",
	"trace_list_mv_mv",
	"trace_index_mv",
	"ai_trace_index_mv",
	"ai_crawler_requests_mv",
	"scanner_requests_mv",
	"product_events_mv",
	"product_events_traces_mv",
	"trace_facets_hourly_mv",
] as const

/** trace_facets_hourly's dimensions: its primary key, and its sorting key before RetentionDays. */
const TRACE_FACETS_HOURLY_DIMENSIONS = [
	"OrgId",
	"Hour",
	"ServiceName",
	"SpanName",
	"HttpMethod",
	"HttpStatusCode",
	"DeploymentEnv",
	"ServiceNamespace",
	"HasError",
] as const

const TRACES_UNDER_REPLACED_VIEWS: StateDispositionEntry = {
	name: "traces",
	classification: "authoritative",
	disposition: "preserve-exact",
	guarantee:
		"The source of the replaced views is neither read nor rewritten; only the view definitions change.",
}

const ERROR_EVENTS_BY_TIME_FORWARD_ONLY: StateDispositionEntry = {
	name: "error_events_by_time",
	classification: "derived",
	disposition: "rebuild-within-retention-horizon",
	guarantee:
		"Same projection as error_events and treated identically: preserved rows, forward-only correction.",
	...ERROR_RETENTION,
}

const AI_TRACE_INDEX_SOURCE: StateDispositionEntry = {
	name: "traces",
	classification: "authoritative",
	disposition: "preserve-exact",
	guarantee:
		"The source of the replaced view is neither read nor rewritten; only the view definition and the index's column list change.",
}

/** New ai_trace_index columns fill forward only, bounded by the 30-day TTL. */
const AI_TRACE_INDEX_FORWARD = {
	preservationInterval: "from the migration forward",
	sourceRetentionDays: 30,
	targetRetentionDays: 30,
} as const

/** v36 TTLs that keyed off a raw timestamp instead of its day. */
const ALIGNED_TTLS = [
	["service_map_spans", "toDate(Timestamp) + INTERVAL 30 DAY"],
	["service_map_children", "toDate(Timestamp) + INTERVAL 30 DAY"],
	["service_overview_spans", "toDate(Timestamp) + INTERVAL 30 DAY"],
	["error_events", "toDate(Timestamp) + INTERVAL 90 DAY"],
	["error_events_by_time", "toDate(Timestamp) + INTERVAL 90 DAY"],
	["error_fingerprints_minutely", "toDate(Minute) + INTERVAL 90 DAY"],
	["trace_list_mv", "toDate(Timestamp) + INTERVAL 30 DAY"],
	["trace_facets_hourly", "toDate(Hour) + INTERVAL 30 DAY"],
	["metric_catalog", "toDate(Hour) + INTERVAL 90 DAY"],
	["attribute_keys_hourly", "toDate(Hour) + INTERVAL 90 DAY"],
	["attribute_values_hourly", "toDate(Hour) + INTERVAL 90 DAY"],
] as const

/** v39: rolls up every retained HTTP server span; the truncate makes a resumed step converge. */
const SERVICE_ENDPOINT_DETAILS_BACKFILL = [
	"TRUNCATE TABLE IF EXISTS service_endpoint_details_hourly",
	"INSERT INTO service_endpoint_details_hourly (OrgId, ServiceName, Hour, DeploymentEnv, SpanName, HttpStatusCode, ErrorType, SpanCount, EstimatedSpanCount, DurationQuantiles, BodySizeQuantiles, BodySizeMax, BodyCount, UserAgents, SlowestDuration, SlowestTraceId, SlowestTimestamp, SlowestBodySize) SELECT OrgId, ServiceName, toStartOfHour(toDateTime(Timestamp)) AS Hour, coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment']) AS DeploymentEnv, if(((SpanName LIKE 'http.server %' OR SpanName IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS')) AND (SpanAttributes['http.route'] != '' OR SpanAttributes['url.path'] != '')), concat(if(SpanName LIKE 'http.server %', replaceOne(SpanName, 'http.server ', ''), SpanName), ' ', if(SpanAttributes['http.route'] != '', SpanAttributes['http.route'], SpanAttributes['url.path'])), SpanName) AS SpanName, if(SpanAttributes['http.status_code'] != '', SpanAttributes['http.status_code'], SpanAttributes['http.response.status_code']) AS HttpStatusCode, SpanAttributes['error.type'] AS ErrorType, count() AS SpanCount, sum(SampleRate) AS EstimatedSpanCount, quantilesTDigestState(0.5, 0.95, 0.99)(Duration) AS DurationQuantiles, quantilesTDigestIfState(0.5, 0.95, 0.99)(ifNull(toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length'])), 0), toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length'])) IS NOT NULL) AS BodySizeQuantiles, maxIf(ifNull(toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length'])), 0), toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length'])) IS NOT NULL) AS BodySizeMax, countIf(toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length'])) IS NOT NULL) AS BodyCount, approx_top_kState(10)(coalesce(nullIf(SpanAttributes['user_agent.original'], ''), nullIf(SpanAttributes['http.user_agent'], ''), '')) AS UserAgents, max(Duration) AS SlowestDuration, argMaxState(TraceId, Duration) AS SlowestTraceId, argMaxState(Timestamp, Duration) AS SlowestTimestamp, argMaxState(ifNull(toInt64(toUInt64OrNull(if(SpanAttributes['http.request.body.size'] != '', SpanAttributes['http.request.body.size'], SpanAttributes['http.request_content_length']))), -1), Duration) AS SlowestBodySize FROM traces WHERE SpanKind = 'Server' AND if(SpanAttributes['http.status_code'] != '', SpanAttributes['http.status_code'], SpanAttributes['http.response.status_code']) != '' GROUP BY OrgId, ServiceName, Hour, DeploymentEnv, SpanName, HttpStatusCode, ErrorType",
] as const

/** Rebuilds the users rollup from every retained span and log; the truncate makes a resumed step converge. */
const USER_ACTIVITY_HOURLY_BACKFILL = [
	"TRUNCATE TABLE IF EXISTS user_activity_hourly",
	"INSERT INTO user_activity_hourly (OrgId, ServiceNamespace, UserId, Hour, ServiceName, SpanCount, ErrorSpanCount, RequestCount, FailedRequestCount, TraceIds, SessionIds, RequestDurationQuantiles, TopRoutes, LogCount, WarnLogCount, ErrorLogCount, FirstSeen, LastSeen) SELECT OrgId, ResourceAttributes['service.namespace'] AS ServiceNamespace, if(SpanAttributes['user.id'] != '', SpanAttributes['user.id'], SpanAttributes['enduser.id']) AS UserId, toStartOfHour(toDateTime(Timestamp)) AS Hour, ServiceName, count() AS SpanCount, countIf(StatusCode = 'Error') AS ErrorSpanCount, countIf(IsEntryPoint = 1) AS RequestCount, countIf(IsEntryPoint = 1 AND StatusCode = 'Error') AS FailedRequestCount, uniqIfState(TraceId, TraceId != '') AS TraceIds, uniqIfState(SpanAttributes['session.id'], SpanAttributes['session.id'] != '') AS SessionIds, quantilesTDigestIfState(0.5, 0.95)(Duration, IsEntryPoint = 1) AS RequestDurationQuantiles, approx_top_kState(10)(if(IsEntryPoint = 1, if(((SpanName LIKE 'http.server %' OR SpanName IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS')) AND (SpanAttributes['http.route'] != '' OR SpanAttributes['url.path'] != '')), concat(if(SpanName LIKE 'http.server %', replaceOne(SpanName, 'http.server ', ''), SpanName), ' ', if(SpanAttributes['http.route'] != '', SpanAttributes['http.route'], SpanAttributes['url.path'])), SpanName), '')) AS TopRoutes, toUInt64(0) AS LogCount, toUInt64(0) AS WarnLogCount, toUInt64(0) AS ErrorLogCount, min(toDateTime(Timestamp)) AS FirstSeen, max(toDateTime(Timestamp)) AS LastSeen FROM traces WHERE if(SpanAttributes['user.id'] != '', SpanAttributes['user.id'], SpanAttributes['enduser.id']) != '' GROUP BY OrgId, ServiceNamespace, UserId, Hour, ServiceName",
	"INSERT INTO user_activity_hourly (OrgId, ServiceNamespace, UserId, Hour, ServiceName, SpanCount, ErrorSpanCount, RequestCount, FailedRequestCount, TraceIds, SessionIds, RequestDurationQuantiles, TopRoutes, LogCount, WarnLogCount, ErrorLogCount, FirstSeen, LastSeen) SELECT OrgId, ResourceAttributes['service.namespace'] AS ServiceNamespace, if(LogAttributes['user.id'] != '', LogAttributes['user.id'], LogAttributes['enduser.id']) AS UserId, toStartOfHour(TimestampTime) AS Hour, ServiceName, toUInt64(0) AS SpanCount, toUInt64(0) AS ErrorSpanCount, toUInt64(0) AS RequestCount, toUInt64(0) AS FailedRequestCount, uniqIfState(TraceId, toUInt8(0)) AS TraceIds, uniqIfState(LogAttributes['session.id'], LogAttributes['session.id'] != '') AS SessionIds, quantilesTDigestIfState(0.5, 0.95)(toUInt64(0), toUInt8(0)) AS RequestDurationQuantiles, approx_top_kState(10)('') AS TopRoutes, count() AS LogCount, countIf(SeverityNumber >= 13 AND SeverityNumber < 17) AS WarnLogCount, countIf(SeverityNumber >= 17) AS ErrorLogCount, min(TimestampTime) AS FirstSeen, max(TimestampTime) AS LastSeen FROM logs WHERE if(LogAttributes['user.id'] != '', LogAttributes['user.id'], LogAttributes['enduser.id']) != '' GROUP BY OrgId, ServiceNamespace, UserId, Hour, ServiceName",
] as const

/** Rebuilds the users' daily rollup from the hourly one; the truncate makes a resumed step converge. */
const USER_ACTIVITY_DAILY_BACKFILL = [
	"TRUNCATE TABLE IF EXISTS user_activity_daily",
	"INSERT INTO user_activity_daily (OrgId, ServiceNamespace, UserId, Day, ServiceName, RequestCount, FailedRequestCount, ErrorSpanCount, LogCount, ErrorLogCount, SessionIds) SELECT OrgId, ServiceNamespace, UserId, toStartOfDay(Hour) AS Day, ServiceName, sum(RequestCount) AS RequestCount, sum(FailedRequestCount) AS FailedRequestCount, sum(ErrorSpanCount) AS ErrorSpanCount, sum(LogCount) AS LogCount, sum(ErrorLogCount) AS ErrorLogCount, uniqIfMergeState(SessionIds) AS SessionIds FROM user_activity_hourly GROUP BY OrgId, ServiceNamespace, UserId, Day, ServiceName",
] as const

/**
 * Fills person_properties from every source the views read, and links visitors to users from the
 * retained server, mobile and trace events. Both targets merge duplicates away, so a resumed step
 * converges without emptying them first.
 */
const PERSON_PROPERTIES_BACKFILL = [
	"INSERT INTO person_properties (OrgId, Kind, Id, Key, SetAt, SetValue, OnceAt, OnceValue, UnsetAt, LastSeen) SELECT OrgId, if(startsWith(OpKey, '$group_'), 'group', 'user') AS Kind, if(startsWith(OpKey, '$group_'), GroupId, UserId) AS Id, substring(OpKey, position(OpKey, '.') + 1) AS Key, maxIf(Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set') AS SetAt, argMaxIfState(Attributes[OpKey], Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set') AS SetValue, if(countIf(replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set_once') = 0, toDateTime64('2199-12-31 23:59:59', 9, 'UTC'), minIf(Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set_once')) AS OnceAt, argMinIfState(Attributes[OpKey], Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set_once') AS OnceValue, maxIf(Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'unset') AS UnsetAt, max(Timestamp) AS LastSeen FROM product_events ARRAY JOIN arrayFilter(k -> (startsWith(k, '$set.') OR startsWith(k, '$set_once.') OR startsWith(k, '$unset.') OR startsWith(k, '$group_set.') OR startsWith(k, '$group_set_once.') OR startsWith(k, '$group_unset.')), mapKeys(Attributes)) AS OpKey WHERE product_events.Kind != 'navigation' AND Source != 'trace' AND if(startsWith(OpKey, '$group_'), GroupId, UserId) != '' AND substring(OpKey, position(OpKey, '.') + 1) != '' GROUP BY OrgId, if(startsWith(OpKey, '$group_'), 'group', 'user'), if(startsWith(OpKey, '$group_'), GroupId, UserId), substring(OpKey, position(OpKey, '.') + 1)",
	"INSERT INTO person_properties (OrgId, Kind, Id, Key, SetAt, SetValue, OnceAt, OnceValue, UnsetAt, LastSeen) SELECT OrgId, if(startsWith(OpKey, '$group_'), 'group', 'user') AS Kind, if(startsWith(OpKey, '$group_'), SpanAttributes['maple.product_event.group_id'], SpanAttributes['maple.product_event.user_id']) AS Id, substring(OpKey, position(OpKey, '.') + 1) AS Key, maxIf(Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set') AS SetAt, argMaxIfState(SpanAttributes[concat('maple.product_event.', substring(OpKey, 2))], Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set') AS SetValue, if(countIf(replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set_once') = 0, toDateTime64('2199-12-31 23:59:59', 9, 'UTC'), minIf(Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set_once')) AS OnceAt, argMinIfState(SpanAttributes[concat('maple.product_event.', substring(OpKey, 2))], Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'set_once') AS OnceValue, maxIf(Timestamp, replaceOne(substring(OpKey, 2, position(OpKey, '.') - 2), 'group_', '') = 'unset') AS UnsetAt, max(Timestamp) AS LastSeen FROM traces ARRAY JOIN arrayMap( k -> concat('$', substring(k, 21)), arrayFilter(k -> (startsWith(k, 'maple.product_event.set.') OR startsWith(k, 'maple.product_event.set_once.') OR startsWith(k, 'maple.product_event.unset.') OR startsWith(k, 'maple.product_event.group_set.') OR startsWith(k, 'maple.product_event.group_set_once.') OR startsWith(k, 'maple.product_event.group_unset.')), mapKeys(SpanAttributes)) ) AS OpKey WHERE SpanAttributes['maple.product_event.name'] != '' AND if(startsWith(OpKey, '$group_'), SpanAttributes['maple.product_event.group_id'], SpanAttributes['maple.product_event.user_id']) != '' AND substring(OpKey, position(OpKey, '.') + 1) != '' GROUP BY OrgId, if(startsWith(OpKey, '$group_'), 'group', 'user'), if(startsWith(OpKey, '$group_'), SpanAttributes['maple.product_event.group_id'], SpanAttributes['maple.product_event.user_id']), substring(OpKey, position(OpKey, '.') + 1)",
	"INSERT INTO person_properties (OrgId, Kind, Id, Key, SetAt, SetValue, OnceAt, OnceValue, UnsetAt, LastSeen) SELECT OrgId, Trait.1 AS Kind, if(Trait.1 = 'group', GroupId, UserId) AS Id, Trait.2 AS Key, max(StartTime) AS SetAt, argMaxIfState(Trait.3, StartTime, toUInt8(1)) AS SetValue, toDateTime64('2199-12-31 23:59:59', 9, 'UTC') AS OnceAt, argMinIfState('', StartTime, toUInt8(0)) AS OnceValue, toDateTime64(0, 9, 'UTC') AS UnsetAt, max(ifNull(EndTime, StartTime)) AS LastSeen FROM session_replays ARRAY JOIN arrayConcat( arrayMap((k, v) -> ('user', k, v), mapKeys(UserTraits), mapValues(UserTraits)), [('group', 'name', GroupName)] ) AS Trait WHERE if(Trait.1 = 'group', GroupId, UserId) != '' AND Trait.2 != '' AND (Trait.1 = 'user' OR Trait.3 != '') GROUP BY OrgId, Trait.1, if(Trait.1 = 'group', GroupId, UserId), Trait.2",
	"INSERT INTO identity_links (OrgId, VisitorId, UserId, FirstSeen) SELECT OrgId, VisitorId, UserId, min(Timestamp) AS FirstSeen FROM product_events WHERE Source != 'browser' AND VisitorId != '' AND UserId != '' GROUP BY OrgId, VisitorId, UserId",
] as const

/** Rebuilds the AWS series rollup from every retained aws.* point; the truncate makes a resumed step converge. */
const AWS_METRICS_HOURLY_BACKFILL = [
	"TRUNCATE TABLE IF EXISTS aws_metrics_hourly",
	"INSERT INTO aws_metrics_hourly (OrgId, MetricType, MetricName, Hour, ServiceName, Attributes, CloudRegion, CloudAccountId, Total, Samples, Peak, LastSeen) SELECT OrgId, 'sum' AS MetricType, MetricName, toStartOfHour(toDateTime(TimeUnix)) AS Hour, ServiceName, Attributes, ResourceAttributes['cloud.region'] AS CloudRegion, ResourceAttributes['cloud.account.id'] AS CloudAccountId, sum(Value) AS Total, count() AS Samples, max(Value) AS Peak, max(toDateTime(TimeUnix)) AS LastSeen FROM metrics_sum WHERE startsWith(MetricName, 'aws.') GROUP BY OrgId, MetricType, MetricName, Hour, ServiceName, Attributes, CloudRegion, CloudAccountId",
	"INSERT INTO aws_metrics_hourly (OrgId, MetricType, MetricName, Hour, ServiceName, Attributes, CloudRegion, CloudAccountId, Total, Samples, Peak, LastSeen) SELECT OrgId, 'gauge' AS MetricType, MetricName, toStartOfHour(toDateTime(TimeUnix)) AS Hour, ServiceName, Attributes, ResourceAttributes['cloud.region'] AS CloudRegion, ResourceAttributes['cloud.account.id'] AS CloudAccountId, sum(Value) AS Total, count() AS Samples, max(Value) AS Peak, max(toDateTime(TimeUnix)) AS LastSeen FROM metrics_gauge WHERE startsWith(MetricName, 'aws.') GROUP BY OrgId, MetricType, MetricName, Hour, ServiceName, Attributes, CloudRegion, CloudAccountId",
] as const

/** Rebuilds the Google Cloud rollup from every retained gcp.* point; the truncate makes a resumed step converge. */
const GCP_METRICS_HOURLY_BACKFILL = [
	"TRUNCATE TABLE IF EXISTS gcp_metrics_hourly",
	"INSERT INTO gcp_metrics_hourly (OrgId, MetricType, MetricName, Hour, ServiceName, Resource, Attributes, Total, Samples, DatabaseMinutes, RetentionDays) SELECT OrgId, 'sum' AS MetricType, MetricName, toStartOfHour(toDateTime(TimeUnix)) AS Hour, ServiceName, mapFilter((k, v) -> has(['service.name', 'cloud.account.id', 'cloud.region', 'k8s.container.name', 'k8s.namespace.name', 'k8s.cluster.name', 'gcp.resource.labels.location', 'host.name', 'cloud.availability_zone', 'gcp.resource.labels.database_id', 'gcp.resource.labels.subscription_id', 'gcp.resource.labels.url_map_name', 'gcp.resource.labels.backend_target_name'], k), ResourceAttributes) AS Resource, Attributes, sum(Value) AS Total, count() AS Samples, uniqIfState(toDateTime(TimeUnix), Attributes['gcp.metric.labels.database'] != '') AS DatabaseMinutes, RetentionDays FROM metrics_sum WHERE startsWith(MetricName, 'gcp.') AND NOT startsWith(MetricName, 'gcp.cloud_sql.query.statement.') GROUP BY OrgId, MetricType, MetricName, Hour, ServiceName, Resource, Attributes, RetentionDays",
	"INSERT INTO gcp_metrics_hourly (OrgId, MetricType, MetricName, Hour, ServiceName, Resource, Attributes, Total, Samples, DatabaseMinutes, RetentionDays) SELECT OrgId, 'gauge' AS MetricType, MetricName, toStartOfHour(toDateTime(TimeUnix)) AS Hour, ServiceName, mapFilter((k, v) -> has(['service.name', 'cloud.account.id', 'cloud.region', 'k8s.container.name', 'k8s.namespace.name', 'k8s.cluster.name', 'gcp.resource.labels.location', 'host.name', 'cloud.availability_zone', 'gcp.resource.labels.database_id', 'gcp.resource.labels.subscription_id', 'gcp.resource.labels.url_map_name', 'gcp.resource.labels.backend_target_name'], k), ResourceAttributes) AS Resource, Attributes, sum(Value) AS Total, count() AS Samples, uniqIfState(toDateTime(TimeUnix), Attributes['gcp.metric.labels.database'] != '') AS DatabaseMinutes, RetentionDays FROM metrics_gauge WHERE startsWith(MetricName, 'gcp.') AND NOT startsWith(MetricName, 'gcp.cloud_sql.query.statement.') GROUP BY OrgId, MetricType, MetricName, Hour, ServiceName, Resource, Attributes, RetentionDays",
] as const

/** Rebuilds the span-metrics calls rollup from every retained point; the truncate makes a resumed step converge. */
const SPAN_CALLS_HOURLY_BACKFILL = [
	"TRUNCATE TABLE IF EXISTS span_calls_hourly",
	"INSERT INTO span_calls_hourly (OrgId, MetricName, Hour, ServiceName, ServiceNamespace, SpanKind, ScopeHash, AttributesHash, ResourceHash, IsDelta, CounterStart, FirstValue, LastValue, Peak, Total, Samples, FirstSeen, LastSeen, RetentionDays) SELECT OrgId, MetricName, toStartOfHour(toDateTime(TimeUnix)) AS Hour, ServiceName, ResourceAttributes['service.namespace'] AS ServiceNamespace, Attributes['span.kind'] AS SpanKind, cityHash64(ScopeName, ScopeVersion) AS ScopeHash, cityHash64(mapKeys(Attributes), mapValues(Attributes)) AS AttributesHash, cityHash64(mapKeys(ResourceAttributes), mapValues(ResourceAttributes)) AS ResourceHash, toUInt8(AggregationTemporality = 1) AS IsDelta, if(AggregationTemporality = 1, toDateTime64(0, 9), StartTimeUnix) AS CounterStart, argMinState(Value, TimeUnix) AS FirstValue, argMaxState(Value, TimeUnix) AS LastValue, max(Value) AS Peak, sum(Value) AS Total, count() AS Samples, min(TimeUnix) AS FirstSeen, max(TimeUnix) AS LastSeen, RetentionDays FROM metrics_sum WHERE MetricName IN ('traces.span.metrics.calls', 'span.metrics.calls', 'calls') AND bitAnd(Flags, 1) = 0 GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 19",
] as const

/** Rebuilds the infra series rollup from every retained infra point; the truncate makes a resumed step converge. */
const INFRA_METRICS_HOURLY_BACKFILL = [
	"TRUNCATE TABLE IF EXISTS infra_metrics_hourly",
	"INSERT INTO infra_metrics_hourly (OrgId, MetricType, MetricName, Hour, Resource, Point, Total, Samples, Peak, Floor, PositiveTotal, PositiveSamples, PositiveFloor, FirstSeen, LastSeen, Earliest, Latest, PeakAt, RetentionDays) SELECT OrgId, 'sum' AS MetricType, MetricName, toStartOfHour(toDateTime(TimeUnix)) AS Hour, mapFilter((k, v) -> has(['host.name', 'host.arch', 'os.type', 'cloud.provider', 'cloud.region', 'maple_source_id', 'deployment.environment', 'deployment.environment.name', 'k8s.cluster.name', 'k8s.namespace.name', 'k8s.node.name', 'k8s.node.uid', 'k8s.pod.name', 'k8s.pod.uid', 'k8s.pod.qos_class', 'k8s.pod.start_time', 'k8s.deployment.name', 'k8s.statefulset.name', 'k8s.daemonset.name', 'k8s.job.name', 'k8s.container.name', 'k8s.container.status.last_terminated_reason', 'eks.amazonaws.com/compute-type', 'container.id', 'container.name', 'container.image.name', 'container.runtime', 'container.runtime.name', 'compose.project', 'compose.service'], k), ResourceAttributes) AS Resource, mapFilter((k, v) -> has(['state', 'system.filesystem.state', 'mountpoint', 'system.filesystem.mountpoint', 'type', 'system.filesystem.type', 'device', 'system.device'], k), Attributes) AS Point, sum(Value) AS Total, count() AS Samples, max(Value) AS Peak, min(Value) AS Floor, sumIf(Value, Value > 0) AS PositiveTotal, countIf(Value > 0) AS PositiveSamples, min(if(Value > 0, Value, inf)) AS PositiveFloor, min(TimeUnix) AS FirstSeen, max(TimeUnix) AS LastSeen, argMinState(Value, TimeUnix) AS Earliest, argMaxState(Value, TimeUnix) AS Latest, argMaxState(TimeUnix, Value * 4294967296 - toUnixTimestamp(TimeUnix)) AS PeakAt, RetentionDays FROM metrics_sum WHERE MetricName IN ('system.cpu.utilization', 'system.cpu.load_average.15m', 'system.cpu.logical.count', 'system.memory.utilization', 'system.memory.usage', 'system.filesystem.utilization', 'system.filesystem.usage', 'k8s.pod.cpu.usage', 'k8s.pod.cpu_limit_utilization', 'k8s.pod.cpu_request_utilization', 'k8s.pod.memory_limit_utilization', 'k8s.pod.memory_request_utilization', 'k8s.pod.memory.usage', 'k8s.node.cpu.usage', 'k8s.node.uptime', 'k8s.node.memory.working_set', 'k8s.node.allocatable_cpu', 'k8s.node.allocatable_memory', 'k8s.container.restarts', 'k8s.deployment.desired', 'k8s.deployment.available', 'k8s.statefulset.desired_pods', 'k8s.statefulset.ready_pods', 'k8s.daemonset.desired_scheduled_nodes', 'k8s.daemonset.ready_nodes', 'k8s.job.desired_successful_pods', 'k8s.job.successful_pods', 'k8s.job.failed_pods', 'container.cpu.utilization', 'container.memory.percent', 'container.uptime', 'container.cpu.limit', 'container.memory.usage.total', 'container.memory.usage.limit', 'container.restarts', 'container.pids.count') GROUP BY OrgId, MetricType, MetricName, Hour, Resource, Point, RetentionDays",
	"INSERT INTO infra_metrics_hourly (OrgId, MetricType, MetricName, Hour, Resource, Point, Total, Samples, Peak, Floor, PositiveTotal, PositiveSamples, PositiveFloor, FirstSeen, LastSeen, Earliest, Latest, PeakAt, RetentionDays) SELECT OrgId, 'gauge' AS MetricType, MetricName, toStartOfHour(toDateTime(TimeUnix)) AS Hour, mapFilter((k, v) -> has(['host.name', 'host.arch', 'os.type', 'cloud.provider', 'cloud.region', 'maple_source_id', 'deployment.environment', 'deployment.environment.name', 'k8s.cluster.name', 'k8s.namespace.name', 'k8s.node.name', 'k8s.node.uid', 'k8s.pod.name', 'k8s.pod.uid', 'k8s.pod.qos_class', 'k8s.pod.start_time', 'k8s.deployment.name', 'k8s.statefulset.name', 'k8s.daemonset.name', 'k8s.job.name', 'k8s.container.name', 'k8s.container.status.last_terminated_reason', 'eks.amazonaws.com/compute-type', 'container.id', 'container.name', 'container.image.name', 'container.runtime', 'container.runtime.name', 'compose.project', 'compose.service'], k), ResourceAttributes) AS Resource, mapFilter((k, v) -> has(['state', 'system.filesystem.state', 'mountpoint', 'system.filesystem.mountpoint', 'type', 'system.filesystem.type', 'device', 'system.device'], k), Attributes) AS Point, sum(Value) AS Total, count() AS Samples, max(Value) AS Peak, min(Value) AS Floor, sumIf(Value, Value > 0) AS PositiveTotal, countIf(Value > 0) AS PositiveSamples, min(if(Value > 0, Value, inf)) AS PositiveFloor, min(TimeUnix) AS FirstSeen, max(TimeUnix) AS LastSeen, argMinState(Value, TimeUnix) AS Earliest, argMaxState(Value, TimeUnix) AS Latest, argMaxState(TimeUnix, Value * 4294967296 - toUnixTimestamp(TimeUnix)) AS PeakAt, RetentionDays FROM metrics_gauge WHERE MetricName IN ('system.cpu.utilization', 'system.cpu.load_average.15m', 'system.cpu.logical.count', 'system.memory.utilization', 'system.memory.usage', 'system.filesystem.utilization', 'system.filesystem.usage', 'k8s.pod.cpu.usage', 'k8s.pod.cpu_limit_utilization', 'k8s.pod.cpu_request_utilization', 'k8s.pod.memory_limit_utilization', 'k8s.pod.memory_request_utilization', 'k8s.pod.memory.usage', 'k8s.node.cpu.usage', 'k8s.node.uptime', 'k8s.node.memory.working_set', 'k8s.node.allocatable_cpu', 'k8s.node.allocatable_memory', 'k8s.container.restarts', 'k8s.deployment.desired', 'k8s.deployment.available', 'k8s.statefulset.desired_pods', 'k8s.statefulset.ready_pods', 'k8s.daemonset.desired_scheduled_nodes', 'k8s.daemonset.ready_nodes', 'k8s.job.desired_successful_pods', 'k8s.job.successful_pods', 'k8s.job.failed_pods', 'container.cpu.utilization', 'container.memory.percent', 'container.uptime', 'container.cpu.limit', 'container.memory.usage.total', 'container.memory.usage.limit', 'container.restarts', 'container.pids.count') GROUP BY OrgId, MetricType, MetricName, Hour, Resource, Point, RetentionDays",
] as const

/** Rebuilds each user's active days from both sources; the truncate makes a resumed step converge. */
const USER_ACTIVE_DAYS_BACKFILL = [
	"TRUNCATE TABLE IF EXISTS user_active_days",
	"INSERT INTO user_active_days (OrgId, Origin, ServiceNamespace, ServiceName, Month, Bucket, UserId, Days) SELECT OrgId, 'telemetry' AS Origin, ServiceNamespace, ServiceName, toDateTime(toStartOfMonth(toDate(Day, 'UTC')), 'UTC') AS Month, toUInt16(cityHash64(UserId) % 1024) AS Bucket, UserId, groupBitOr(bitShiftLeft(toUInt32(1), toDayOfMonth(toDate(Day, 'UTC')) - 1)) AS Days FROM user_activity_daily WHERE UserId != '' GROUP BY OrgId, Origin, ServiceNamespace, ServiceName, Month, Bucket, UserId",
	"INSERT INTO user_active_days (OrgId, Origin, ServiceNamespace, ServiceName, Month, Bucket, UserId, Days) SELECT OrgId, 'events' AS Origin, '' AS ServiceNamespace, ServiceName, toDateTime(toStartOfMonth(toDate(Timestamp, 'UTC')), 'UTC') AS Month, toUInt16(cityHash64(UserId) % 1024) AS Bucket, UserId, groupBitOr(bitShiftLeft(toUInt32(1), toDayOfMonth(toDate(Timestamp, 'UTC')) - 1)) AS Days FROM product_events WHERE UserId != '' GROUP BY OrgId, Origin, ServiceNamespace, ServiceName, Month, Bucket, UserId",
] as const

/** The six HTTP measures v39 adds to both service-operations rollups. */
const SERVICE_OPERATIONS_HTTP_COLUMNS = [
	["HttpClassifiedSpanCount", "SimpleAggregateFunction(sum, UInt64)"],
	["HttpStatusCount", "SimpleAggregateFunction(sum, UInt64)"],
	["Http4xxCount", "SimpleAggregateFunction(sum, UInt64)"],
	["Http5xxCount", "SimpleAggregateFunction(sum, UInt64)"],
	["RequestBodyBytes", "SimpleAggregateFunction(sum, UInt64)"],
	["RequestBodyCount", "SimpleAggregateFunction(sum, UInt64)"],
] as const

/** The SLO latency coverage total and eight ladder counters v51 adds to both service-overview rollups. */
const SERVICE_OVERVIEW_SLO_LATENCY_COLUMNS = [
	["EstimatedLadderSpanCount", "SimpleAggregateFunction(sum, Float64) DEFAULT 0"],
	["EstimatedUnder50Ms", "SimpleAggregateFunction(sum, Float64) DEFAULT 0"],
	["EstimatedUnder100Ms", "SimpleAggregateFunction(sum, Float64) DEFAULT 0"],
	["EstimatedUnder250Ms", "SimpleAggregateFunction(sum, Float64) DEFAULT 0"],
	["EstimatedUnder500Ms", "SimpleAggregateFunction(sum, Float64) DEFAULT 0"],
	["EstimatedUnder1000Ms", "SimpleAggregateFunction(sum, Float64) DEFAULT 0"],
	["EstimatedUnder2500Ms", "SimpleAggregateFunction(sum, Float64) DEFAULT 0"],
	["EstimatedUnder5000Ms", "SimpleAggregateFunction(sum, Float64) DEFAULT 0"],
	["EstimatedUnder10000Ms", "SimpleAggregateFunction(sum, Float64) DEFAULT 0"],
] as const

/** v66 -> v67: each raw table's RetentionDays default, the period it kept at that version. */
const RETENTION_DAYS_DEFAULTS = [
	["traces", 30],
	["logs", 30],
	["metrics_sum", 90],
	["metrics_gauge", 90],
	["metrics_histogram", 90],
	["metrics_exponential_histogram", 90],
	["session_replays", 30],
	["session_replay_events", 30],
	["session_events", 30],
	["profiles", 14],
] as const

const STEP_ROWS: ReadonlyArray<StepRow> = [
	{
		slug: "error-rollup",
		description: "Add the durable minutely error-fingerprint rollup to a v1 local store",
		clonedBefore: "target-only DDL changes",
		beforeBootstrap: [
			dropTables(
				"error_fingerprints_minutely_mv",
				"error_fingerprints_minutely",
				"error_events_by_time_mv",
			),
		],
		custom: errorRollupBackfill,
		plan: [
			[
				"replace-error-rollups",
				"Replace the error fan-out view and backfill the minutely fingerprint rollup",
			],
		],
		verifies: "Verify the v2 physical schema, raw telemetry, and error rollup totals",
		dispositions: [
			{
				name: "error_fingerprints_minutely",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee: "The new rollup is rebuilt from retained canonical error_events rows.",
				preservationInterval: "error_events retention horizon",
				sourceRetentionDays: 90,
				targetRetentionDays: 90,
			},
		],
	},
	{
		// The long-lived error view stays triggered by traces; only the new
		// fingerprint rollup cascades from error_events.
		slug: "service-map-ingest-bridge",
		description:
			"Restore the deployment-safe error view trigger and add the service-map ingress bridge to v2",
		clonedBefore: "additive DDL runs",
		beforeBootstrap: [dropTables("error_events_by_time_mv")],
		plan: [
			[
				"install-v3-materializations",
				"Restore the deployed error view trigger and install the service-map ingress bridge",
			],
		],
		verifies: "Verify the v3 physical schema and retained raw telemetry counts",
		dispositions: [
			{
				name: "service_map_edges_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"The existing aggregate target and its historical rows are not rebuilt or rewritten.",
			},
			{
				name: "error_events_by_time",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Only its insert-trigger view is recreated; all time-ordered historical error rows remain untouched.",
			},
		],
	},
	{
		// Purely additive, and never backfilled: the raw session_events read path
		// covers the window until the shared 30-day TTL makes the rollup complete.
		slug: "web-events",
		description: "Add the web_events analytics fact table and its materialized view to v3",
		clonedBefore: "additive DDL runs",
		plan: [["install-web-events", "Install the web_events fact table and its materialized view"]],
		verifies: "Verify the v4 physical schema and retained raw telemetry counts",
		dispositions: [
			{
				name: "session_events",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"The source of the new view is neither read nor rewritten; web_events fills from writes made after the migration.",
			},
			{
				name: "web_events",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Filled forward from session_events writes; complete by construction once the shared 30-day retention horizon passes, with the raw read path covering the interim.",
				preservationInterval: "session_events retention horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 30,
			},
		],
	},
	{
		// Purely additive and filled forward only: the minute tier is read for
		// windows under ~5 days, and the hourly tier answers in the interim.
		slug: "service-overview-minutely",
		description: "Add the service_overview_minutely rollup and its materialized view to v4",
		clonedBefore: "additive DDL runs",
		plan: [
			[
				"install-service-overview-minutely",
				"Install the service_overview_minutely rollup and its materialized view",
			],
		],
		verifies: "Verify the v5 physical schema and retained raw telemetry counts",
		dispositions: [
			{
				name: "traces",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"The source of the new view is neither read nor rewritten; service_overview_minutely fills from writes made after the migration.",
			},
			{
				name: "service_overview_minutely",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Filled forward from traces writes; complete by construction once the ~5-day sub-hour bucket horizon passes, with the hourly tier and raw edge covering the interim.",
				preservationInterval: "sub-hour bucket horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 90,
			},
		],
	},
	{
		// A view's SELECT is frozen at creation, so a changed body is dropped before
		// the IF NOT EXISTS bootstrap; dropping a view never touches its target's rows.
		slug: "error-events-fingerprint-hygiene",
		description:
			"Rebuild the error-events views: exclude exception-less 4xx client spans and redact ids from fingerprint frames",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropTables("error_events_mv", "error_events_by_time_mv")],
		plan: [
			[
				"rebuild-error-events-views",
				"Drop and recreate the error-events views with the 4xx guard and widened id redaction",
			],
		],
		verifies: "Verify the v6 physical schema and retained raw telemetry counts",
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Existing rows are preserved untouched; the corrected fingerprint and 4xx exclusion apply to events materialized after the migration and converge as the retention window rolls.",
				...ERROR_RETENTION,
			},
			ERROR_EVENTS_BY_TIME_FORWARD_ONLY,
		],
	},
	{
		// ADD COLUMN is what widens an existing table; the bootstrap's CREATE TABLE
		// IF NOT EXISTS is a no-op against it. Metadata-only, no part is rewritten.
		slug: "error-service-version",
		description:
			"Add ServiceVersion to the error-events tables and rebuild the error-events views on fingerprint v2",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			dropTables("error_events_mv", "error_events_by_time_mv", "error_fingerprints_minutely_mv"),
			addColumns("error_events", [["ServiceVersion", "LowCardinality(String)"]]),
			addColumns("error_events_by_time", [["ServiceVersion", "LowCardinality(String)"]]),
			addColumns("error_fingerprints_minutely", [
				["ServiceVersions", "SimpleAggregateFunction(groupUniqArrayArray, Array(String))"],
			]),
		],
		plan: [
			[
				"widen-error-tables",
				"Add ServiceVersion to the error-events tables and rebuild the error-events views",
			],
		],
		verifies: "Verify the v7 physical schema and retained raw telemetry counts",
		dispositions: [
			{
				name: "traces",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"The source of the replaced views is neither read nor rewritten; only the view definitions and the error tables' column list change.",
			},
			{
				name: "error_events",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Existing rows are preserved untouched with an empty ServiceVersion; the v2 fingerprint and the build attribution apply to events materialized after the migration and converge as the retention window rolls.",
				...ERROR_RETENTION,
			},
			ERROR_EVENTS_BY_TIME_FORWARD_ONLY,
			{
				name: "error_fingerprints_minutely",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Minute-grain rollup cascaded from error_events; preserved rows keep an empty ServiceVersion and new minutes carry the emitting build.",
				...ERROR_RETENTION,
			},
		],
	},
	{
		slug: "apple-crash-frames",
		description: "Rebuild the error-events views so the fingerprint recognises Apple crash frames",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropTables("error_events_mv", "error_events_by_time_mv")],
		plan: [
			[
				"rebuild-error-events-views",
				"Drop and recreate the error-events views with Apple crash frames in the fingerprint",
			],
		],
		verifies: "Verify the v8 physical schema and retained raw telemetry counts",
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Existing rows are preserved untouched; the Apple frame matching applies to events materialized after the migration and converges as the retention window rolls.",
				...ERROR_RETENTION,
			},
			ERROR_EVENTS_BY_TIME_FORWARD_ONLY,
		],
	},
	{
		// Physical verify fails on leftover objects and columns too, so the removed
		// ones are dropped explicitly. Every view precedes the table it writes into.
		slug: "mv-sweep",
		description:
			"Drop the unread error_spans table and rebuild the trace-detail, attribute-value and span-metrics views",
		clonedBefore: "any view is replaced",
		beforeBootstrap: [
			dropTables(
				"error_spans_mv",
				"trace_detail_spans_mv",
				"log_attribute_values_mv",
				"metric_attribute_values_mv",
				"trace_span_attribute_values_mv",
				"trace_resource_attribute_values_mv",
				"span_metrics_calls_hourly_mv",
				"error_spans",
			),
			dropColumns("trace_detail_spans", ["EventsTimestamp", "EventsName", "EventsAttributes"]),
		],
		plan: [
			[
				"sweep-materialized-views",
				"Drop the unread error_spans table and rebuild the trace-detail, attribute-value and span-metrics views",
			],
		],
		verifies: "Verify the v9 physical schema and retained raw telemetry counts",
		dispositions: [
			{
				name: "traces",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"The source of every replaced view is neither read nor rewritten; only view definitions and their targets change.",
			},
			{
				name: "error_spans",
				classification: "derived",
				disposition: "invalidate",
				guarantee:
					"Dropped permanently along with its view. It had no readers: every error query reads error_events / error_events_by_time, and the rows were reproducible from traces in any case.",
			},
			{
				name: "trace_detail_spans",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Rows are preserved; the unread EventsTimestamp/EventsName/EventsAttributes columns are gone from the v9 table and converge as the 30-day window rolls.",
				preservationInterval: "trace retention horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 30,
			},
			{
				name: "attribute_values_hourly",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Existing rows are preserved untouched; the cardinality bound applies to values materialized after the migration and the unbounded history ages out with the 90-day TTL.",
				preservationInterval: "attribute retention horizon",
				sourceRetentionDays: 90,
				targetRetentionDays: 90,
			},
			{
				name: "span_metrics_calls_hourly",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"The rollup was empty because its view matched a name nothing emits; it begins filling from the corrected view and is complete within the 90-day horizon.",
				preservationInterval: "metric rollup horizon",
				sourceRetentionDays: 90,
				targetRetentionDays: 90,
			},
		],
	},
	{
		// Every view pre-extracting a renamed OTel key; the TO targets are unchanged.
		slug: "semconv-key-renames",
		description: "Rebuild every view that reads a renamed OTel attribute to accept both spellings",
		clonedBefore: "any view is replaced",
		beforeBootstrap: [
			dropTables(
				"error_events_by_time_mv",
				"error_events_mv",
				"logs_aggregates_hourly_mv",
				"service_external_edges_hourly_mv",
				"service_map_children_mv",
				"service_map_db_edges_hourly_mv",
				"service_map_db_query_shapes_hourly_mv",
				"service_map_spans_mv",
				"service_operations_minutely_mv",
				"service_overview_hourly_mv",
				"service_overview_minutely_mv",
				"service_overview_spans_mv",
				"service_platforms_hourly_mv",
				"trace_list_mv_mv",
				"traces_aggregates_hourly_mv",
			),
		],
		plan: [
			[
				"rebuild-semconv-rename-views",
				"Rebuild every view that reads a renamed OTel key so it accepts both spellings",
			],
		],
		verifies: "Verify the v10 physical schema and retained raw telemetry counts",
		dispositions: [
			{
				name: "traces",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"The source of every replaced view is neither read nor rewritten; only view definitions change.",
			},
			{
				name: "service and trace rollups",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Existing rows are preserved untouched; buckets materialized after the migration resolve both the environment and the messaging destination under either semconv spelling, and rows written with an empty DeploymentEnv or a system-labelled target age out with the rollup TTL.",
				preservationInterval: "rollup retention horizon",
				sourceRetentionDays: 365,
				targetRetentionDays: 365,
			},
		],
	},
	{
		// web_events is dropped last, once product_events is backfilled from the same
		// session_events window and its writer is live. Every statement is idempotent.
		slug: "product-events",
		description:
			"Add identity columns to session_events; replace web_events with the backfilled product_events table and add identity_links",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("session_events", [
				["VisitorId", "String DEFAULT ''"],
				["UserId", "String DEFAULT ''"],
				["GroupId", "String DEFAULT ''"],
			]),
		],
		afterBootstrap: [
			backfill(...PRODUCT_EVENTS_BROWSER_BACKFILL),
			dropViews("web_events_mv"),
			dropTables("web_events"),
		],
		// identity_links merges duplicate pairs, so its count is of distinct triples.
		counts: {
			group: "sourceRows",
			measure: [
				[
					"browserEvents",
					`SELECT toString(count()) AS count FROM session_events WHERE ${PRODUCT_EVENTS_SOURCE_FILTER}`,
				],
				[
					"identityPairs",
					`SELECT toString(uniqExact(OrgId, VisitorId, UserId)) AS count FROM session_replays WHERE ${IDENTITY_LINKS_SOURCE_FILTER}`,
				],
			],
			checks: [
				{
					key: "browserEvents",
					failure: () => "source browserEvents changed between preflight and verify",
				},
				{
					key: "browserEvents",
					sql: "SELECT toString(count()) AS count FROM product_events WHERE Source = 'browser'",
					failure: (expected, found) =>
						`backfill verification failed for browserEvents: expected ${expected}, found ${found}`,
				},
				{
					key: "identityPairs",
					failure: () => "source identityPairs changed between preflight and verify",
				},
				{
					key: "identityPairs",
					sql: "SELECT toString(uniqExact(OrgId, VisitorId, UserId)) AS count FROM identity_links",
					failure: (expected, found) =>
						`backfill verification failed for identityPairs: expected ${expected}, found ${found}`,
				},
			],
		},
		plan: [
			["add-session-event-identity", "Add the VisitorId, UserId and GroupId columns to session_events"],
			[
				"install-product-events",
				"Install product_events and identity_links with their materialized views, backfill both from session_events and session_replays, then drop web_events",
			],
		],
		verifies:
			"Verify the v11 physical schema, retained raw telemetry counts, and the backfilled row counts",
		dispositions: [
			{
				name: "session_events",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"Three columns are added as metadata-only defaults; no part is rewritten and every existing row reads back unchanged with '' in the new columns.",
			},
			{
				name: "session_replays",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee: "Read once to seed identity_links; neither rewritten nor re-keyed.",
			},
			{
				name: "product_events",
				classification: "derived",
				disposition: "rebuild-complete",
				guarantee:
					"Browser rows are projected from every retained session_events row and the count is verified; the projection is the view body, so backfilled and live rows agree.",
				preservationInterval: "session_events retention horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 365,
			},
			{
				name: "identity_links",
				classification: "derived",
				disposition: "rebuild-complete",
				guarantee:
					"Every identified (VisitorId, UserId) pair in retained session_replays is linked; distinct-pair count verified against the source.",
				preservationInterval: "session_replays retention horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 365,
			},
			{
				name: "web_events",
				classification: "derived",
				disposition: "invalidate",
				guarantee:
					"Replaced by product_events, which is backfilled from the same session_events window before web_events is dropped; every reader moved in the same release.",
			},
		],
	},
	{
		// Columns and view drops both precede the bootstrap: dropping the views after
		// it deleted them outright (the native probe caught it). Nothing is backfilled.
		slug: "service-map-edge-quantiles",
		description:
			"Add a sample-weighted duration t-digest to the service-map database and external edge rollups so edges report a real p95",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("service_map_db_edges_hourly", [
				[
					"DurationQuantiles",
					"AggregateFunction(quantilesTDigestWeighted(0.5, 0.95), UInt64, UInt32)",
				],
			]),
			addColumns("service_external_edges_hourly", [
				[
					"DurationQuantiles",
					"AggregateFunction(quantilesTDigestWeighted(0.5, 0.95), UInt64, UInt32)",
				],
			]),
			dropViews("service_map_db_edges_hourly_mv", "service_external_edges_hourly_mv"),
		],
		counts: {
			group: "edgeRows",
			measure: [
				["dbEdges", "SELECT toString(count()) AS count FROM service_map_db_edges_hourly"],
				["externalEdges", "SELECT toString(count()) AS count FROM service_external_edges_hourly"],
			],
			checks: [unchangedRowCount("dbEdges"), unchangedRowCount("externalEdges")],
		},
		plan: [
			[
				"add-edge-duration-quantiles",
				"Add the DurationQuantiles t-digest column to service_map_db_edges_hourly and service_external_edges_hourly",
			],
			[
				"recreate-edge-views",
				"Recreate the two service-map edge materialized views so new rows carry a sample-weighted duration digest",
			],
		],
		verifies: "Verify the v12 physical schema, retained raw telemetry counts, and the rollup row counts",
		dispositions: [
			{
				name: "service_map_db_edges_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"One column is added as a metadata-only default; no part is rewritten, the row count is verified unchanged, and every existing row reads back with an empty digest.",
			},
			{
				name: "service_external_edges_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"One column is added as a metadata-only default; no part is rewritten and the row count is verified unchanged.",
			},
			{
				name: "service-map edge duration quantiles",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Digests accrue for buckets sealed after the migration; older buckets keep an empty state and readers fall back to the max, which is preserved alongside.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 365,
			},
		],
	},
	{
		// Only the post-migration view writes ClassifiedSpanCount, so a 0 there marks
		// an older bucket as unknown rather than none. Nothing is backfilled.
		slug: "service-operations-discriminators",
		description:
			"Count server and routed spans per service operation so endpoints can be told apart from outbound calls and raw URL paths",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("service_operations_minutely", [
				["ClassifiedSpanCount", "SimpleAggregateFunction(sum, UInt64)"],
				["ServerSpanCount", "SimpleAggregateFunction(sum, UInt64)"],
				["RoutedSpanCount", "SimpleAggregateFunction(sum, UInt64)"],
			]),
			addColumns("service_operations_hourly", [
				["ClassifiedSpanCount", "SimpleAggregateFunction(sum, UInt64)"],
				["ServerSpanCount", "SimpleAggregateFunction(sum, UInt64)"],
				["RoutedSpanCount", "SimpleAggregateFunction(sum, UInt64)"],
			]),
			dropViews("service_operations_minutely_mv", "service_operations_hourly_mv"),
		],
		counts: {
			group: "rollupRows",
			measure: [
				["minutely", "SELECT toString(count()) AS count FROM service_operations_minutely"],
				["hourly", "SELECT toString(count()) AS count FROM service_operations_hourly"],
			],
			checks: [unchangedRowCount("minutely"), unchangedRowCount("hourly")],
		},
		plan: [
			[
				"add-operation-discriminators",
				"Add the ClassifiedSpanCount, ServerSpanCount and RoutedSpanCount counters to both service-operations rollups",
			],
			[
				"recreate-operation-views",
				"Recreate both service-operations materialized views so new rows count server and routed spans",
			],
		],
		verifies: "Verify the v13 physical schema, retained raw telemetry counts, and the rollup row counts",
		dispositions: [
			{
				name: "service_operations_minutely",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Three counter columns are added as metadata-only defaults; no part is rewritten, the row count is verified unchanged, and every existing row reads back as zero, which ClassifiedSpanCount marks as unknown rather than none.",
			},
			{
				name: "service_operations_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Three counter columns are added as metadata-only defaults; no part is rewritten and the row count is verified unchanged.",
			},
			{
				name: "service-operations discriminators",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Counters accrue for buckets sealed after the migration; older buckets keep zeros, which ClassifiedSpanCount = 0 marks as unclassified so readers treat them as unknown rather than as having no server or routed spans.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 365,
			},
		],
	},
	{
		// Both objects are new, so the bootstrap's IF NOT EXISTS CREATEs are the
		// whole edge. Filled forward only, as the managed side accepts.
		slug: "ai-trace-index",
		description:
			"Create ai_trace_index and its materialized view so Agent Sessions detection reads a filtered projection instead of scanning raw traces",
		clonedBefore: "any DDL runs",
		plan: [
			[
				"create-ai-trace-index",
				"Create ai_trace_index and ai_trace_index_mv via the v14 bootstrap (both new, IF NOT EXISTS)",
			],
		],
		dispositions: [
			{
				name: "ai_trace_index",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"The projection accrues for spans ingested after the migration; older agent spans stay in raw traces but are invisible to detection until they age out.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 30,
			},
		],
	},
	{
		slug: "commit-sha-vcs-revision",
		description:
			"Rebuild the service-overview views so CommitSha reads vcs.ref.head.revision instead of the retired deployment.commit_sha",
		clonedBefore: "any view is replaced",
		beforeBootstrap: [
			dropTables(
				"service_overview_hourly_mv",
				"service_overview_minutely_mv",
				"service_overview_spans_mv",
			),
		],
		plan: [
			[
				"rebuild-commit-sha-views",
				"Rebuild the three service-overview views so CommitSha reads vcs.ref.head.revision instead of the retired deployment.commit_sha",
			],
		],
		verifies: "Verify the v15 physical schema and retained raw telemetry counts",
		dispositions: [
			{
				name: "traces",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"The source of every replaced view is neither read nor rewritten; only view definitions change.",
			},
			{
				name: "service overview rollups",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Existing rows are preserved untouched; buckets materialized after the migration carry the commit under either key, and rows written with an empty CommitSha age out with the rollup TTL.",
				preservationInterval: "rollup retention horizon",
				sourceRetentionDays: 365,
				targetRetentionDays: 365,
			},
		],
	},
	{
		slug: "ai-trace-index-filter-columns",
		description:
			"Add DeploymentEnv, Model, AgentName and ToolName to ai_trace_index and recreate its view",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			dropTables("ai_trace_index_mv"),
			addColumns("ai_trace_index", [
				["DeploymentEnv", "LowCardinality(String)"],
				["Model", "LowCardinality(String)"],
				["AgentName", "LowCardinality(String)"],
				["ToolName", "LowCardinality(String)"],
				["SpanId", "String"],
				["ParentSpanId", "String"],
				["Duration", "UInt64"],
				["IsError", "UInt8"],
				["IsLlmCall", "UInt8"],
				["IsToolCall", "UInt8"],
				["Tokens", "Float64"],
				["Cost", "Float64"],
			]),
		],
		plan: [
			[
				"widen-ai-trace-index",
				"Add the filter dimensions and per-span measures to ai_trace_index and rebuild ai_trace_index_mv to fill them",
			],
		],
		dispositions: [
			AI_TRACE_INDEX_SOURCE,
			{
				name: "ai_trace_index",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Existing rows are preserved untouched with empty filter columns; the rebuilt view fills them for spans materialized after the migration and the gap closes as the retention window rolls.",
				...AI_TRACE_INDEX_FORWARD,
			},
		],
	},
	{
		// Purely additive; local mode has no authenticated actors, so it stays empty.
		slug: "audit-log",
		description: "Add the audit_log table",
		clonedBefore: "the new table is created",
		plan: [["create-audit-log", "Create the empty audit_log table by bootstrapping the v17 schema"]],
		dispositions: [
			{
				name: "audit_log",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee: "Created empty; no existing table is read, rewritten, or dropped.",
			},
		],
	},
	{
		// The backfill writes product_events directly after the bootstrap, so no view
		// double-fires. Two equalities: nothing disturbed, every annotated span arrived.
		slug: "product-events-from-traces",
		description:
			"Add TraceId/SpanId to product_events and project spans annotated with maple.product_event.name into it, backfilled from retained traces",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("product_events", [
				["TraceId", "String DEFAULT ''"],
				["SpanId", "String DEFAULT ''"],
			]),
			addIndex("product_events", "idx_trace_id TraceId TYPE bloom_filter GRANULARITY 4"),
			dropViews("product_events_traces_mv", "product_events_mv"),
		],
		afterBootstrap: [backfill(...PRODUCT_EVENTS_TRACE_BACKFILL)],
		counts: {
			group: "productEventRows",
			measure: [
				["existing", "SELECT toString(count()) AS count FROM product_events"],
				[
					"expectedTrace",
					`SELECT toString(count()) AS count FROM traces WHERE ${PRODUCT_EVENTS_TRACE_FILTER}`,
				],
			],
			checks: [
				{
					key: "existing",
					sql: "SELECT toString(count()) AS count FROM product_events WHERE Source != 'trace'",
					failure: (expected, found) =>
						`pre-existing product_events row count changed: expected ${expected}, found ${found}`,
				},
				{
					key: "expectedTrace",
					sql: "SELECT toString(count()) AS count FROM product_events WHERE Source = 'trace'",
					failure: (expected, found) =>
						`backfilled trace product_events row count mismatch: expected ${expected}, found ${found}`,
				},
			],
		},
		plan: [
			[
				"add-product-event-trace-columns",
				"Add TraceId and SpanId to product_events, plus the TraceId bloom filter the trace lookup prunes on",
			],
			[
				"backfill-annotated-spans",
				"Project every retained span carrying maple.product_event.name into product_events as a Source='trace' row",
			],
			[
				"recreate-product-event-views",
				"Recreate product_events_mv and create product_events_traces_mv so new rows carry TraceId and annotated spans keep arriving",
			],
		],
		verifies:
			"Verify the v18 physical schema, retained raw telemetry counts, and that the backfill added exactly the annotated spans and disturbed no existing row",
		dispositions: [
			{
				name: "traces",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"Read-only source of the backfill; the row count is verified unchanged alongside every other raw telemetry table.",
			},
			{
				name: "product_events (browser, server and mobile rows)",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Two columns are added as metadata-only defaults, no part is rewritten, and the count of rows whose Source is not 'trace' is verified unchanged after the backfill. Counts, not contents: the byte-level claim rests on ADD COLUMN being metadata-only, which this edge does not independently verify.",
			},
			{
				name: "product_events (trace rows)",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Every annotated span still inside raw traces retention is re-projected, and the resulting row count is verified to equal the count of matching spans. Annotated spans older than that window are gone from traces and cannot be rebuilt; the table accrues them from the migration forward.",
				preservationInterval: "the raw traces retention window",
				sourceRetentionDays: 30,
				targetRetentionDays: 365,
			},
		],
	},
	{
		slug: "ai-trace-index-usage-conventions",
		description:
			"Recreate ai_trace_index_mv so Tokens counts nested cache and reasoning buckets once, and add ResponseId",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			dropViews("ai_trace_index_mv"),
			addColumns("ai_trace_index", [["ResponseId", "String"]]),
		],
		plan: [
			[
				"widen-ai-trace-index",
				"Add ResponseId to ai_trace_index and rebuild ai_trace_index_mv to fill it and to count Tokens under the reporter's usage convention",
			],
		],
		dispositions: [
			AI_TRACE_INDEX_SOURCE,
			{
				name: "ai_trace_index",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Existing rows are preserved untouched with their v18 Tokens and an empty ResponseId; the rebuilt view fills both for spans materialized after the migration and the gap closes as the retention window rolls.",
				...AI_TRACE_INDEX_FORWARD,
			},
		],
	},
	{
		slug: "error-events-attribute-fallback",
		description:
			"Rebuild the error-events views so an exception-less span is labelled from its exception.* / error.* attributes",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropTables("error_events_mv", "error_events_by_time_mv")],
		plan: [
			[
				"rebuild-error-events-views",
				"Drop and recreate the error-events views so an exception-less span is labelled from its exception.* / error.* attributes",
			],
		],
		verifies: "Verify the v20 physical schema and retained raw telemetry counts",
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows are preserved untouched; the attribute fallback applies to events materialized after the migration and converges as the retention window rolls.",
				...ERROR_RETENTION,
			},
			{ ...ERROR_EVENTS_BY_TIME_FORWARD_ONLY, disposition: "preserve-exact" },
		],
	},
	{
		slug: "ai-trace-index-list-columns",
		description:
			"Add the vendor version and the five token buckets to ai_trace_index and recreate ai_trace_index_mv to fill them",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("ai_trace_index", [
				["VendorVersion", "LowCardinality(String)"],
				["InputTokens", "Float64"],
				["CacheReadTokens", "Float64"],
				["CacheWriteTokens", "Float64"],
				["OutputTokens", "Float64"],
				["ReasoningTokens", "Float64"],
			]),
			dropViews("ai_trace_index_mv"),
		],
		plan: [
			[
				"widen-ai-trace-index",
				"Add the vendor version and the five token buckets to ai_trace_index and rebuild ai_trace_index_mv to fill them",
			],
		],
		dispositions: [
			AI_TRACE_INDEX_SOURCE,
			{
				name: "ai_trace_index",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Existing rows are preserved untouched with an empty VendorVersion and zeroed token buckets; the rebuilt view fills them for spans materialized after the migration and the gap closes as the retention window rolls.",
				...AI_TRACE_INDEX_FORWARD,
			},
		],
	},
	{
		slug: "ai-trace-index-tool-detail-columns",
		description:
			"Add the failure type, the status message, the tool description, a failed tool call's result and the error fingerprint to ai_trace_index and recreate ai_trace_index_mv to fill them",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("ai_trace_index", [
				["ErrorType", "LowCardinality(String)"],
				["StatusMessage", "String"],
				["ToolDescription", "String"],
				["FailedToolCallResult", "String"],
				["ErrorFingerprint", "UInt64"],
			]),
			dropViews("ai_trace_index_mv"),
		],
		plan: [
			[
				"widen-ai-trace-index",
				"Add the failure type, the status message, the tool description, a failed tool call's result and the error fingerprint to ai_trace_index and rebuild ai_trace_index_mv to fill them",
			],
		],
		dispositions: [
			AI_TRACE_INDEX_SOURCE,
			{
				name: "ai_trace_index",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Existing rows are preserved untouched with an empty failure type, status message, tool description and failed tool call result and a zero error fingerprint; the rebuilt view fills them for spans materialized after the migration and the gap closes as the retention window rolls.",
				...AI_TRACE_INDEX_FORWARD,
			},
		],
	},
	{
		// Both objects are new, so the bootstrap's IF NOT EXISTS CREATEs are the whole edge.
		slug: "ai-crawler-requests",
		description:
			"Create ai_crawler_requests and its materialized view so the Web Analytics AI tab reads AI crawler fetches without scanning raw traces",
		clonedBefore: "any DDL runs",
		plan: [
			[
				"create-ai-crawler-requests",
				"Create ai_crawler_requests and ai_crawler_requests_mv via the v23 bootstrap (both new, IF NOT EXISTS)",
			],
		],
		dispositions: [
			{
				name: "ai_crawler_requests",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"The projection accrues for spans ingested after the migration; older crawler spans stay in raw traces but are invisible to the AI tab until they age out.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 30,
			},
		],
	},
	{
		// Both objects are new; the backfill rolls up the root spans already retained.
		slug: "trace-facets-hourly",
		description:
			"Create trace_facets_hourly and its materialized view, backfilled from trace_list_mv, so the traces sidebar facets read an hourly rollup",
		clonedBefore: "any DDL runs",
		afterBootstrap: [backfill(...TRACE_FACETS_HOURLY_BACKFILL)],
		plan: [
			[
				"create-trace-facets-hourly",
				"Create trace_facets_hourly and trace_facets_hourly_mv via the v24 bootstrap and backfill the rollup from trace_list_mv",
			],
		],
		dispositions: [
			{
				name: "trace_facets_hourly",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee: "Rebuilt from every root span trace_list_mv retains; both keep 30 days.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 30,
			},
		],
	},
	{
		// Partitioning cannot be altered in place, so the rollup is recreated and rebuilt.
		slug: "trace-facets-hourly-daily-partition",
		description: "Recreate trace_facets_hourly partitioned by day and rebuild it from trace_list_mv",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [dropViews("trace_facets_hourly_mv"), dropTables("trace_facets_hourly")],
		afterBootstrap: [backfill(...TRACE_FACETS_HOURLY_BACKFILL)],
		plan: [
			[
				"recreate-trace-facets-hourly",
				"Drop trace_facets_hourly and its view, recreate both partitioned by day, and backfill from trace_list_mv",
			],
		],
		dispositions: [
			{
				name: "trace_facets_hourly",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee: "Rebuilt from every root span trace_list_mv retains; both keep 30 days.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 30,
			},
		],
	},
	{
		slug: "ai-trace-index-gateway-stamps",
		description: "Recreate ai_trace_index_mv as a projection of the ingest gateway's maple_ai.* stamps",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [dropViews("ai_trace_index_mv")],
		plan: [
			[
				"rebuild-ai-trace-index-view",
				"Rebuild ai_trace_index_mv to project the maple_ai.* facts the ingest gateway stamps on each span",
			],
		],
		dispositions: [
			AI_TRACE_INDEX_SOURCE,
			{
				name: "ai_trace_index",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Existing rows are preserved untouched with the values the v25 view gave them; the rebuilt view fills spans materialized after the migration from the gateway's stamps, and the gap closes as the retention window rolls.",
				...AI_TRACE_INDEX_FORWARD,
			},
		],
	},
	{
		slug: "alert-checks-skip-reason",
		description: "Add SkipReason to alert_checks",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [addColumns("alert_checks", [["SkipReason", "LowCardinality(String) DEFAULT ''"]])],
		plan: [["widen-alert-checks", "Add SkipReason to alert_checks so skipped checks record why"]],
		dispositions: [
			{
				name: "alert_checks",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"Existing check rows are kept as written with an empty SkipReason; only checks recorded after the migration carry one.",
			},
		],
	},
	{
		slug: "service-overview-spans-span-kind",
		description:
			"Add SpanKind and IsRoot to service_overview_spans and recreate service_overview_spans_mv to fill them",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("service_overview_spans", [
				["SpanKind", "LowCardinality(String) DEFAULT ''"],
				["IsRoot", "UInt8 DEFAULT 0"],
			]),
			dropViews("service_overview_spans_mv"),
		],
		plan: [
			[
				"widen-service-overview-spans",
				"Add SpanKind and IsRoot to service_overview_spans and rebuild service_overview_spans_mv to fill them",
			],
		],
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "service_overview_spans",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Existing rows are preserved untouched with an empty SpanKind and a zero IsRoot; the rebuilt view fills both for spans materialized after the migration and the gap closes as the 30-day retention window rolls.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 30,
			},
		],
	},
	{
		slug: "external-edges-legacy-db-system",
		description:
			"Recreate service_external_edges_hourly_mv so spans with only the legacy db.system are excluded like db.system.name spans",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [dropViews("service_external_edges_hourly_mv")],
		plan: [
			[
				"rebuild-external-edges-view",
				"Rebuild service_external_edges_hourly_mv to exclude spans that set only the legacy db.system",
			],
		],
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "service_external_edges_hourly",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Existing rows are preserved untouched, including legacy db.system spans counted as external targets; the rebuilt view excludes them from hours materialized after the migration, and the old rows age out with the table's TTL.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 365,
			},
		],
	},
	{
		slug: "error-fingerprint-v3",
		description: "Rebuild the error-events views with fingerprint v3 grouping and a version-salted hash",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropTables("error_events_mv", "error_events_by_time_mv")],
		plan: [
			[
				"rebuild-error-events-views",
				"Drop and recreate the error-events views so new occurrences are hashed with fingerprint v3",
			],
		],
		verifies: "Verify the v30 physical schema and retained raw telemetry counts",
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows keep their v2 FingerprintHash untouched; occurrences materialized after the migration carry v3 hashes, and the v2 rows age out with the retention window.",
				...ERROR_RETENTION,
			},
			{ ...ERROR_EVENTS_BY_TIME_FORWARD_ONLY, disposition: "preserve-exact" },
		],
	},
	{
		slug: "error-fingerprint-span-name-frames",
		description: "Drop location-less Effect span frames from the error fingerprint",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropTables("error_events_mv", "error_events_by_time_mv")],
		plan: [
			[
				"rebuild-error-events-views",
				"Drop and recreate the error-events views so a location-less span frame no longer enters the hash",
			],
		],
		verifies: "Verify the v31 physical schema and retained raw telemetry counts",
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows keep their FingerprintHash untouched; only occurrences whose stack carries a location-less span frame hash differently after the migration.",
				...ERROR_RETENTION,
			},
			{ ...ERROR_EVENTS_BY_TIME_FORWARD_ONLY, disposition: "preserve-exact" },
		],
	},
	{
		slug: "alert-checks-level",
		description: "Add Level to alert_checks",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [addColumns("alert_checks", [["Level", "LowCardinality(String) DEFAULT ''"]])],
		plan: [
			[
				"widen-alert-checks",
				"Add Level to alert_checks so checks record the severity tier they breached",
			],
		],
		dispositions: [
			{
				name: "alert_checks",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"Existing check rows are kept as written with an empty Level; only checks recorded after the migration carry one.",
			},
		],
	},
	{
		// Both objects are new; the backfill indexes the spans already retained.
		slug: "trace-index",
		description: "Create trace_index and its view: where each trace's spans live in traces",
		clonedBefore: "any DDL runs",
		afterBootstrap: [backfill(...TRACE_INDEX_BACKFILL)],
		plan: [
			[
				"create-trace-index",
				"Create trace_index and trace_index_mv via the v33 bootstrap and index every retained span from traces",
			],
		],
		dispositions: [
			{
				name: "trace_index",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee: "Rebuilt from every span traces retains; both keep 30 days.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 30,
			},
		],
	},
	{
		// The bootstrap keeps the v33 traces (IF NOT EXISTS); the custom step swaps in a
		// v34-keyed copy. Every view and rollup is untouched: none fires on the copy.
		slug: "traces-trace-key",
		description: "Re-sort traces by service, 5-minute bucket and trace id, with a span-name bloom index",
		clonedBefore: "any DDL runs",
		custom: tracesTraceKeyRekey,
		plan: [
			[
				"resort-traces",
				"Copy traces into a view-free table with the v34 sort key and span-name index, then exchange it in for traces",
			],
		],
		verifies:
			"Verify the v34 physical schema, the retained raw telemetry counts, and that no staging table is left",
		dispositions: [
			{
				name: "traces",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"Every span inside its TTL is copied as written into the re-sorted table, keeping the store's TTL; spans already past it are dropped as a merge would. No view fires on the copy, so no rollup counts a span twice.",
			},
		],
	},
	{
		// The view goes before its table, or inserts into traces fail on the missing target.
		slug: "drop-trace-detail-spans",
		description: "Drop trace_detail_spans and its view; trace-id reads seek traces through trace_index",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [dropViews("trace_detail_spans_mv"), dropTables("trace_detail_spans")],
		plan: [["drop-trace-detail-spans", "Drop trace_detail_spans and trace_detail_spans_mv"]],
		dispositions: [
			{
				name: "trace_detail_spans",
				classification: "derived",
				disposition: "invalidate",
				guarantee:
					"Dropped permanently with its view. Every trace-id read seeks traces through trace_index, and the rows were a copy of traces.",
			},
		],
	},
	{
		// Rows are not rewritten: each TTL moves to its partition's toDate(...) expression.
		slug: "aligned-ttls",
		description: "Align raw-timestamp TTLs to their daily partitions",
		clonedBefore: "any DDL runs",
		beforeBootstrap: Arr.map(ALIGNED_TTLS, ([table, ttl]) => modifyTtl(table, ttl)),
		plan: [
			[
				"align-ttls",
				"Key the TTL of each table partitioned by day off toDate(...) so a day's rows expire together",
			],
		],
		dispositions: Arr.map(ALIGNED_TTLS, ([name]) => ({
			name,
			classification: "derived",
			disposition: "preserve-exact",
			guarantee:
				"Only the TTL expression changes. A row now expires at the start of its day, up to a day earlier than before.",
		})),
	},
	{
		// Purely additive and filled forward only: the sources view reads 24 hours,
		// and local OTLP ingest stamps no maple_source_id, so there is nothing to backfill.
		slug: "source-usage-hourly",
		description: "source_usage_hourly + its six views: hourly volume and bytes per source",
		clonedBefore: "additive DDL runs",
		plan: [
			[
				"install-source-usage-hourly",
				"Install the source_usage_hourly rollup and its six materialized views via the v37 bootstrap",
			],
		],
		dispositions: [
			{
				name: "source_usage_hourly",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Filled forward from traces, logs and metrics writes that carry a source id; complete once the 24-hour read window passes.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 90,
			},
		],
	},
	{
		// Purely additive and filled forward only: CI traces come from the GitHub App's
		// webhooks, which never reach a local store, so there is nothing to backfill.
		slug: "ci-runs-jobs",
		description: "ci_runs + ci_jobs and their views: CI runs and jobs off github-actions traces",
		clonedBefore: "additive DDL runs",
		plan: [
			[
				"install-ci-runs-jobs",
				"Install the ci_runs and ci_jobs projections and their materialized views via the v38 bootstrap",
			],
		],
		dispositions: [
			{
				name: "ci_runs",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee: "Filled forward from github-actions root spans written after the migration.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 365,
			},
			{
				name: "ci_jobs",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee: "Filled forward from github-actions job spans written after the migration.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 365,
			},
		],
	},
	{
		// Six additive counters on both service-operations rollups (zeros on old rows, which
		// HttpClassifiedSpanCount = 0 marks unknown) plus the new endpoint-details rollup,
		// backfilled from retained traces like trace_facets_hourly at v24.
		slug: "service-api-http-details",
		description: "HTTP measures on service_operations_* and the service_endpoint_details_hourly rollup",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("service_operations_minutely", SERVICE_OPERATIONS_HTTP_COLUMNS),
			addColumns("service_operations_hourly", SERVICE_OPERATIONS_HTTP_COLUMNS),
			dropViews("service_operations_minutely_mv", "service_operations_hourly_mv"),
		],
		afterBootstrap: [backfill(...SERVICE_ENDPOINT_DETAILS_BACKFILL)],
		counts: {
			group: "rollupRows",
			measure: [
				["minutely", "SELECT toString(count()) AS count FROM service_operations_minutely"],
				["hourly", "SELECT toString(count()) AS count FROM service_operations_hourly"],
			],
			checks: [unchangedRowCount("minutely"), unchangedRowCount("hourly")],
		},
		plan: [
			[
				"add-operation-http-measures",
				"Add the six HTTP status and request-body counters to both service-operations rollups and recreate their views",
			],
			[
				"create-service-endpoint-details",
				"Create service_endpoint_details_hourly and its view via the v39 bootstrap and backfill it from retained traces",
			],
		],
		verifies: "Verify the v39 physical schema, retained raw telemetry counts, and the rollup row counts",
		dispositions: [
			{
				name: "service_operations_minutely",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Six counter columns are added as metadata-only defaults; no part is rewritten, the row count is verified unchanged, and existing rows read back as zero, which HttpClassifiedSpanCount marks as unknown.",
			},
			{
				name: "service_operations_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Six counter columns are added as metadata-only defaults; no part is rewritten and the row count is verified unchanged.",
			},
			{
				name: "service_endpoint_details_hourly",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Rebuilt from every HTTP server span traces retains, then filled forward by its view.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 90,
			},
		],
	},
	{
		// Like v34: the bootstrap keeps the v39 tables (IF NOT EXISTS); the custom step swaps in
		// re-keyed copies. Their view writes TO them by name, so it follows the swap.
		slug: "service-map-spans-trace-key",
		description: "Re-sort service_map_spans and service_map_children by 5-minute bucket and trace id",
		clonedBefore: "any DDL runs",
		custom: serviceMapSpansTraceKeyRekey,
		plan: [
			[
				"resort-service-map-spans",
				"Copy service_map_spans and service_map_children into view-free tables keyed by 5-minute bucket and trace id, then exchange them in",
			],
		],
		verifies:
			"Verify the v40 physical schema, the retained raw telemetry counts, and that no staging table is left",
		dispositions: [
			{
				name: "service_map_spans",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Every row inside its TTL is copied as written into the re-sorted table, keeping the store's TTL. No view fires on the copy.",
			},
			{
				name: "service_map_children",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Every row inside its TTL is copied as written into the re-sorted table, keeping the store's TTL. No view fires on the copy.",
			},
		],
	},
	{
		// Purely additive and filled forward only: the read path keeps raw traces for any
		// minute before the view's first write, so nothing needs backfilling.
		slug: "service-map-db-edges-minutely",
		description: "service_map_db_edges_minutely + its view: per-minute service-to-database edges",
		clonedBefore: "additive DDL runs",
		plan: [
			[
				"install-service-map-db-edges-minutely",
				"Install the service_map_db_edges_minutely rollup and its materialized view via the v41 bootstrap",
			],
		],
		dispositions: [
			{
				name: "service_map_db_edges_minutely",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Filled forward from traces writes; the service map reads raw traces for minutes before the view's first write.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 30,
			},
		],
	},
	{
		// Both objects are new and fill forward; nothing is backfilled.
		slug: "security-telemetry",
		description:
			"Create scanner_requests and service_runtimes_hourly with their views for the Security Center's Exposure and Runtimes tabs",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [],
		plan: [
			[
				"create-security-telemetry",
				"Create scanner_requests, service_runtimes_hourly and their views via the v42 bootstrap (all new, IF NOT EXISTS)",
			],
		],
		dispositions: [
			{
				name: "scanner_requests",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"The projection accrues for spans ingested after the migration; older probe spans stay in raw traces but are invisible to the Exposure tab until they age out.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 30,
			},
			{
				name: "service_runtimes_hourly",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"The rollup accrues for spans ingested after the migration; services that sent no spans since then are missing from the Runtimes tab.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 90,
			},
		],
	},
	{
		slug: "error-fingerprint-fuzz-fixes",
		description: "Recreate the error_events MVs with the fingerprint fuzz fixes",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropTables("error_events_mv", "error_events_by_time_mv")],
		plan: [
			[
				"rebuild-error-events-views",
				"Drop and recreate the error-events views so scanner paths, opaque tokens, install roots and JSON log lines no longer split one bug",
			],
		],
		verifies: "Verify the v43 physical schema and retained raw telemetry counts",
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows keep their FingerprintHash untouched; only occurrences whose message or stack carries one of the redacted shapes hash differently after the migration.",
				...ERROR_RETENTION,
			},
			{ ...ERROR_EVENTS_BY_TIME_FORWARD_ONLY, disposition: "preserve-exact" },
		],
	},
	{
		slug: "error-fingerprint-json-frames",
		description:
			"Recreate the error_events MVs: JSON path values, route-not-found variants, masked secrets, internal and repeated frames",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropTables("error_events_mv", "error_events_by_time_mv")],
		plan: [
			[
				"rebuild-error-events-views",
				"Drop and recreate the error-events views so JSON path values, masked secrets, runtime-internal frames and repeated frames no longer split one bug",
			],
		],
		verifies: "Verify the v44 physical schema and retained raw telemetry counts",
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows keep their FingerprintHash untouched; only occurrences whose message or stack carries one of the redacted shapes hash differently after the migration.",
				...ERROR_RETENTION,
			},
			{ ...ERROR_EVENTS_BY_TIME_FORWARD_ONLY, disposition: "preserve-exact" },
		],
	},
	{
		slug: "error-fingerprint-interleaved-values",
		description: "Recreate the error_events MVs: single-case interleaved value tokens fold",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropTables("error_events_mv", "error_events_by_time_mv")],
		plan: [
			[
				"rebuild-error-events-views",
				"Drop and recreate the error-events views so a value token whose case never mixes (a request reference, a team id) no longer mints one issue per occurrence",
			],
		],
		verifies: "Verify the v45 physical schema and retained raw telemetry counts",
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows keep their FingerprintHash untouched; only occurrences whose message carries a single-case interleaved value hash differently after the migration.",
				...ERROR_RETENTION,
			},
			{ ...ERROR_EVENTS_BY_TIME_FORWARD_ONLY, disposition: "preserve-exact" },
		],
	},
	{
		slug: "error-custom-fingerprint",
		description: "Recreate the error_events MVs: a maple.fingerprint attribute sets the grouping key",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropTables("error_events_mv", "error_events_by_time_mv")],
		plan: [
			[
				"rebuild-error-events-views",
				"Drop and recreate the error-events views so an error carrying maple.fingerprint groups by that key per org and service",
			],
		],
		verifies: "Verify the v46 physical schema and retained raw telemetry counts",
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows keep their FingerprintHash untouched; only occurrences carrying a maple.fingerprint attribute hash differently after the migration.",
				...ERROR_RETENTION,
			},
			{ ...ERROR_EVENTS_BY_TIME_FORWARD_ONLY, disposition: "preserve-exact" },
		],
	},
	{
		slug: "error-fingerprint-v4",
		description:
			"Recreate the error_events MVs for fingerprint v4 (in-app frames) and add the lineage table that re-keys issues",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropTables("error_events_mv", "error_events_by_time_mv")],
		plan: [
			[
				"rebuild-error-events-views",
				"Drop and recreate the error-events views so the hash keeps the application's own frames, salted fp4",
			],
			[
				"create-error-fingerprint-lineage",
				"Create error_fingerprint_lineage and its view, recording each re-keyed fingerprint's v3 hashes from now on",
			],
		],
		verifies: "Verify the v47 physical schema and retained raw telemetry counts",
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows keep their FingerprintHash untouched; new occurrences hash with v4, and the lineage table links each to its v3 hashes.",
				...ERROR_RETENTION,
			},
			{ ...ERROR_EVENTS_BY_TIME_FORWARD_ONLY, disposition: "preserve-exact" },
		],
	},
	{
		// All new (IF NOT EXISTS); the rollup is backfilled from retained traces and logs like v39.
		slug: "user-activity-hourly",
		description: "Create user_activity_hourly and its traces and logs views for the users pages",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [],
		afterBootstrap: [backfill(...USER_ACTIVITY_HOURLY_BACKFILL)],
		plan: [
			[
				"create-user-activity-hourly",
				"Create user_activity_hourly and its two views via the v48 bootstrap and backfill it from retained traces and logs",
			],
		],
		dispositions: [
			{
				name: "user_activity_hourly",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Rebuilt from every span and log with a user.id or enduser.id that traces and logs retain, then filled forward by its views.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 90,
			},
		],
	},
	{
		// A metadata-only column on both error tables; the views are recreated to fill it.
		// Existing rows read UserId '' and are not backfilled: the targets keep no span attributes.
		slug: "error-events-user-id",
		description: "Add UserId to error_events and error_events_by_time and recreate their views",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("error_events", [["UserId", "String DEFAULT ''"]]),
			addColumns("error_events_by_time", [["UserId", "String DEFAULT ''"]]),
			addIndex("error_events_by_time", "idx_user_id UserId TYPE bloom_filter GRANULARITY 4"),
			dropTables("error_events_mv", "error_events_by_time_mv"),
		],
		plan: [
			[
				"add-error-events-user-id",
				"Add UserId to error_events and error_events_by_time and recreate their views so new occurrences carry the end user",
			],
		],
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"UserId is added as a metadata-only default; existing rows keep every value and FingerprintHash, and read UserId as empty.",
				...ERROR_RETENTION,
			},
			{ ...ERROR_EVENTS_BY_TIME_FORWARD_ONLY, disposition: "preserve-exact" },
		],
	},
	{
		// Metadata-only request channel counts; both views are recreated to write them. Existing
		// hours read 0 classified requests and are not backfilled, so the channel shares skip them.
		slug: "user-activity-channels",
		description:
			"Add the classified, web and mobile request counts to user_activity_hourly and recreate its views",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("user_activity_hourly", [
				["ClassifiedRequestCount", "SimpleAggregateFunction(sum, UInt64) DEFAULT 0"],
				["WebRequestCount", "SimpleAggregateFunction(sum, UInt64) DEFAULT 0"],
				["MobileRequestCount", "SimpleAggregateFunction(sum, UInt64) DEFAULT 0"],
			]),
			dropTables("user_activity_hourly_traces_mv", "user_activity_hourly_logs_mv"),
		],
		plan: [
			[
				"add-user-activity-channels",
				"Add the request channel counts to user_activity_hourly and recreate its two views so new requests are classified",
			],
		],
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "user_activity_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"The channel counts are added as metadata-only defaults; existing rows keep every value and read them as 0.",
			},
		],
	},
	{
		// Metadata-only counters on both service-overview rollups; the views are recreated to fill
		// them. Existing buckets read 0 and are not backfilled: the hourly tier outlives raw traces.
		slug: "service-overview-slo-latency-ladder",
		description:
			"Add the SLO latency ladder counters to service_overview_hourly and service_overview_minutely and recreate their views",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("service_overview_hourly", SERVICE_OVERVIEW_SLO_LATENCY_COLUMNS),
			addColumns("service_overview_minutely", SERVICE_OVERVIEW_SLO_LATENCY_COLUMNS),
			dropViews("service_overview_hourly_mv", "service_overview_minutely_mv"),
		],
		counts: {
			group: "rollupRows",
			measure: [
				["hourly", "SELECT toString(count()) AS count FROM service_overview_hourly"],
				["minutely", "SELECT toString(count()) AS count FROM service_overview_minutely"],
			],
			checks: [unchangedRowCount("hourly"), unchangedRowCount("minutely")],
		},
		plan: [
			[
				"add-service-overview-slo-latency-ladder",
				"Add the SLO latency coverage total and eight ladder counters to both service-overview rollups and recreate their views so new buckets count spans under each threshold",
			],
		],
		verifies: "Verify the v51 physical schema, retained raw telemetry counts, and the rollup row counts",
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "service_overview_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Nine counter columns are added as metadata-only defaults; no part is rewritten, the row count is verified unchanged, and existing rows read the ladder and its EstimatedLadderSpanCount coverage as zero.",
			},
			{
				name: "service_overview_minutely",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Nine counter columns are added as metadata-only defaults; no part is rewritten, the row count is verified unchanged, and existing rows read the ladder and its EstimatedLadderSpanCount coverage as zero.",
			},
		],
	},
	{
		// Purely additive: a new empty table, created by the bootstrap. Search Console rows come
		// from the hosted importer, so a local store has nothing to backfill.
		slug: "search-console-daily",
		description: "Create search_console_daily for imported Google Search Console performance",
		clonedBefore: "additive DDL runs",
		plan: [
			[
				"install-search-console-daily",
				"Install the empty search_console_daily table via the v52 bootstrap",
			],
		],
		dispositions: [
			{
				name: "search_console_daily",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee: "Created empty; no existing table is read or rewritten.",
			},
		],
	},
	{
		// The error and lineage views are recreated so a blank-after-trim event key falls back to
		// the span's. No column change; stored rows keep their hashes.
		slug: "error-events-blank-event-fingerprint",
		description:
			"Recreate the error_events views so a blank-after-trim event maple.fingerprint falls back to the span's",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [
			dropViews("error_events_mv", "error_events_by_time_mv", "error_fingerprint_lineage_mv"),
		],
		plan: [
			[
				"rebuild-error-events-views",
				"Drop and recreate the error-events and lineage views so an exception event whose maple.fingerprint is blank after trimming groups by the span's key",
			],
		],
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows keep their FingerprintHash untouched; only occurrences with a blank event maple.fingerprint and a set span key hash differently after the migration.",
				...ERROR_RETENTION,
			},
			{ ...ERROR_EVENTS_BY_TIME_FORWARD_ONLY, disposition: "preserve-exact" },
		],
	},
	{
		// The scanner view is recreated so the ARTEX and norma agent user agents are named
		// scanners. No column change; stored rows keep the scanner name they were written with.
		slug: "scanner-autonomous-agents",
		description: "Recreate scanner_requests_mv so autonomous pentest agents are named scanners",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropViews("scanner_requests_mv")],
		plan: [
			[
				"rebuild-scanner-requests-view",
				"Drop and recreate scanner_requests_mv so spans from the ARTEX and norma agent user agents are kept and named",
			],
		],
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "scanner_requests",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows are untouched; only spans ingested after the migration can carry the new scanner names.",
			},
		],
	},
	{
		// Purely additive: a new empty table, created by the bootstrap. Cost rows come from the
		// hosted cost sync, so a local store has nothing to backfill.
		slug: "cost-daily",
		description: "Create cost_daily for cloud cost pulled from provider billing data",
		clonedBefore: "additive DDL runs",
		plan: [["install-cost-daily", "Install the empty cost_daily table via the v55 bootstrap"]],
		dispositions: [
			{
				name: "cost_daily",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee: "Created empty; no existing table is read or rewritten.",
			},
		],
	},
	{
		// Purely additive: a new empty table, created by the bootstrap. Audit events come from the
		// hosted provider adapters, so a local store has nothing to backfill.
		slug: "audit-trail-events",
		description: "Create audit_trail_events for audit events from connected platforms",
		clonedBefore: "additive DDL runs",
		plan: [
			[
				"install-audit-trail-events",
				"Install the empty audit_trail_events table via the v56 bootstrap",
			],
		],
		dispositions: [
			{
				name: "audit_trail_events",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee: "Created empty; no existing table is read or rewritten.",
			},
		],
	},
	{
		// The latest user.name and user.email as argMaxIf states; both views are recreated to write
		// them. Existing hours hold empty states and are not backfilled, so their users stay unnamed.
		slug: "user-activity-identity",
		description: "Add the latest user name and email to user_activity_hourly and recreate its views",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("user_activity_hourly", [
				["UserName", "AggregateFunction(argMaxIf, String, UInt32, UInt8)"],
				["UserEmail", "AggregateFunction(argMaxIf, String, UInt32, UInt8)"],
				["UserNameAt", "SimpleAggregateFunction(max, UInt32) DEFAULT 0"],
				["UserEmailAt", "SimpleAggregateFunction(max, UInt32) DEFAULT 0"],
			]),
			dropViews("user_activity_hourly_traces_mv", "user_activity_hourly_logs_mv"),
		],
		plan: [
			[
				"add-user-activity-identity",
				"Add the latest user name and email to user_activity_hourly and recreate its two views so new hours carry them",
			],
		],
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "user_activity_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"The identity columns are added as empty aggregate states; existing rows keep every value and read an empty name and email, carried at 0.",
			},
		],
	},
	{
		slug: "aws-metrics-hourly",
		description: "Create aws_metrics_hourly and its sum and gauge views for the AWS infra pages",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [],
		afterBootstrap: [backfill(...AWS_METRICS_HOURLY_BACKFILL)],
		plan: [
			[
				"create-aws-metrics-hourly",
				"Create aws_metrics_hourly and its two views via the v58 bootstrap and backfill it from retained aws.* sum and gauge points",
			],
		],
		dispositions: [
			{
				name: "aws_metrics_hourly",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Rebuilt from every aws.* point metrics_sum and metrics_gauge retain, then filled forward by its views.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 90,
				targetRetentionDays: 90,
			},
		],
	},
	{
		// Purely additive: a new empty table, created by the bootstrap. Profiles only exist once a
		// producer exports them, so there is nothing to backfill.
		slug: "profiles",
		description: "Create profiles, continuous profiling samples",
		clonedBefore: "additive DDL runs",
		plan: [["install-profiles", "Install the empty profiles table via the v59 bootstrap"]],
		dispositions: [
			{
				name: "profiles",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee: "Created empty; no existing table is read or rewritten.",
			},
		],
	},
	{
		// Profile stack rows and bytes on service_usage, written by a new view the bootstrap creates; the six
		// signal views are dropped first so the bootstrap recreates them writing 0 there. Nothing is backfilled.
		slug: "service-usage-profiles",
		description: "Add profile counts and bytes to service_usage and create its view from profiles",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("service_usage", [
				["ProfileRowCount", "UInt64 DEFAULT 0"],
				["ProfileSizeBytes", "UInt64 DEFAULT 0"],
			]),
			dropViews(
				"service_usage_logs_mv",
				"service_usage_traces_mv",
				"service_usage_metrics_sum_mv",
				"service_usage_metrics_gauge_mv",
				"service_usage_metrics_histogram_mv",
				"service_usage_metrics_exp_histogram_mv",
			),
		],
		plan: [
			[
				"add-service-usage-profiles",
				"Add ProfileRowCount and ProfileSizeBytes to service_usage, recreate its six signal views and create service_usage_profiles_mv via the v60 bootstrap",
			],
		],
		dispositions: [
			{
				name: "service_usage",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"The profile columns are added with a 0 default; existing rows keep every value and read no profile usage.",
			},
			{
				name: "profiles",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"The new view's source is neither read nor rewritten; only rows ingested after it count.",
			},
		],
	},
	{
		// Fingerprint v5: the error and lineage views are recreated. No column change;
		// stored rows keep their hashes and nothing is backfilled.
		slug: "error-fingerprint-v5",
		description:
			"Recreate the error_events views for fingerprint v5 (minified names, URL path values, span-keyed bare errors)",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [
			dropViews("error_events_mv", "error_events_by_time_mv", "error_fingerprint_lineage_mv"),
		],
		plan: [
			[
				"rebuild-error-events-views",
				"Drop and recreate the error-events and lineage views so new occurrences hash with fingerprint v5",
			],
		],
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows keep their FingerprintHash untouched; new occurrences hash with v5, and the lineage table links each to its v4 hash.",
				...ERROR_RETENTION,
			},
			{ ...ERROR_EVENTS_BY_TIME_FORWARD_ONLY, disposition: "preserve-exact" },
		],
	},
	{
		slug: "user-activity-daily",
		description:
			"Create user_activity_daily and its view over user_activity_hourly for the activity calendar",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [],
		afterBootstrap: [backfill(...USER_ACTIVITY_DAILY_BACKFILL)],
		plan: [
			[
				"create-user-activity-daily",
				"Create user_activity_daily and its view via the v62 bootstrap and backfill it from the retained user_activity_hourly",
			],
		],
		dispositions: [
			{
				name: "user_activity_daily",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Rebuilt from every hour user_activity_hourly retains, then filled forward by its view.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 90,
				targetRetentionDays: 365,
			},
		],
	},
	{
		slug: "person-properties",
		description:
			"Create person_properties and its views, and link visitors to users from server, mobile and trace events",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [],
		afterBootstrap: [backfill(...PERSON_PROPERTIES_BACKFILL)],
		plan: [
			[
				"create-person-properties",
				"Create person_properties, its three views and identity_links_events_mv via the v63 bootstrap, then backfill them from the retained product events, spans and sessions",
			],
		],
		dispositions: [
			{
				name: "person_properties",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Rebuilt from the property operations and traits product_events, traces and session_replays retain, then filled forward by its views.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 365,
			},
		],
	},
	{
		slug: "ai-evaluations",
		description:
			"Create ai_evaluations and its two views so LLM evaluation scores (gen_ai.evaluation.result) are queryable",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [],
		plan: [
			[
				"create-ai-evaluations",
				"Create ai_evaluations, ai_evaluations_mv and ai_evaluations_span_events_mv via the v64 bootstrap (all new, IF NOT EXISTS)",
			],
		],
		dispositions: [
			{
				name: "ai_evaluations",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Scores accrue for records ingested after the migration; older evaluation events stay in raw logs and traces and are not backfilled.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 90,
			},
		],
	},
	{
		// A custom key with the default placeholder extends the default grouping: the error
		// and lineage views are recreated. No column change; nothing is backfilled.
		slug: "error-fingerprint-default-extension",
		description:
			"Recreate the error_events views so a custom key with the default placeholder extends the default grouping",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [
			dropViews("error_events_mv", "error_events_by_time_mv", "error_fingerprint_lineage_mv"),
		],
		plan: [
			[
				"rebuild-error-events-views",
				"Drop and recreate the error-events and lineage views so placeholder keys extend the default hash",
			],
		],
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows keep their FingerprintHash untouched; only new occurrences whose key holds the default placeholder hash differently.",
				...ERROR_RETENTION,
			},
			{ ...ERROR_EVENTS_BY_TIME_FORWARD_ONLY, disposition: "preserve-exact" },
		],
	},
	{
		// Only the post-migration view writes ClassifiedSpanCount, so a 0 there marks an
		// older bucket's span-kind mix as unknown rather than none. Nothing is backfilled.
		slug: "service-identity",
		description:
			"Keep instrumentation scopes, SDK self-report and span-kind counts per service-hour for service identity",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("service_platforms_hourly", [
				["ScopeNames", "SimpleAggregateFunction(groupUniqArrayArray, Array(String))"],
				["TelemetrySdkName", "SimpleAggregateFunction(max, String)"],
				["TelemetrySdkLanguage", "SimpleAggregateFunction(max, String)"],
				["OsName", "SimpleAggregateFunction(max, String)"],
				["ClassifiedSpanCount", "SimpleAggregateFunction(sum, UInt64)"],
				["ServerSpanCount", "SimpleAggregateFunction(sum, UInt64)"],
				["ConsumerSpanCount", "SimpleAggregateFunction(sum, UInt64)"],
				["RootSpanCount", "SimpleAggregateFunction(sum, UInt64)"],
			]),
			dropViews("service_platforms_hourly_mv"),
		],
		counts: {
			group: "rollupRows",
			measure: [["platforms", "SELECT toString(count()) AS count FROM service_platforms_hourly"]],
			checks: [unchangedRowCount("platforms")],
		},
		plan: [
			[
				"add-service-identity-columns",
				"Add scope names, SDK self-report and span-kind counters to service_platforms_hourly",
			],
			[
				"recreate-service-platforms-view",
				"Recreate service_platforms_hourly_mv so new rows carry the service-identity columns",
			],
		],
		verifies:
			"Verify the v66 physical schema, retained raw telemetry counts, and the platforms rollup row count",
		dispositions: [
			{
				name: "service_platforms_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Eight columns are added as metadata-only defaults; no part is rewritten, the row count is verified unchanged, and every existing row reads back empty or zero, which ClassifiedSpanCount marks as unclassified.",
			},
			TRACES_UNDER_REPLACED_VIEWS,
		],
	},
	{
		// Metadata-only: each default is the bundled period and nothing reads the column yet.
		// A store's raised retention floor lives in its TTLs, not here: whatever makes a local
		// TTL read this column must keep the floor above it. product_events is left out.
		slug: "retention-days",
		description: "Add RetentionDays to the raw tables, defaulted to the period each keeps today",
		clonedBefore: "any DDL runs",
		beforeBootstrap: Arr.map(RETENTION_DAYS_DEFAULTS, ([table, days]) =>
			addColumns(table, [["RetentionDays", `UInt16 DEFAULT ${days}`]]),
		),
		plan: [
			[
				"add-retention-days-columns",
				"Add RetentionDays to ten raw tables, each defaulted to the period the table keeps today",
			],
		],
		verifies: "Verify the v67 physical schema and retained raw telemetry counts",
		dispositions: [
			{
				name: "raw telemetry tables (traces, logs, metrics, session replays and events, profiles)",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"One column is added as a metadata-only default; no part is rewritten and the row counts are verified unchanged. No TTL changes: a store with a raised retention floor still keeps its rows for the floor, which the TTL holds, while the column reads the bundled default.",
			},
		],
	},
	{
		// Boolean scores get a verdict: both evaluation views are recreated. No column change;
		// stored scores keep their verdict.
		slug: "ai-evaluation-boolean-verdicts",
		description: "Read pass / fail from boolean evaluation scores",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropViews("ai_evaluations_mv", "ai_evaluations_span_events_mv")],
		plan: [
			[
				"rebuild-ai-evaluations-views",
				"Drop and recreate both ai_evaluations views so true / false and boolean-typed 0 / 1 scores read as pass / fail",
			],
		],
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "logs",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"The source of the replaced view is neither read nor rewritten; only the view definition changes.",
			},
			{
				name: "ai_evaluations",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Stored scores keep their verdict; only scores ingested after the migration read boolean values.",
				preservationInterval: "evaluation retention horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 90,
			},
		],
	},
	{
		// Metadata-only: a local store never stamps these columns, so every row reads its default
		// and each table keeps one period under its unchanged TTL. The views are recreated by the
		// bootstrap; nothing is backfilled.
		slug: "retention-storage",
		description:
			"Add RetentionDays to the span projections and product_events, EventsRetentionDays to traces and session_events, and recreate their views",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			...Arr.map(RETENTION_STORAGE_SPAN_PROJECTIONS, (table) =>
				addColumns(table, [["RetentionDays", "UInt16 DEFAULT 30"]]),
			),
			// Aggregating: a plain column must be in the sorting key, so it joins it last.
			addSortingColumn(
				"trace_index",
				["RetentionDays", "UInt16", "30"],
				["OrgId", "TraceId", "ServiceName", "Bucket", "RetentionDays"],
			),
			// The facet rollup keeps one row per period, so its counts expire with their spans.
			addSortingColumn(
				"trace_facets_hourly",
				["RetentionDays", "UInt16", "30"],
				[...TRACE_FACETS_HOURLY_DIMENSIONS, "RetentionDays"],
			),
			modifyTtl("trace_facets_hourly", "toDate(Hour) + toIntervalDay(least(RetentionDays, 30))"),
			addColumns("product_events", [["RetentionDays", "UInt16 DEFAULT 365"]]),
			addColumns("traces", [["EventsRetentionDays", "UInt16 DEFAULT 365"]]),
			addColumns("session_events", [["EventsRetentionDays", "UInt16 DEFAULT 365"]]),
			dropViews(...RETENTION_STORAGE_VIEWS),
		],
		plan: [
			[
				"add-retention-storage-columns",
				"Add RetentionDays to eight span projections, trace_facets_hourly and product_events, and EventsRetentionDays to traces and session_events",
			],
			[
				"recreate-retention-storage-views",
				"Recreate the eleven views that fill them so new rows carry the columns",
			],
		],
		verifies: "Verify the v69 physical schema and retained raw telemetry counts",
		dispositions: [
			{
				name: "traces and session_events",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"One column is added as a metadata-only default; no part is rewritten and the row counts are verified unchanged.",
			},
			{
				name: "span projections and product_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"One column is added as a metadata-only default and every existing row keeps its TTL; only the view definitions change.",
			},
			{
				name: "trace_facets_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"RetentionDays joins the sorting key as a metadata-only default of 30; its TTL reads the column, capped at 30 days, so every existing row keeps its 30-day TTL.",
			},
		],
	},
	{
		slug: "infra-metrics-hourly",
		description:
			"infra_metrics_hourly and its two views: hourly host, Kubernetes and container series for the infra pages",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [],
		afterBootstrap: [backfill(...INFRA_METRICS_HOURLY_BACKFILL)],
		plan: [
			[
				"create-infra-metrics-hourly",
				"Create infra_metrics_hourly and its two views via the v70 bootstrap and backfill it from retained infra sum and gauge points",
			],
		],
		dispositions: [
			{
				name: "infra_metrics_hourly",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Rebuilt from every infra point metrics_sum and metrics_gauge retain, then filled forward by its views.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 90,
				targetRetentionDays: 90,
			},
		],
	},
	{
		slug: "user-active-days",
		description:
			"user_active_days and its two views: each user's active days per month for the Users page's analytics",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [],
		afterBootstrap: [backfill(...USER_ACTIVE_DAYS_BACKFILL)],
		plan: [
			[
				"create-user-active-days",
				"Create user_active_days and its two views via the v71 bootstrap and backfill it from the retained user_activity_daily and product events",
			],
		],
		dispositions: [
			{
				name: "user_active_days",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Rebuilt from every day user_activity_daily retains and every product event with a user, then filled forward by its views.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 365,
				targetRetentionDays: 400,
			},
		],
	},
	{
		// Forward only, as ClickHouse migration 0080: hours written before v72 keep their stateless CPU and
		// memory rows, since archive rotation may have retired the raw points a rebuild would need.
		slug: "infra-rollup-semconv-state",
		description: "Keep the semconv CPU, memory and device keys in infra_metrics_hourly",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropViews("infra_metrics_hourly_sum_mv", "infra_metrics_hourly_gauge_mv")],
		counts: {
			group: "rollupRows",
			// The samples the rows hold, not count(): a background merge folds rows but keeps their sum.
			measure: [["infraSamples", "SELECT toString(sum(Samples)) AS count FROM infra_metrics_hourly"]],
			checks: [unchangedRowCount("infraSamples")],
		},
		plan: [
			[
				"recreate-infra-metrics-hourly-views",
				"Recreate the two infra_metrics_hourly views so new rows keep every semconv spelling of the CPU, memory and device keys",
			],
		],
		verifies:
			"Verify the v72 physical schema, retained raw telemetry counts, and the infra rollup's sample total",
		dispositions: [
			{
				name: "infra_metrics_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Only the view definitions change; every existing row is kept and the total of their samples is verified unchanged.",
			},
		],
	},
	{
		// Forward only, as ClickHouse migration 0081: semconv-named Kubernetes points written before v73 are
		// not in the rollup; the pages read them raw at the window's edges until they expire.
		slug: "infra-rollup-k8s-semconv",
		description: "Keep the semconv Kubernetes metric names in infra_metrics_hourly",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropViews("infra_metrics_hourly_sum_mv", "infra_metrics_hourly_gauge_mv")],
		counts: {
			group: "rollupRows",
			// The samples the rows hold, not count(): a background merge folds rows but keeps their sum.
			measure: [["infraSamples", "SELECT toString(sum(Samples)) AS count FROM infra_metrics_hourly"]],
			checks: [unchangedRowCount("infraSamples")],
		},
		plan: [
			[
				"recreate-infra-metrics-hourly-views",
				"Recreate the two infra_metrics_hourly views so new rows keep the semconv names of the Kubernetes metrics",
			],
		],
		verifies:
			"Verify the v73 physical schema, retained raw telemetry counts, and the infra rollup's sample total",
		dispositions: [
			{
				name: "infra_metrics_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Only the view definitions change; every existing row is kept and the total of their samples is verified unchanged.",
			},
		],
	},
	{
		// The index is rebuilt, not altered in place: a local store is small, so every retained
		// trace gets its measures with AllSpansCounted = 1 and no row reads "unknown" here.
		slug: "trace-index-rootless-span-count-links",
		description:
			"Count spans and mark a stored root per trace_index row, and add span_links, the linked-from locator",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("trace_index", [
				["SpanCount", "SimpleAggregateFunction(sum, UInt64)"],
				["HasRoot", "SimpleAggregateFunction(max, UInt8)"],
				["AllSpansCounted", "SimpleAggregateFunction(min, UInt8)"],
			]),
			dropViews("trace_index_mv"),
		],
		afterBootstrap: [backfill(...TRACE_INDEX_SPAN_COUNT_BACKFILL), backfill(...SPAN_LINKS_BACKFILL)],
		plan: [
			[
				"add-trace-index-span-count",
				"Add SpanCount, HasRoot and AllSpansCounted to trace_index, recreate trace_index_mv and re-index every retained span from traces",
			],
			[
				"create-span-links",
				"Create span_links and span_links_mv via the v74 bootstrap and fill it from the links of every retained span",
			],
		],
		dispositions: [
			{
				name: "trace_index",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Rebuilt from every span traces retains, now with each row's span count, root marker and counted marker; both keep 30 days.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 30,
			},
			{
				name: "span_links",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Built from the links of every span traces retains, then filled forward by its view; both keep 30 days.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 30,
				targetRetentionDays: 30,
			},
			{
				name: "traces",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"Read-only source of both backfills, which scan every retained span; the row count is verified unchanged alongside every other raw telemetry table.",
			},
		],
	},
	{
		// The four dependency edge views name their targets from more of a span. No column
		// change; nothing is backfilled. The reads map a stored database system again, so
		// rows written under an alias merge with new ones.
		slug: "dependency-edges-peer-service-rpc",
		description:
			"Recreate the dependency edge views: peer.service, rpc.system.name and URL hosts name external targets, db.system values are aliased to one",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [
			dropViews(
				"service_map_db_edges_hourly_mv",
				"service_map_db_edges_minutely_mv",
				"service_map_db_query_shapes_hourly_mv",
				"service_external_edges_hourly_mv",
			),
		],
		plan: [
			[
				"rebuild-dependency-edge-views",
				"Drop and recreate the three database edge views and the external edge view so new spans are keyed on the canonical db.system and on peer.service, rpc.system.name and URL hosts",
			],
		],
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "service_map_db_edges_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows are untouched and keep the db.system spelling their span sent; the read maps it to the canonical value, so they merge with rows the rebuilt view writes.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 365,
			},
			{
				name: "service_map_db_edges_minutely",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows are untouched, FirstInsertedAt included, so the minute tier's coverage start does not move; the read maps a stored db.system to the canonical value.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 30,
			},
			{
				name: "service_map_db_query_shapes_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows are untouched and keep the db.system spelling their span sent; the database panel filters on the canonical value of a stored row.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 365,
			},
			{
				name: "service_external_edges_hourly",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Existing rows are untouched: hours materialized before the migration hold no peer.service, URL-host or net.peer.name targets and type rpc.system.name spans as http. The rebuilt view writes them from the migration forward, and the old rows age out with the table's TTL.",
				preservationInterval: "from the migration forward",
				sourceRetentionDays: 30,
				targetRetentionDays: 365,
			},
		],
	},
	{
		// metric_catalog's four views are dropped so the bootstrap recreates them writing Temporalities;
		// it also creates metric_resources, its views and the ten new attribute rollup views.
		// Nothing is backfilled: each read falls back for the hours before.
		slug: "metric-catalog-key-rollups",
		description:
			"Metric temporality in the catalog, label and resource key rollups for every signal, and metric_resources",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("metric_catalog", [["Temporalities", "SimpleAggregateFunction(groupBitOr, UInt8)"]]),
			dropViews(
				"metric_catalog_sum_mv",
				"metric_catalog_gauge_mv",
				"metric_catalog_histogram_mv",
				"metric_catalog_exp_histogram_mv",
			),
		],
		plan: [
			[
				"add-metric-catalog-temporalities",
				"Add Temporalities to metric_catalog and recreate its four views via the v76 bootstrap",
			],
			[
				"create-metric-resources-and-key-views",
				"Create metric_resources with its four views, and the views that feed gauge, histogram and exponential histogram labels and log and metric resource keys into the attribute rollups, via the v72 bootstrap",
			],
		],
		dispositions: [
			{
				name: "metric_catalog",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Temporalities is added with a 0 default; existing hours keep every value and name no temporality, which the read answers from the metric's raw points.",
			},
			{
				name: "metric_resources",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Created empty; no existing table is read or rewritten. target_info reads raw points until its views write their first row.",
			},
			{
				name: "attribute_keys_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows are untouched; the new views add gauge, histogram and exponential histogram labels and log and metric resource keys from the rows ingested after them.",
			},
			{
				name: "attribute_values_hourly",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows are untouched; the new views add their values from the rows ingested after them, under the same cardinality bound; the log and metric resource scopes also leave out per-instance keys.",
			},
		],
	},
	{
		// Metadata-only column adds on the two raw tables. Nothing is backfilled: a row from before
		// reads NULL (unknown) for the counts, the flags and the observed time, and computes its
		// EventName from the `event.name` attribute it already stores.
		slug: "span-log-fidelity",
		description:
			"Span flags and dropped counts on traces; the observed time, event name and dropped attribute count on logs",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("traces", [
				["Flags", "Nullable(UInt32)"],
				["DroppedAttributesCount", "Nullable(UInt32)"],
				["DroppedEventsCount", "Nullable(UInt32)"],
				["DroppedLinksCount", "Nullable(UInt32)"],
			]),
			addColumns("logs", [
				["ObservedTimestamp", "Nullable(DateTime64(9))"],
				["EventName", "LowCardinality(String) DEFAULT LogAttributes['event.name']"],
				["DroppedAttributesCount", "Nullable(UInt32)"],
			]),
		],
		plan: [
			[
				"add-span-log-fidelity-columns",
				"Add Flags and the three dropped counts to traces, and ObservedTimestamp, EventName and DroppedAttributesCount to logs",
			],
		],
		verifies: "Verify the v77 physical schema and retained raw telemetry counts",
		dispositions: [
			{
				name: "traces",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"Four nullable columns are added as metadata only; no part is rewritten and the row count is verified unchanged. A span stored before reads NULL for each: what its SDK dropped is not known.",
			},
			{
				name: "logs",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"Three columns are added as metadata only; no part is rewritten and the row count is verified unchanged. A record stored before reads NULL for its observed time and dropped count, and its EventName from the event.name attribute it holds.",
			},
		],
	},
	{
		// Two columns on the GenAI span index and its view recreated to fill them. Nothing is
		// backfilled: a row from before reads '' for both, which the facets drop and no filter matches.
		slug: "ai-trace-index-provider-operation",
		description: "Add the GenAI provider and operation to ai_trace_index",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("ai_trace_index", [
				["Provider", "LowCardinality(String)"],
				["Operation", "LowCardinality(String)"],
			]),
			dropViews("ai_trace_index_mv"),
		],
		plan: [
			[
				"add-ai-trace-index-provider-operation",
				"Add Provider and Operation to ai_trace_index and recreate ai_trace_index_mv so new GenAI spans carry both",
			],
		],
		verifies: "Verify the v78 physical schema and retained raw telemetry counts",
		dispositions: [
			{
				name: "ai_trace_index",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Two columns are added as metadata only and the view is recreated; every existing row is kept and reads '' for the provider and the operation, so it is in no such facet and matches no such filter.",
			},
		],
	},
	{
		// The error and lineage views are recreated with the same expressions in nested steps:
		// every hash and label is the same. No column change; nothing is backfilled.
		slug: "error-view-steps",
		description:
			"Recreate the error_events and lineage views so they derive the fingerprint in nested steps",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [
			dropViews("error_events_mv", "error_events_by_time_mv", "error_fingerprint_lineage_mv"),
		],
		plan: [
			[
				"rebuild-error-events-views",
				"Drop and recreate the error-events and lineage views so they derive the fingerprint in nested steps",
			],
		],
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows are untouched, and new occurrences hash and label exactly as before.",
				...ERROR_RETENTION,
			},
			{
				name: "error_events_by_time",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"Existing rows are untouched, and new occurrences hash and label exactly as before.",
				...ERROR_RETENTION,
			},
		],
	},
	{
		// Metadata-only column add. Nothing is backfilled: a span from before computes its
		// environment from the resource attributes it already stores.
		slug: "traces-deployment-env",
		description: "The deployment environment as a column on traces",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("traces", [
				[
					"DeploymentEnv",
					"LowCardinality(String) DEFAULT coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment'])",
				],
			]),
		],
		plan: [
			[
				"add-traces-deployment-env",
				"Add DeploymentEnv to traces, computed from its resource attributes",
			],
		],
		verifies: "Verify the v80 physical schema and retained raw telemetry counts",
		dispositions: [
			{
				name: "traces",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"One column is added as metadata only; no part is rewritten and the row count is verified unchanged. A span stored before reads its environment from the resource attributes it holds.",
			},
		],
	},
	{
		// Metadata-only column add. Nothing is backfilled: a record from before computes its
		// environment from the resource attributes it already stores.
		slug: "logs-deployment-env",
		description: "The deployment environment as a column on logs",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			addColumns("logs", [
				[
					"DeploymentEnv",
					"LowCardinality(String) DEFAULT coalesce(nullIf(ResourceAttributes['deployment.environment.name'], ''), ResourceAttributes['deployment.environment'])",
				],
			]),
		],
		plan: [
			["add-logs-deployment-env", "Add DeploymentEnv to logs, computed from its resource attributes"],
		],
		verifies: "Verify the v81 physical schema and retained raw telemetry counts",
		dispositions: [
			{
				name: "logs",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee:
					"One column is added as metadata only; no part is rewritten and the row count is verified unchanged. A record stored before reads its environment from the resource attributes it holds.",
			},
		],
	},
	{
		slug: "gcp-metrics-hourly",
		description: "gcp_metrics_hourly and its two views: hourly Google Cloud series for the infra pages",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [],
		afterBootstrap: [backfill(...GCP_METRICS_HOURLY_BACKFILL)],
		plan: [
			[
				"create-gcp-metrics-hourly",
				"Create gcp_metrics_hourly and its two views via the v82 bootstrap and backfill it from retained gcp.* sum and gauge points",
			],
		],
		dispositions: [
			{
				name: "gcp_metrics_hourly",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Rebuilt from every gcp.* point metrics_sum and metrics_gauge retain, except the per-statement metrics, then filled forward by its views.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 90,
				targetRetentionDays: 90,
			},
		],
	},
	{
		// Metadata-only column add, and the view that fills it recreated. Nothing is backfilled:
		// a row from before holds 0, which the lineage view reads as no previous hash.
		slug: "error-previous-fingerprint",
		description: "Keep each error's previous fingerprint hash on error_events",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [
			dropViews("error_events_mv"),
			addColumns("error_events", [["PreviousFingerprintHash", "UInt64 DEFAULT 0"]]),
		],
		plan: [
			[
				"add-previous-fingerprint-hash",
				"Add PreviousFingerprintHash to error_events and recreate its view to fill it",
			],
		],
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee:
					"The column is added with a 0 default; existing rows keep every value, and new occurrences hash and label exactly as before.",
				...ERROR_RETENTION,
			},
		],
	},
	{
		// Two error views now read error_events instead of traces, under new names. No column
		// change; nothing is backfilled.
		slug: "error-views-cascade",
		description: "Fill error_events_by_time and the lineage table from error_events instead of traces",
		clonedBefore: "the views are replaced",
		beforeBootstrap: [dropViews("error_events_by_time_mv", "error_fingerprint_lineage_mv")],
		plan: [
			[
				"cascade-error-views",
				"Drop the time-ordered and lineage views over traces and create them over error_events",
			],
		],
		dispositions: [
			TRACES_UNDER_REPLACED_VIEWS,
			{
				name: "error_events_by_time",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee: "Existing rows are untouched; new ones hold the same values as before.",
				...ERROR_RETENTION,
			},
			{
				name: "error_fingerprint_lineage",
				classification: "derived",
				disposition: "preserve-exact",
				guarantee: "Existing rows are untouched; new ones hold the same values as before.",
				preservationInterval: "error retention horizon",
				sourceRetentionDays: 90,
				targetRetentionDays: 30,
			},
		],
	},
	{
		slug: "span-calls-hourly",
		description:
			"span_calls_hourly and its view: hourly span-metrics calls that count restarts, new series and delta points",
		clonedBefore: "any DDL runs",
		beforeBootstrap: [],
		afterBootstrap: [backfill(...SPAN_CALLS_HOURLY_BACKFILL)],
		plan: [
			[
				"create-span-calls-hourly",
				"Create span_calls_hourly and its view via the v85 bootstrap and backfill it from retained span-metrics calls points",
			],
		],
		dispositions: [
			{
				name: "span_calls_hourly",
				classification: "derived",
				disposition: "rebuild-within-retention-horizon",
				guarantee:
					"Rebuilt from every span-metrics calls point metrics_sum retains, then filled forward by its view.",
				preservationInterval: "source retention horizon",
				sourceRetentionDays: 90,
				targetRetentionDays: 90,
			},
		],
	},
	// local-schema:bump appends the next step above this line.
]

export const LOCAL_STORE_STEPS: ReadonlyArray<StepSpec> = stepSpecs(STEP_ROWS)
