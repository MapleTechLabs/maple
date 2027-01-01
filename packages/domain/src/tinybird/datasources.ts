import { column, defineDatasource, engine, type InferRow, t } from "@maple-dev/effect-orm/tinybird"
import * as CH from "@maple-dev/effect-orm/clickhouse"
import { OrgId, type SloLatencyThresholdMs, SpanId, TraceId } from "@maple/primitives"
import { DEFAULT_RETENTION_DAYS, type RetentionSignal } from "../retention"
import { DEPLOYMENT_ENV_SQL } from "./semconv-renames"
import {
	EVENTS_RETENTION_COLUMN_FORWARD,
	PRODUCT_EVENTS_FORWARD_QUERY,
	RETENTION_COLUMN_FORWARD,
	RETENTION_REPARTITION_FORWARD,
} from "./retention-rollout"

/**
 * A `DateTime` column queried as a `DateTime.Utc`. ClickHouse sends the
 * tz-less UTC string; the column's codec reads it as UTC, and comparisons
 * encode a `DateTime.Utc` back to that literal. The datafile type and the
 * ingested row stay the string, so switching a column changes no schema.
 */
export const utcDateTime = () => t.dateTime().brand(CH.dateTime.schema)

/** `utcDateTime` for `DateTime64(precision)`; reads keep milliseconds. */
export const utcDateTime64 = (precision: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9) =>
	t.dateTime64(precision).brand(CH.dateTime64.schema)

/**
 * The time bucket in the sort keys of `traces` and the service-map span tables,
 * and `trace_index.Bucket`. A trace-id read matches `(ServiceName, <this>, TraceId)`
 * (or `(<this>, TraceId)`) against the index, so the expression must stay
 * byte-identical in all of them.
 */
export const TRACE_BUCKET_FN = "toStartOfFiveMinutes"
/** The width of that bucket. A reader bounding `trace_index.Bucket` by time allows for it. */
export const TRACE_BUCKET_MINUTES = 5
export const TRACE_BUCKET_EXPR = `${TRACE_BUCKET_FN}(Timestamp)`

/** How long `ci_runs` and `ci_jobs` keep a run. */
export const CI_TTL_DAYS = 365

/**
 * Days a raw row is stored for, stamped by the ingest gateway from its source's policy. A writer
 * that leaves it out gets the signal's default period.
 */
const retentionDaysColumn = (signal: RetentionSignal) =>
	column(t.uint16().default(DEFAULT_RETENTION_DAYS[signal]), { jsonPath: "$.retention_days" })

/**
 * The source's `events` period on a row a view turns into a `product_events` row. The row's own
 * `RetentionDays` is its traces or sessions period, the wrong one for the event.
 */
const eventsRetentionDaysColumn = () =>
	column(t.uint16().default(DEFAULT_RETENTION_DAYS.events), { jsonPath: "$.events_retention_days" })

/** A span projection's copy of its span's `RetentionDays`, so the row expires with the span. */
const spanRetentionDaysColumn = () => t.uint16().default(DEFAULT_RETENTION_DAYS.traces)

/**
 * Storage for a table whose rows carry `RetentionDays`: each partition holds one period and one
 * day, so TTL drops it whole once that day is past its period and never rewrites a row.
 */
const rowRetentionStorage = (timeColumn: string) => ({
	partitionKey: `(RetentionDays, toDate(${timeColumn}))`,
	ttl: `toDate(${timeColumn}) + toIntervalDay(RetentionDays)`,
	settings: { ttl_only_drop_parts: 1 },
})

/**
 * An OTLP `dropped_*_count`. Nullable, so a row from before the column reads as unknown: a default
 * of 0 would claim nothing was dropped. Parts without the column store nothing for it.
 */
const droppedCountColumn = (jsonPath: string) => column(t.uint32().nullable(), { jsonPath })

/** `logs.EventName`: the `event.name` attribute the gateway stores the record's event name in. */
export const LOG_EVENT_NAME_EXPR = "LogAttributes['event.name']"

/**
 * OpenTelemetry logs datasource
 * Matches the official OpenTelemetry Collector Tinybird exporter format
 */
export const logs = defineDatasource("logs", {
	tenantColumn: "OrgId",
	description: "This is a table that contains the logs from the OpenTelemetry Collector.",
	schema: {
		OrgId: column(t.string().lowCardinality().brand(OrgId), {
			jsonPath: "$.resource_attributes.maple_org_id",
		}),
		Timestamp: column(utcDateTime64(9), { jsonPath: "$.timestamp" }),
		TimestampTime: column(utcDateTime(), { jsonPath: "$.timestamp" }),
		TraceId: column(t.string(), { jsonPath: "$.trace_id" }),
		SpanId: column(t.string(), { jsonPath: "$.span_id" }),
		TraceFlags: column(t.uint8(), { jsonPath: "$.flags" }),
		SeverityText: column(t.string().lowCardinality(), {
			jsonPath: "$.severity_text",
		}),
		SeverityNumber: column(t.uint8(), { jsonPath: "$.severity_number" }),
		ServiceName: column(t.string().lowCardinality(), {
			jsonPath: "$.service_name",
		}),
		Body: column(t.string(), { jsonPath: "$.body" }),
		ResourceSchemaUrl: column(t.string(), {
			jsonPath: "$.resource_schema_url",
		}),
		ResourceAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.resource_attributes",
		}),
		ScopeSchemaUrl: column(t.string(), { jsonPath: "$.scope_schema_url" }),
		ScopeName: column(t.string(), { jsonPath: "$.scope_name" }),
		ScopeVersion: column(t.string(), { jsonPath: "$.scope_version" }),
		ScopeAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.scope_attributes",
		}),
		LogAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.log_attributes",
		}),
		RetentionDays: retentionDaysColumn("logs"),
		/**
		 * When an OpenTelemetry component first saw the record: the sender's `ObservedTimestamp`, or
		 * the gateway's receive time when the sender set none. NULL on a row written before the column.
		 * `Timestamp` is the record's own time, else this one (`docs/otel-coverage-roadmap.md`, L8).
		 */
		ObservedTimestamp: column(utcDateTime64(9).nullable(), { jsonPath: "$.observed_timestamp" }),
		/**
		 * The record's event name as stored: its OTLP `EventName`, unless the emitter set an
		 * `event.name` attribute of its own. Computed from the attribute, so every writer and every
		 * row from before the column reads the same value.
		 */
		EventName: t.string().lowCardinality().defaultExpr(LOG_EVENT_NAME_EXPR),
		/** Attributes the SDK dropped from the record. NULL (unknown) before the column, never 0. */
		DroppedAttributesCount: droppedCountColumn("$.dropped_attributes_count"),
		/** As on `traces`: a filter on it does not read the whole attribute map. */
		DeploymentEnv: t.string().lowCardinality().defaultExpr(DEPLOYMENT_ENV_SQL),
		// The `*AttributeItems` search arrays are ClickHouse-only: see
		// `clickhouse/clickhouse-only-columns.ts`.
	},
	// `TraceId` is not in the sorting key and a trace spans many services (so
	// `ServiceName` isn't fixed either) — a `WHERE TraceId = ...` lookup would
	// otherwise scan whole daily partitions. The bloom filter lets ClickHouse
	// skip granules that don't contain the trace, mirroring `traces.idx_trace_id`.
	indexes: [
		{
			name: "idx_trace_id",
			expr: "TraceId",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
		{
			name: "idx_resource_attr_keys",
			expr: "mapKeys(ResourceAttributes)",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
		{
			name: "idx_resource_attr_vals",
			expr: "mapValues(ResourceAttributes)",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
		{
			name: "idx_scope_attr_keys",
			expr: "mapKeys(ScopeAttributes)",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
		{
			name: "idx_scope_attr_vals",
			expr: "mapValues(ScopeAttributes)",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
		{
			name: "idx_log_attr_keys",
			expr: "mapKeys(LogAttributes)",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
		{
			name: "idx_log_attr_vals",
			expr: "mapValues(LogAttributes)",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
		{
			name: "idx_lower_body",
			expr: "lower(Body)",
			type: "tokenbf_v1(32768, 3, 0)",
			granularity: 8,
		},
	],
	engine: engine.mergeTree({
		...rowRetentionStorage("TimestampTime"),
		sortingKey: ["OrgId", "toStartOfFiveMinutes(Timestamp)", "ServiceName", "Timestamp"],
	}),
})

export type LogsRow = InferRow<typeof logs>

/**
 * Sampling weight expression. Resolution priority:
 *   1. Explicit `SpanAttributes['SampleRate']` (collector-set, takes precedence)
 *   2. W3C TraceState `th:<hex>` threshold sampling
 *   3. Default 1.0 (unsampled)
 *
 * The query engine sums this column directly (`sum(SampleRate)`) to compute
 * sampling-aware throughput, so the SQL math here is load-bearing for the
 * dashboard's "Estimated" series.
 */
const SAMPLE_RATE_EXPR =
	"multiIf(" +
	"SpanAttributes['SampleRate'] != '' AND toFloat64OrZero(SpanAttributes['SampleRate']) >= 1.0, " +
	"toFloat64OrZero(SpanAttributes['SampleRate']), " +
	"match(TraceState, 'th:[0-9a-f]+'), " +
	"1.0 / greatest(" +
	"1.0 - reinterpretAsUInt64(reverse(unhex(rightPad(extract(TraceState, 'th:([0-9a-f]+)'), 16, '0')))) / pow(2.0, 64), " +
	"0.0001" +
	"), " +
	"1.0" +
	")"

const IS_ENTRY_POINT_EXPR = "if(SpanKind IN ('Server', 'Consumer') OR ParentSpanId = '', 1, 0)"

/**
 * OpenTelemetry traces datasource
 * Matches the official OpenTelemetry Collector Tinybird exporter format
 */
export const traces = defineDatasource("traces", {
	tenantColumn: "OrgId",
	description: "A table that contains trace data from OpenTelemetry in Tinybird format.",
	schema: {
		OrgId: column(t.string().lowCardinality().brand(OrgId), {
			jsonPath: "$.resource_attributes.maple_org_id",
		}),
		Timestamp: column(utcDateTime64(9), { jsonPath: "$.start_time" }),
		TraceId: column(t.string(), { jsonPath: "$.trace_id" }),
		SpanId: column(t.string(), { jsonPath: "$.span_id" }),
		ParentSpanId: column(t.string(), { jsonPath: "$.parent_span_id" }),
		TraceState: column(t.string(), { jsonPath: "$.trace_state" }),
		SpanName: column(t.string().lowCardinality(), { jsonPath: "$.span_name" }),
		SpanKind: column(t.string().lowCardinality(), { jsonPath: "$.span_kind" }),
		ServiceName: column(t.string().lowCardinality(), {
			jsonPath: "$.service_name",
		}),
		ResourceSchemaUrl: column(t.string(), {
			jsonPath: "$.resource_schema_url",
		}),
		ResourceAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.resource_attributes",
		}),
		ScopeSchemaUrl: column(t.string(), { jsonPath: "$.scope_schema_url" }),
		ScopeName: column(t.string(), { jsonPath: "$.scope_name" }),
		ScopeVersion: column(t.string(), { jsonPath: "$.scope_version" }),
		ScopeAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.scope_attributes",
		}),
		Duration: column(t.uint64().default(0), { jsonPath: "$.duration" }),
		StatusCode: column(t.string().lowCardinality(), {
			jsonPath: "$.status_code",
		}),
		StatusMessage: column(t.string(), { jsonPath: "$.status_message" }),
		SpanAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.span_attributes",
		}),
		EventsTimestamp: column(t.array(utcDateTime64(9)), {
			jsonPath: "$.events_timestamp[:]",
		}),
		EventsName: column(t.array(t.string().lowCardinality()), {
			jsonPath: "$.events_name[:]",
		}),
		EventsAttributes: column(t.array(t.map(t.string().lowCardinality(), t.string())), {
			jsonPath: "$.events_attributes[:]",
		}),
		LinksTraceId: column(t.array(t.string()), {
			jsonPath: "$.links_trace_id[:]",
		}),
		LinksSpanId: column(t.array(t.string()), {
			jsonPath: "$.links_span_id[:]",
		}),
		LinksTraceState: column(t.array(t.string()), {
			jsonPath: "$.links_trace_state[:]",
		}),
		LinksAttributes: column(t.array(t.map(t.string().lowCardinality(), t.string())), {
			jsonPath: "$.links_attributes[:]",
		}),
		/**
		 * Sampling weight per span. >= 1.0 means "this stored row represents
		 * SampleRate population spans". Used by `quantilesTDigestWeighted`,
		 * `sumIf(SampleRate, ...)` etc. for sample-aware aggregations.
		 */
		SampleRate: t.float64().defaultExpr(SAMPLE_RATE_EXPR),
		/**
		 * Entry-point predicate as a queryable dimension. True for spans that
		 * begin a request from the perspective of the receiving service:
		 * Server/Consumer kinds, or any root span (ParentSpanId = '').
		 */
		IsEntryPoint: t.uint8().defaultExpr(IS_ENTRY_POINT_EXPR),
		RetentionDays: retentionDaysColumn("traces"),
		EventsRetentionDays: eventsRetentionDaysColumn(),
		/**
		 * OTLP span flags: the W3C trace flags in bits 0-7, then whether the parent is known to be
		 * remote (bit 8) and is remote (bit 9). NULL (unknown) on a row written before the column.
		 */
		Flags: column(t.uint32().nullable(), { jsonPath: "$.flags" }),
		/** What the SDK dropped at its limits. NULL (unknown) before the columns, never 0. */
		DroppedAttributesCount: droppedCountColumn("$.dropped_attributes_count"),
		DroppedEventsCount: droppedCountColumn("$.dropped_events_count"),
		DroppedLinksCount: droppedCountColumn("$.dropped_links_count"),
		/**
		 * The deployment environment, so a filter on it does not read the whole attribute map. Computed:
		 * a part from before the column reads it from the map, and gets no faster.
		 */
		DeploymentEnv: t.string().lowCardinality().defaultExpr(DEPLOYMENT_ENV_SQL),
		// The `*AttributeItems` search arrays are ClickHouse-only: see
		// `clickhouse/clickhouse-only-columns.ts`.
	},
	...EVENTS_RETENTION_COLUMN_FORWARD,
	indexes: [
		{
			name: "idx_trace_id",
			expr: "TraceId",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
		{
			// SpanName left the sort key; this keeps rare-name filters pruning granules.
			name: "idx_span_name",
			expr: "SpanName",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
		{
			name: "idx_span_attr_keys",
			expr: "mapKeys(SpanAttributes)",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
		{
			name: "idx_span_attr_vals",
			expr: "mapValues(SpanAttributes)",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
		{
			name: "idx_resource_attr_keys",
			expr: "mapKeys(ResourceAttributes)",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
		{
			name: "idx_resource_attr_vals",
			expr: "mapValues(ResourceAttributes)",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
		{
			name: "idx_scope_attr_keys",
			expr: "mapKeys(ScopeAttributes)",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
		{
			name: "idx_scope_attr_vals",
			expr: "mapValues(ScopeAttributes)",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
	],
	// A trace's spans sit together inside each (service, 5-minute) bucket, so a
	// trace-id read through `trace_index` seeks a few granules. Measured
	// 2026-10-19 against the prod workload: `docs/warehouse-rollups.md`.
	engine: engine.mergeTree({
		...rowRetentionStorage("Timestamp"),
		sortingKey: ["OrgId", "ServiceName", TRACE_BUCKET_EXPR, "TraceId"],
	}),
})

export type TracesRow = InferRow<typeof traces>

export const serviceUsage = defineDatasource("service_usage", {
	tenantColumn: "OrgId",
	description:
		"Aggregated usage statistics per service per hour. Uses SummingMergeTree for efficient incremental updates from multiple materialized views.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		ServiceName: t.string().lowCardinality(),
		Hour: utcDateTime(),
		LogCount: t.uint64(),
		LogSizeBytes: t.uint64(),
		TraceCount: t.uint64(),
		TraceSizeBytes: t.uint64(),
		SumMetricCount: t.uint64(),
		SumMetricSizeBytes: t.uint64(),
		GaugeMetricCount: t.uint64(),
		GaugeMetricSizeBytes: t.uint64(),
		HistogramMetricCount: t.uint64(),
		HistogramMetricSizeBytes: t.uint64(),
		ExpHistogramMetricCount: t.uint64(),
		ExpHistogramMetricSizeBytes: t.uint64(),
		// Continuous profiling (migration 0068, appended last). Hours written before it hold 0.
		ProfileRowCount: t.uint64().default(0),
		ProfileSizeBytes: t.uint64().default(0),
	},
	// A rebuild refills from the live table: the source tables keep 14 to 90 days, this one 365.
	forwardQuery: `SELECT *`,
	// Monthly in Tinybird only: one partition made a rebuild's cleanup too large to commit there
	// (`TINYBIRD_ONLY_PARTITIONS`).
	engine: engine.summingMergeTree({
		partitionKey: "toYYYYMM(Hour)",
		sortingKey: ["OrgId", "ServiceName", "Hour"],
		ttl: "Hour + INTERVAL 365 DAY",
	}),
})

export type ServiceUsageRow = InferRow<typeof serviceUsage>

/**
 * Per-source ingestion volume per hour, keyed by the `maple_source_id` resource
 * attribute the gateway stamps (the public `src_` id). Read by
 * `sourceUsageHourlyQuery` and `sourceUsageTotalsQuery` (source-usage.ts).
 */
export const sourceUsageHourly = defineDatasource("source_usage_hourly", {
	tenantColumn: "OrgId",
	description:
		"Hourly span, log and metric data point counts with estimated bytes per source (maple_source_id). Uses SummingMergeTree, populated by materialized views.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		SourceId: t.string(),
		Hour: utcDateTime(),
		SpanCount: t.uint64(),
		SpanSizeBytes: t.uint64(),
		LogCount: t.uint64(),
		LogSizeBytes: t.uint64(),
		MetricCount: t.uint64(),
		MetricSizeBytes: t.uint64(),
	},
	...RETENTION_REPARTITION_FORWARD,
	// Unpartitioned like service_usage: one row per source-hour stays tiny. 90 days
	// matches the minutely-tier retention; reads only cover the last 24 hours.
	engine: engine.summingMergeTree({
		sortingKey: ["OrgId", "SourceId", "Hour"],
		ttl: "Hour + INTERVAL 90 DAY",
	}),
})

export type SourceUsageHourlyRow = InferRow<typeof sourceUsageHourly>

/**
 * Lightweight projection of traces for service map JOIN queries.
 * Pre-extracts deployment.environment from Map columns.
 * Sorted by the trace bucket first, so the join's time filters (one rollup
 * hour, the live branch's partial hours) read only those buckets; trace-id
 * reads seek through `trace_index` with `inServiceMapSpans`.
 * Populated by materialized view, not direct ingestion.
 */
export const serviceMapSpans = defineDatasource("service_map_spans", {
	tenantColumn: "OrgId",
	description:
		"Lightweight projection of traces for service map JOIN queries. Pre-extracts deployment.environment from Map columns. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Timestamp: utcDateTime(),
		TraceId: t.string(),
		SpanId: t.string(),
		ParentSpanId: t.string(),
		ServiceName: t.string().lowCardinality(),
		SpanKind: t.string().lowCardinality(),
		Duration: t.uint64(),
		StatusCode: t.string().lowCardinality(),
		TraceState: t.string(),
		DeploymentEnv: t.string().lowCardinality(),
		RetentionDays: spanRetentionDaysColumn(),
	},
	...RETENTION_COLUMN_FORWARD,
	engine: engine.mergeTree({
		...rowRetentionStorage("Timestamp"),
		sortingKey: ["OrgId", TRACE_BUCKET_EXPR, "TraceId", "SpanId"],
	}),
})

export type ServiceMapSpansRow = InferRow<typeof serviceMapSpans>

/**
 * Server/Consumer spans with ParentSpanId for efficient service map child-side JOIN lookups.
 * Pre-filters to only Server/Consumer spans with a parent at write time,
 * sorted like `service_map_spans` so the join's time filters prune both sides.
 * Populated by materialized view, not direct ingestion.
 */
export const serviceMapChildren = defineDatasource("service_map_children", {
	tenantColumn: "OrgId",
	description:
		"Server/Consumer spans with ParentSpanId for efficient service map child-side JOIN lookups. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Timestamp: utcDateTime(),
		TraceId: t.string(),
		ParentSpanId: t.string(),
		ServiceName: t.string().lowCardinality(),
		SpanKind: t.string().lowCardinality(),
		Duration: t.uint64(),
		StatusCode: t.string().lowCardinality(),
		TraceState: t.string(),
		DeploymentEnv: t.string().lowCardinality(),
		RetentionDays: spanRetentionDaysColumn(),
	},
	...RETENTION_COLUMN_FORWARD,
	engine: engine.mergeTree({
		...rowRetentionStorage("Timestamp"),
		sortingKey: ["OrgId", TRACE_BUCKET_EXPR, "TraceId", "ParentSpanId"],
	}),
})

export type ServiceMapChildrenRow = InferRow<typeof serviceMapChildren>

/**
 * Events-API ingress bridge for the scheduled service-map rollup.
 *
 * Tinybird requires JSONPaths for direct NDJSON ingestion, but rejects
 * AggregateFunction/SimpleAggregateFunction columns in a datasource that has
 * JSONPaths. Keep the API-facing schema plain and discard its rows after the
 * `service_map_edges_hourly_ingest_mv` insert trigger forwards them to the
 * aggregate target below.
 */
export const serviceMapEdgesHourlyIngest = defineDatasource("service_map_edges_hourly_ingest", {
	tenantColumn: "OrgId",
	description:
		"Zero-retention Events API ingress bridge for scheduled service-map edge rollups. A materialized view forwards each insert to service_map_edges_hourly.",
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		SourceService: t.string().lowCardinality(),
		TargetService: t.string(),
		DeploymentEnv: t.string().lowCardinality(),
		CallCount: t.uint64(),
		ErrorCount: t.uint64(),
		DurationSumMs: t.float64(),
		MaxDurationMs: t.float64(),
		SampledSpanCount: t.uint64(),
		UnsampledSpanCount: t.uint64(),
		SampleRateSum: t.float64(),
	},
	engine: engine.null(),
})

export type ServiceMapEdgesHourlyIngestRow = InferRow<typeof serviceMapEdgesHourlyIngest>

/**
 * Pre-aggregated hourly service-to-service edges for the service map.
 * One row per (OrgId, Hour, SourceService, TargetService, DeploymentEnv) so the
 * service map query reads ~hundreds of hourly rows instead of millions of
 * individual spans. Uses AggregatingMergeTree with SimpleAggregateFunction
 * columns for correct incremental merging of sum/max aggregates.
 *
 * The scheduled hourly rollup computes the cross-span join and writes its
 * completed result to `service_map_edges_hourly_ingest`. The ingress bridge's
 * materialized view forwards the rows here. This target is never ingested
 * through the Events API, so it must not declare JSONPaths.
 */
export const serviceMapEdgesHourly = defineDatasource("service_map_edges_hourly", {
	tenantColumn: "OrgId",
	description:
		"Pre-aggregated hourly service-to-service edges for the service map. Uses AggregatingMergeTree for incremental aggregation. Populated from the scheduled rollup through a Null-engine ingress bridge.",
	jsonPaths: false,
	// Preserve the already-materialized annual history while this existing
	// datasource evolves from an Events API target into an MV target. Without
	// an explicit forward query, Tinybird may choose the new Null source for a
	// rebuild; it intentionally contains no historical rows.
	forwardQuery: "SELECT *",
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		SourceService: t.string().lowCardinality(),
		TargetService: t.string(),
		DeploymentEnv: t.string().lowCardinality(),
		CallCount: t.simpleAggregateFunction("sum", t.uint64()),
		ErrorCount: t.simpleAggregateFunction("sum", t.uint64()),
		DurationSumMs: t.simpleAggregateFunction("sum", t.float64()),
		MaxDurationMs: t.simpleAggregateFunction("max", t.float64()),
		SampledSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		UnsampledSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		SampleRateSum: t.simpleAggregateFunction("sum", t.float64()),
	},
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Hour)",
		sortingKey: ["OrgId", "Hour", "DeploymentEnv", "SourceService", "TargetService"],
		ttl: "toDate(Hour) + INTERVAL 365 DAY",
	}),
})

export type ServiceMapEdgesHourlyRow = InferRow<typeof serviceMapEdgesHourly>

/**
 * Pre-aggregated hourly service-to-database edges for the service map.
 * Aggregates Client/Producer spans with `db.system.name` set at write time so
 * the service map's database-node query reads ~hundreds of rows per window instead
 * of millions of individual spans. Mirrors `service_map_edges_hourly` in
 * structure; one row per (OrgId, Hour, ServiceName, DbSystem, DbNamespace,
 * DeploymentEnv), where `DbNamespace` is the best-available database identity
 * (see `DB_NAMESPACE_ATTR_SQL`) so distinct databases of the same system get
 * distinct service-map nodes. Populated by materialized view, not direct ingestion.
 */
export const serviceMapDbEdgesHourly = defineDatasource("service_map_db_edges_hourly", {
	tenantColumn: "OrgId",
	description:
		"Pre-aggregated hourly service-to-database edges (one row per service/db.system.name/db.namespace) for the service map's database-node query. Uses AggregatingMergeTree for incremental aggregation. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		DbSystem: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
		CallCount: t.simpleAggregateFunction("sum", t.uint64()),
		ErrorCount: t.simpleAggregateFunction("sum", t.uint64()),
		DurationSumMs: t.simpleAggregateFunction("sum", t.float64()),
		MaxDurationMs: t.simpleAggregateFunction("max", t.float64()),
		SampledSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		UnsampledSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		SampleRateSum: t.simpleAggregateFunction("sum", t.float64()),
		DbNamespace: t.string().lowCardinality(),
		// Sample-weighted t-digest of Duration (nanoseconds), so the map's database
		// nodes can show a real p95 instead of the max they showed for months.
		// Same state type and weight expression as
		// `service_map_db_query_shapes_hourly.DurationQuantiles`, which the detail
		// panel already merges — the node and the panel therefore finalize the
		// identical statistic off the identical spans.
		//
		// Added by migration 0022. Buckets sealed before it hold an empty state,
		// which merges to nothing; the read path reports 0 and the UI falls back to
		// the max, labelled as a max. Not backfilled: raw `traces` keeps 30 days
		// against this table's 365, so a backfill could only ever repair a twelfth
		// of the window.
		DurationQuantiles: t.aggregateFunction("quantilesTDigestWeighted(0.5, 0.95), UInt64", t.uint32()),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Hour)",
		// DbNamespace is a grouping dimension, so it must live in the sorting key —
		// AggregatingMergeTree collapses non-key, non-aggregate columns on merge.
		sortingKey: ["OrgId", "Hour", "DeploymentEnv", "ServiceName", "DbSystem", "DbNamespace"],
		ttl: "toDate(Hour) + INTERVAL 365 DAY",
	}),
})

export type ServiceMapDbEdgesHourlyRow = InferRow<typeof serviceMapDbEdgesHourly>

/**
 * Minute-grain twin of `service_map_db_edges_hourly`: the same keys, derivation
 * and measures the read uses, `Minute` for `Hour`. It drops the hourly table's
 * Sampled/UnsampledSpanCount (no query reads them) and adds `FirstInsertedAt`. It serves the partial hours at the ends of a map
 * window, which `serviceDbEdges` used to read from raw `traces` by decoding both
 * attribute maps of every Client span (24s and 30 GB for one heavy org's 12h map).
 *
 * Created without a backfill (`BACKFILL skip`): replaying 30 days of `traces`
 * through the view is the deploy-time burst we avoid. The read path finds where
 * this table's coverage starts (`FirstInsertedAt`) and keeps raw `traces` for
 * anything before it.
 * 30 days, like the raw tier it replaces: an older window has no raw edges either.
 */
export const serviceMapDbEdgesMinutely = defineDatasource("service_map_db_edges_minutely", {
	tenantColumn: "OrgId",
	description:
		"Pre-aggregated per-minute service-to-database edges for the partial hours at the ends of a service map window. Same keys and read measures as service_map_db_edges_hourly, plus FirstInsertedAt. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Minute: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		DbSystem: t.string().lowCardinality(),
		DbNamespace: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
		CallCount: t.simpleAggregateFunction("sum", t.uint64()),
		ErrorCount: t.simpleAggregateFunction("sum", t.uint64()),
		DurationSumMs: t.simpleAggregateFunction("sum", t.float64()),
		MaxDurationMs: t.simpleAggregateFunction("max", t.float64()),
		SampleRateSum: t.simpleAggregateFunction("sum", t.float64()),
		DurationQuantiles: t.aggregateFunction("quantilesTDigestWeighted(0.5, 0.95), UInt64", t.uint32()),
		// When the view first wrote this org's rows: coverage starts the minute after.
		// Insert time, not `Minute`: a late span with an old timestamp lands in a minute
		// whose earlier spans went into `traces` before the view existed.
		FirstInsertedAt: t.simpleAggregateFunction("min", utcDateTime()),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Minute)",
		sortingKey: ["OrgId", "Minute", "DeploymentEnv", "ServiceName", "DbSystem", "DbNamespace"],
		ttl: "toDate(Minute) + INTERVAL 30 DAY",
	}),
})

export type ServiceMapDbEdgesMinutelyRow = InferRow<typeof serviceMapDbEdgesMinutely>

/**
 * Pre-aggregated hourly database *query shapes* for the service map's database
 * detail panel ("Query Activity" + "Top Query Shapes"). One row per
 * (OrgId, Hour, ServiceName, DbSystem, DbNamespace, DeploymentEnv, QueryKey) where `QueryKey`
 * is the normalized query-shape signature (see `db-query-shape-sql.ts`). Lets the
 * panel read pre-aggregated rows instead of scanning raw span attributes +
 * computing per-row fingerprints over the whole window.
 *
 * `DurationQuantiles` stores a sample-weighted t-digest state so the panel keeps
 * true p50/p95 (finalize with
 * `quantilesTDigestWeightedMerge(0.5, 0.95)(DurationQuantiles)` → Array(Float64)
 * of [p50, p95] in nanoseconds). All `Estimated*`/`Weighted*` columns are
 * sample-rate corrected; raw `CallCount`/`ErrorCount` stay unweighted.
 * Populated by `service_map_db_query_shapes_hourly_mv`.
 */
export const serviceMapDbQuerySignaturesHourly = defineDatasource("service_map_db_query_shapes_hourly", {
	tenantColumn: "OrgId",
	description:
		"Pre-aggregated hourly database query shapes (one row per service/db.system/query-shape) for the service map's database detail panel. Uses AggregatingMergeTree with a sample-weighted t-digest state for true p50/p95. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		DbSystem: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
		// Normalized query-shape signature — NOT LowCardinality: bounded by the
		// number of distinct shapes per org (hundreds–low thousands), which is
		// above the LowCardinality sweet spot.
		QueryKey: t.string(),
		// Representative shape label / sample statement (SimpleAggregateFunction
		// `any` — one representative per merged group).
		QueryLabel: t.simpleAggregateFunction("any", t.string()),
		SampleStatement: t.simpleAggregateFunction("any", t.string()),
		CallCount: t.simpleAggregateFunction("sum", t.uint64()),
		ErrorCount: t.simpleAggregateFunction("sum", t.uint64()),
		EstimatedCount: t.simpleAggregateFunction("sum", t.float64()),
		EstimatedErrorCount: t.simpleAggregateFunction("sum", t.float64()),
		// Sample-weighted duration sum in ms: sum(Duration * SampleRate / 1e6).
		// Pair with EstimatedCount for a weighted average.
		WeightedDurationSumMs: t.simpleAggregateFunction("sum", t.float64()),
		// CH type sig: AggregateFunction(quantilesTDigestWeighted(0.5, 0.95), UInt64, UInt32)
		// (value type UInt64 smuggled into the func name — same trick as
		// traces_aggregates_hourly.DurationQuantiles — weight type UInt32 passed
		// explicitly). Quantiles returned in nanoseconds; divide by 1e6 for ms.
		DurationQuantiles: t.aggregateFunction("quantilesTDigestWeighted(0.5, 0.95), UInt64", t.uint32()),
		DbNamespace: t.string().lowCardinality(),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Hour)",
		// DbNamespace sits before QueryKey: the detail panel filters by
		// (ServiceName, DbSystem, DbNamespace) and aggregates over QueryKey.
		sortingKey: ["OrgId", "Hour", "DeploymentEnv", "ServiceName", "DbSystem", "DbNamespace", "QueryKey"],
		ttl: "toDate(Hour) + INTERVAL 365 DAY",
	}),
})

export type ServiceMapDbQuerySignaturesHourlyRow = InferRow<typeof serviceMapDbQuerySignaturesHourly>

/**
 * Pre-aggregated hourly service-to-external-target edges for the service detail
 * page's Dependencies tab (and, eventually, external nodes on the service map).
 *
 * One row per (OrgId, Hour, ServiceName, TargetType, TargetSystem, TargetName,
 * DeploymentEnv) — captures Client/Producer spans WITHOUT `db.system.name`
 * (those are in `service_map_db_edges_hourly`), keyed by what they're talking to:
 *
 *   - messaging: `messaging.system` + `messaging.destination.name` (legacy `messaging.destination`)
 *   - rpc: `rpc.system.name` (legacy `rpc.system`) + `rpc.service` or the service part of `rpc.method`
 *   - http: `server.address` / `net.peer.name` / `http.host` / host of `url.full` or `http.url` /
 *     `url.authority`, and `peer.service` when the span has no host
 *
 * First match wins in that order; the SQL is in `external-edge-sql.ts`.
 *
 * `TargetType` is LowCardinality(String) — not Enum8 — to match the
 * `alert_checks` pattern (forward-compat with potential direct ingestion paths
 * that don't support Enum8 JSONPath ingestion). Allowed values: 'http' |
 * 'messaging' | 'rpc'. Populated by materialized view, not direct ingestion.
 *
 * Internal-service overlap (e.g. `auth-api` calling `users-api` shows up here
 * as `http://users-api.svc.cluster.local`) is filtered at QUERY time via a
 * LEFT ANTI JOIN against `service_address_resolutions_hourly`.
 */
export const serviceExternalEdgesHourly = defineDatasource("service_external_edges_hourly", {
	tenantColumn: "OrgId",
	description:
		"Pre-aggregated hourly service-to-external-target edges (http / messaging / rpc) for the service-detail Dependencies tab. Captures Client/Producer spans without db.system.name or db.system. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		TargetType: t.string().lowCardinality(),
		TargetSystem: t.string().lowCardinality(),
		TargetName: t.string(),
		DeploymentEnv: t.string().lowCardinality(),
		CallCount: t.simpleAggregateFunction("sum", t.uint64()),
		ErrorCount: t.simpleAggregateFunction("sum", t.uint64()),
		DurationSumMs: t.simpleAggregateFunction("sum", t.float64()),
		MaxDurationMs: t.simpleAggregateFunction("max", t.float64()),
		SampleRateSum: t.simpleAggregateFunction("sum", t.float64()),
		// See the note on `service_map_db_edges_hourly.DurationQuantiles` — same
		// state, same reason, same migration.
		DurationQuantiles: t.aggregateFunction("quantilesTDigestWeighted(0.5, 0.95), UInt64", t.uint32()),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Hour)",
		sortingKey: [
			"OrgId",
			"Hour",
			"DeploymentEnv",
			"ServiceName",
			"TargetType",
			"TargetSystem",
			"TargetName",
		],
		ttl: "toDate(Hour) + INTERVAL 365 DAY",
	}),
})

export type ServiceExternalEdgesHourlyRow = InferRow<typeof serviceExternalEdgesHourly>

/**
 * Resolved `(SourceService, parent-Client-span.server.address) → child-Server-
 * span.ServiceName` facts emitted by `ServiceMapRollupService` from the same
 * cross-span JOIN that fills `service_map_edges_hourly`. One row per resolved
 * (sourceService, parentServerAddress, resolvedTargetService) triple per hour.
 *
 * Used by the Dependencies-tab external-edges query to anti-join out HTTP
 * targets that actually resolve to a known internal service in the same window
 * (so `auth-api → users-api.svc.cluster.local` doesn't show up under "External
 * HTTP" when it's already represented as an internal service edge).
 *
 * Not populated by a materialized view — the parent→child JOIN is a cross-span
 * operation that an incremental MV cannot express. Same caveat as
 * `service_map_edges_hourly`.
 */
export const serviceAddressResolutionsHourly = defineDatasource("service_address_resolutions_hourly", {
	tenantColumn: "OrgId",
	description:
		"Resolved (sourceService, parent.server.address) → resolved targetService facts emitted by the ServiceMapRollupService rollup. Used to anti-join internal-service overlap out of the external-edges query.",
	// jsonPaths enabled — same reason as `service_map_edges_hourly`: the rollup
	// writes these rows directly via POST /v0/events, which requires them.
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		SourceService: t.string().lowCardinality(),
		ParentServerAddress: t.string(),
		ResolvedTargetService: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
	},
	engine: engine.replacingMergeTree({
		partitionKey: "toDate(Hour)",
		sortingKey: [
			"OrgId",
			"Hour",
			"DeploymentEnv",
			"SourceService",
			"ParentServerAddress",
			"ResolvedTargetService",
		],
		ttl: "toDate(Hour) + INTERVAL 365 DAY",
	}),
})

export type ServiceAddressResolutionsHourlyRow = InferRow<typeof serviceAddressResolutionsHourly>

/**
 * Pre-aggregated hourly per-service platform attributes for the service map.
 * One row per (OrgId, Hour, ServiceName, DeploymentEnv) with the resource
 * attributes that identify where a service runs. Uses SimpleAggregateFunction
 * "max" on string columns: empty strings sort first, so any non-empty value
 * wins on merge, which matches "did *any* span in this window carry this
 * attribute" semantics — exactly what the platform classifier needs.
 *
 * Populated by materialized view, not direct ingestion.
 */
export const servicePlatformsHourly = defineDatasource("service_platforms_hourly", {
	tenantColumn: "OrgId",
	description:
		"Pre-aggregated hourly per-service platform/runtime attributes (k8s, cloud, faas) for the service map's hosting-icon resolver. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
		K8sCluster: t.simpleAggregateFunction("max", t.string()),
		K8sPodName: t.simpleAggregateFunction("max", t.string()),
		K8sDeploymentName: t.simpleAggregateFunction("max", t.string()),
		K8sStatefulSetName: t.simpleAggregateFunction("max", t.string()),
		K8sDaemonSetName: t.simpleAggregateFunction("max", t.string()),
		K8sNamespaceName: t.simpleAggregateFunction("max", t.string()),
		CloudPlatform: t.simpleAggregateFunction("max", t.string()),
		CloudProvider: t.simpleAggregateFunction("max", t.string()),
		FaasName: t.simpleAggregateFunction("max", t.string()),
		MapleSdkType: t.simpleAggregateFunction("max", t.string()),
		ProcessRuntimeName: t.simpleAggregateFunction("max", t.string()),
		SpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		// Service identity (migration 0074): instrumentation scopes, SDK self-report and the span-kind
		// mix. `ClassifiedSpanCount` is 0 on rows written before it, so their kind counts mean unknown.
		ScopeNames: t.simpleAggregateFunction("groupUniqArrayArray", t.array(t.string())),
		TelemetrySdkName: t.simpleAggregateFunction("max", t.string()),
		TelemetrySdkLanguage: t.simpleAggregateFunction("max", t.string()),
		OsName: t.simpleAggregateFunction("max", t.string()),
		ClassifiedSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		ServerSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		ConsumerSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		RootSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Hour)",
		sortingKey: ["OrgId", "Hour", "ServiceName", "DeploymentEnv"],
		ttl: "toDate(Hour) + INTERVAL 365 DAY",
	}),
})

export type ServicePlatformsHourlyRow = InferRow<typeof servicePlatformsHourly>

/**
 * Lightweight projection of service entry point spans for service overview queries.
 * Pre-extracts deployment.environment(.name) and vcs.ref.head.revision from ResourceAttributes.
 * Stores Server/Consumer spans (service entry points) plus root spans as fallback.
 * Populated by materialized view, not direct ingestion.
 */
export const serviceOverviewSpans = defineDatasource("service_overview_spans", {
	tenantColumn: "OrgId",
	description:
		"Lightweight projection of service entry point spans (Server/Consumer + root) for service overview queries. Pre-extracts deployment attributes from ResourceAttributes. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Timestamp: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		Duration: t.uint64(),
		StatusCode: t.string().lowCardinality(),
		TraceState: t.string(),
		DeploymentEnv: t.string().lowCardinality(),
		CommitSha: t.string().lowCardinality(),
		SampleRate: t.float64().default(1.0),
		ServiceNamespace: t.string().lowCardinality(),
		// Which entry-point rule admitted the span: its kind, and whether it is a trace root.
		// '' / 0 on rows materialized before migration 0037.
		SpanKind: t.string().lowCardinality().default(""),
		IsRoot: t.uint8().default(0),
		RetentionDays: spanRetentionDaysColumn(),
	},
	...RETENTION_COLUMN_FORWARD,
	engine: engine.mergeTree({
		...rowRetentionStorage("Timestamp"),
		sortingKey: ["OrgId", "ServiceName", "Timestamp"],
	}),
	indexes: [
		{
			name: "idx_service_namespace",
			expr: "ServiceNamespace",
			type: "set(1000)",
			granularity: 4,
		},
	],
})

export type ServiceOverviewSpansRow = InferRow<typeof serviceOverviewSpans>

/** The rollup column counting entry-point spans faster than one `SLO_LATENCY_THRESHOLDS_MS` rung. */
export const sloLatencyColumnName = <Ms extends SloLatencyThresholdMs>(ms: Ms): `EstimatedUnder${Ms}Ms` =>
	`EstimatedUnder${ms}Ms`

/** Spans the ladder covers (`sum(SampleRate)`): the latency SLI's total, 0 on pre-0059 buckets. */
export const SLO_LATENCY_COVERAGE_COLUMN = "EstimatedLadderSpanCount" as const

// Latency SLI ladder: `sumIf(SampleRate, Duration < ms)` per rung, any status. Written only by
// the post-0059 views, so older buckets read 0 on every rung and on the coverage column.
const sloLatencyLadderColumns = {
	[SLO_LATENCY_COVERAGE_COLUMN]: t.simpleAggregateFunction("sum", t.float64()).default(0),
	EstimatedUnder50Ms: t.simpleAggregateFunction("sum", t.float64()).default(0),
	EstimatedUnder100Ms: t.simpleAggregateFunction("sum", t.float64()).default(0),
	EstimatedUnder250Ms: t.simpleAggregateFunction("sum", t.float64()).default(0),
	EstimatedUnder500Ms: t.simpleAggregateFunction("sum", t.float64()).default(0),
	EstimatedUnder1000Ms: t.simpleAggregateFunction("sum", t.float64()).default(0),
	EstimatedUnder2500Ms: t.simpleAggregateFunction("sum", t.float64()).default(0),
	EstimatedUnder5000Ms: t.simpleAggregateFunction("sum", t.float64()).default(0),
	EstimatedUnder10000Ms: t.simpleAggregateFunction("sum", t.float64()).default(0),
} satisfies Record<`EstimatedUnder${SloLatencyThresholdMs}Ms` | typeof SLO_LATENCY_COVERAGE_COLUMN, unknown>

/**
 * Hour-grain service overview metrics retained independently from the 30-day
 * entry-point span projection. This is the durable source for service
 * existence, golden signals, release markers, and environment/namespace
 * discovery on long dashboard windows.
 *
 * Apdex columns use the service dashboard's fixed T=500ms threshold. Arbitrary
 * Apdex thresholds continue to use the raw/projection path inside its shorter
 * retention window.
 */
export const serviceOverviewHourly = defineDatasource("service_overview_hourly", {
	tenantColumn: "OrgId",
	description:
		"Hourly service entry-point aggregates with release dimensions, sampling-aware counts, latency states, and fixed-500ms Apdex counts.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
		ServiceNamespace: t.string().lowCardinality(),
		CommitSha: t.string().lowCardinality(),
		SpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		EstimatedSpanCount: t.simpleAggregateFunction("sum", t.float64()),
		ErrorCount: t.simpleAggregateFunction("sum", t.uint64()),
		EstimatedErrorCount: t.simpleAggregateFunction("sum", t.float64()),
		DurationSum: t.simpleAggregateFunction("sum", t.float64()),
		DurationQuantiles: t.aggregateFunction("quantilesTDigest(0.5, 0.95, 0.99)", t.uint64()),
		FirstSeen: t.simpleAggregateFunction("min", utcDateTime()),
		ApdexSatisfiedCount: t.simpleAggregateFunction("sum", t.uint64()),
		ApdexToleratingCount: t.simpleAggregateFunction("sum", t.uint64()),
		...sloLatencyLadderColumns,
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toYYYYMM(Hour)",
		sortingKey: ["OrgId", "ServiceName", "Hour", "DeploymentEnv", "ServiceNamespace", "CommitSha"],
		ttl: "toDate(Hour) + INTERVAL 365 DAY",
	}),
})

export type ServiceOverviewHourlyRow = InferRow<typeof serviceOverviewHourly>

/**
 * Minute-grain twin of `service_overview_hourly`, for windows whose bucket size
 * is smaller than an hour.
 *
 * At the services list's ~100-point target, any window under ~4.2 days asks for
 * sub-hour buckets — which includes the default 12h view. Without this tier
 * those requests fall off the rollup splice entirely and scan raw `traces`.
 *
 * Columns are deliberately identical to `service_overview_hourly`, including
 * `FirstSeen` and both Apdex counters: the two feed the same UNION ALL, and the
 * quantile state must declare the same three quantiles or the union does not
 * type-check (`service_operations_minutely` carries only 0.5/0.95 — do not copy
 * that shape here).
 *
 * 90 days rather than 365: the tier is only reachable for windows under ~5 days,
 * it is strictly lower-cardinality than the `service_operations_minutely` tier it
 * sits beside, and a second annual table would be a second thing that cannot be
 * rebuilt past the 30-day source retention.
 */
export const serviceOverviewMinutely = defineDatasource("service_overview_minutely", {
	tenantColumn: "OrgId",
	description:
		"Minutely service entry-point aggregates with release dimensions, sampling-aware counts, latency states, and fixed-500ms Apdex counts. Serves sub-hour buckets that the hourly rollup cannot.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Minute: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
		ServiceNamespace: t.string().lowCardinality(),
		CommitSha: t.string().lowCardinality(),
		SpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		EstimatedSpanCount: t.simpleAggregateFunction("sum", t.float64()),
		ErrorCount: t.simpleAggregateFunction("sum", t.uint64()),
		EstimatedErrorCount: t.simpleAggregateFunction("sum", t.float64()),
		DurationSum: t.simpleAggregateFunction("sum", t.float64()),
		DurationQuantiles: t.aggregateFunction("quantilesTDigest(0.5, 0.95, 0.99)", t.uint64()),
		FirstSeen: t.simpleAggregateFunction("min", utcDateTime()),
		ApdexSatisfiedCount: t.simpleAggregateFunction("sum", t.uint64()),
		ApdexToleratingCount: t.simpleAggregateFunction("sum", t.uint64()),
		...sloLatencyLadderColumns,
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		// Daily parts, not monthly: at minute grain a month-wide part is far too
		// coarse to prune a 12h window. Matches `service_operations_minutely`.
		partitionKey: "toDate(Minute)",
		// Mirrors the hourly rollup's prefix rather than the operations rollup's:
		// the queries that read this filter on service and time, often without an
		// environment predicate.
		sortingKey: ["OrgId", "ServiceName", "Minute", "DeploymentEnv", "ServiceNamespace", "CommitSha"],
		ttl: "toDate(Minute) + INTERVAL 90 DAY",
	}),
})

export type ServiceOverviewMinutelyRow = InferRow<typeof serviceOverviewMinutely>

/**
 * Pre-materialized error events for the errors-as-issues triage system.
 * Populated from traces where StatusCode='Error'. Unwraps the first OTel
 * `exception` event (if any) to surface exception.type / message / stacktrace,
 * and hashes the fingerprint inputs (`fingerprint.ts`, `error_events_mv`) with
 * cityHash64 to produce a stable per-issue FingerprintHash.
 * Sorted by (OrgId, FingerprintHash, Timestamp) so queries grouping by issue
 * and scanning recent activity stay on the sort-key prefix.
 */
export const errorEvents = defineDatasource("error_events", {
	tenantColumn: "OrgId",
	description:
		"Per-error-occurrence rows for the triageable-errors system. Unwraps OTel exception events and computes a stable FingerprintHash for grouping into issues. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Timestamp: utcDateTime(),
		TraceId: t.string().brand(TraceId),
		SpanId: t.string().brand(SpanId),
		ParentSpanId: t.string().default("__unset__"),
		ServiceName: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
		ExceptionType: t.string().lowCardinality(),
		ExceptionMessage: t.string(),
		ExceptionStacktrace: t.string(),
		TopFrame: t.string(),
		FingerprintHash: t.uint64(),
		StatusMessage: t.string(),
		Duration: t.uint64(),
		ErrorLabel: t.string(),
		// Emitting build, for the issue evaluator's regression rule: an occurrence
		// from a build that was already running when the issue was resolved is an
		// old client still in the wild, not a regression. Appended last so the
		// materialized projection stays aligned with this column order.
		ServiceVersion: t.string().lowCardinality(),
		// The end user (`user.id`, else `enduser.id`), '' when the span named none. Not hashed.
		UserId: t.string().default(""),
		// The hash the previous FINGERPRINT_VERSION gave, for the lineage view; 0 before the column.
		PreviousFingerprintHash: t.uint64().default(0),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.mergeTree({
		partitionKey: "toDate(Timestamp)",
		sortingKey: ["OrgId", "FingerprintHash", "Timestamp"],
		ttl: "toDate(Timestamp) + INTERVAL 90 DAY",
	}),
})

export type ErrorEventsRow = InferRow<typeof errorEvents>

/**
 * Time-ordered sibling of `error_events`, populated by the same materialized view
 * logic but sorted `(OrgId, Timestamp, FingerprintHash)`.
 *
 * `error_events` leads its sort key with `FingerprintHash`, which is optimal for
 * per-issue occurrence lookups (filter on a specific FingerprintHash) but pessimal
 * for recent-window scans. Dashboard error queries and the evaluator's one-time
 * bootstrap filter a `Timestamp` range and `GROUP BY FingerprintHash`, which cannot
 * prune via the primary index on the original table. This sibling makes the time range
 * the leading (post-org) sort dimension; steady-state evaluator ticks use the compact
 * `error_fingerprints_minutely` rollup instead. Same schema and 90d TTL; only the
 * sorting key differs.
 */
export const errorEventsByTime = defineDatasource("error_events_by_time", {
	tenantColumn: "OrgId",
	description:
		"Time-ordered sibling of error_events (sorted by OrgId, Timestamp, FingerprintHash) for recent-window error scans (errorIssuesScan tick + dashboard error queries). Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Timestamp: utcDateTime(),
		TraceId: t.string().brand(TraceId),
		SpanId: t.string().brand(SpanId),
		ParentSpanId: t.string().default("__unset__"),
		ServiceName: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
		ExceptionType: t.string().lowCardinality(),
		ExceptionMessage: t.string(),
		ExceptionStacktrace: t.string(),
		TopFrame: t.string(),
		FingerprintHash: t.uint64(),
		StatusMessage: t.string(),
		Duration: t.uint64(),
		ErrorLabel: t.string(),
		// Emitting build, for the issue evaluator's regression rule: an occurrence
		// from a build that was already running when the issue was resolved is an
		// old client still in the wild, not a regression. Appended last so the
		// materialized projection stays aligned with this column order.
		ServiceVersion: t.string().lowCardinality(),
		// The end user (`user.id`, else `enduser.id`), '' when the span named none. Not hashed.
		UserId: t.string().default(""),
	},
	// A rebuild copies the live rows: a replay would lose them or double them.
	forwardQuery: `SELECT *`,
	engine: engine.mergeTree({
		partitionKey: "toDate(Timestamp)",
		sortingKey: ["OrgId", "Timestamp", "FingerprintHash"],
		ttl: "toDate(Timestamp) + INTERVAL 90 DAY",
	}),
	// One user's issues over a window (`userIssuesQuery`): user ids are near-unique, so a bloom filter.
	indexes: [{ name: "idx_user_id", expr: "UserId", type: "bloom_filter", granularity: 4 }],
})

export type ErrorEventsByTimeRow = InferRow<typeof errorEventsByTime>

/**
 * Minute-grain error fingerprint rollup used by the scheduled issue evaluator.
 *
 * The evaluator only needs one row per fingerprint/window, not the trace/span
 * payload carried by `error_events_by_time`. Keeping the mutable display fields
 * as SimpleAggregateFunction(anyLast, String) lets partial insert blocks merge
 * while the count and time bounds remain exact.
 *
 * Query pattern: OrgId equality + contiguous Minute range, then GROUP BY
 * FingerprintHash. The sorting key follows that filter prefix and keeps the
 * fingerprint last (highest cardinality).
 */
export const errorFingerprintsMinutely = defineDatasource("error_fingerprints_minutely", {
	tenantColumn: "OrgId",
	description:
		"Minute-grain per-fingerprint error aggregates for the scheduled issue evaluator. Cascaded from error_events to avoid re-running fingerprint extraction.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Minute: utcDateTime(),
		FingerprintHash: t.uint64(),
		ServiceName: t.simpleAggregateFunction("anyLast", t.string()),
		ExceptionType: t.simpleAggregateFunction("anyLast", t.string()),
		ExceptionMessage: t.simpleAggregateFunction("anyLast", t.string()),
		ErrorLabel: t.simpleAggregateFunction("anyLast", t.string()),
		TopFrame: t.simpleAggregateFunction("anyLast", t.string()),
		OccurrenceCount: t.simpleAggregateFunction("sum", t.uint64()),
		FirstSeen: t.simpleAggregateFunction("min", utcDateTime()),
		LastSeen: t.simpleAggregateFunction("max", utcDateTime()),
		// EVERY build seen in the minute, not one sampled build. The evaluator
		// unions these into the issue's build set, and that set is what decides
		// whether an occurrence on a resolved issue is a real regression or an old
		// client still in the wild. Sampling one build per minute made the set a
		// lottery for exactly the case the rule exists for: `maple-cli` runs on
		// other people's machines with many versions live at once, so the builds
		// that happened not to be sampled before the fix shipped would each look
		// like a regression and reopen the issue.
		ServiceVersions: t.simpleAggregateFunction("groupUniqArrayArray", t.array(t.string())),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toYYYYMM(Minute)",
		sortingKey: ["OrgId", "Minute", "FingerprintHash"],
		ttl: "toDate(Minute) + INTERVAL 90 DAY",
	}),
})

export type ErrorFingerprintsMinutelyRow = InferRow<typeof errorFingerprintsMinutely>

/**
 * The hashes the previous FINGERPRINT_VERSION gave each fingerprint: every one, since
 * a bump can fold several old issues into one new hash. The salt rotates every hash, so
 * every error but a user-keyed one writes a row. The issue evaluator reads it to re-key
 * existing issues onto the new hash; drop the view once the bump has settled.
 */
export const errorFingerprintLineage = defineDatasource("error_fingerprint_lineage", {
	tenantColumn: "OrgId",
	description:
		"Previous-version fingerprint for each new fingerprint hash, so the issue evaluator carries issues across a fingerprint version bump. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Minute: utcDateTime(),
		FingerprintHash: t.uint64(),
		PreviousFingerprintHash: t.uint64(),
	},
	// Copied on a rebuild, as error_events_by_time.
	forwardQuery: `SELECT *`,
	// Each (hash, previous hash) pair is its own key, so a bump that folds two old issues
	// into one hash keeps both; repeats of a pair merge away.
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Minute)",
		sortingKey: ["OrgId", "Minute", "FingerprintHash", "PreviousFingerprintHash"],
		ttl: "toDate(Minute) + INTERVAL 30 DAY",
	}),
})

export type ErrorFingerprintLineageRow = InferRow<typeof errorFingerprintLineage>

/**
 * Pre-materialized root spans for the trace list view.
 * Extracts HTTP attributes and normalizes span names at write time
 * so the trace list query avoids scanning heavy Map columns and GROUP BY.
 * Sorted by (OrgId, Timestamp, TraceId) for fast time-range pagination.
 * Populated by materialized view, not direct ingestion.
 */
export const traceListMv = defineDatasource("trace_list_mv", {
	tenantColumn: "OrgId",
	description:
		"Pre-materialized root spans for the trace list view. Extracts HTTP attributes and normalizes span names at write time. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		TraceId: t.string(),
		Timestamp: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		SpanName: t.string(),
		SpanKind: t.string().lowCardinality(),
		Duration: t.uint64(),
		StatusCode: t.string().lowCardinality(),
		HttpMethod: t.string().lowCardinality(),
		HttpRoute: t.string(),
		HttpStatusCode: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
		HasError: t.uint8(),
		TraceState: t.string(),
		ServiceNamespace: t.string().lowCardinality(),
		RetentionDays: spanRetentionDaysColumn(),
	},
	...RETENTION_COLUMN_FORWARD,
	engine: engine.mergeTree({
		...rowRetentionStorage("Timestamp"),
		sortingKey: ["OrgId", "Timestamp", "TraceId"],
	}),
	indexes: [
		{
			name: "idx_service_namespace",
			expr: "ServiceNamespace",
			type: "set(1000)",
			granularity: 4,
		},
	],
})

export type TraceListMvRow = InferRow<typeof traceListMv>

/**
 * The longest `trace_facets_hourly` keeps an hour; older hours read `trace_list_mv`. A row from a
 * source that keeps spans less expires with them.
 */
export const TRACE_FACETS_HOURLY_RETENTION_DAYS = 30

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

/**
 * Hourly rollup of `trace_list_mv` for the traces sidebar facets and duration
 * stats. Scanning `trace_list_mv` itself (~14M root spans/day for a busy org)
 * exceeds the 5s discovery budget past about a day; the facet dimensions
 * collapse to a few hundred rows per org-hour.
 */
export const traceFacetsHourly = defineDatasource("trace_facets_hourly", {
	tenantColumn: "OrgId",
	description:
		"Hourly root-span counts and duration state per service, span name, HTTP method/status, environment, namespace and error flag. Traces sidebar facets. Populated by materialized view from trace_list_mv.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		SpanName: t.string(),
		HttpMethod: t.string().lowCardinality(),
		HttpStatusCode: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
		ServiceNamespace: t.string().lowCardinality(),
		HasError: t.uint8(),
		TraceCount: t.simpleAggregateFunction("sum", t.uint64()),
		DurationMin: t.simpleAggregateFunction("min", t.uint64()),
		DurationMax: t.simpleAggregateFunction("max", t.uint64()),
		DurationQuantiles: t.aggregateFunction("quantilesTDigest(0.5, 0.95)", t.uint64()),
		RetentionDays: spanRetentionDaysColumn(),
	},
	...RETENTION_COLUMN_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Hour)",
		// One row per period, so an hour's counts from a short-period source expire with its spans.
		// RetentionDays sorts last (an aggregating table sorts by every plain column); the primary
		// key is the one an upgraded store keeps after MODIFY ORDER BY.
		sortingKey: [...TRACE_FACETS_HOURLY_DIMENSIONS, "RetentionDays"],
		primaryKey: TRACE_FACETS_HOURLY_DIMENSIONS,
		ttl: `toDate(Hour) + toIntervalDay(least(RetentionDays, ${TRACE_FACETS_HOURLY_RETENTION_DAYS}))`,
	}),
})

export type TraceFacetsHourlyRow = InferRow<typeof traceFacetsHourly>

/**
 * Where each trace's spans live in `traces`: one row per (trace, service,
 * 5-minute bucket), the sort-key prefix a trace-id read seeks with
 * `(ServiceName, TRACE_BUCKET_EXPR, TraceId) IN (...)`. Replaced the full
 * TraceId-sorted copy of `traces` (`trace_detail_spans`) at ~9% of its size.
 *
 * Each row also counts its spans and says whether one of them is the trace's root, so a
 * trace's span count and "no stored root" are sums over its rows. `AllSpansCounted` is 1 on a
 * row whose every insert was counted: 0 on any row of a trace means unknown, also after a merge.
 */
export const traceIndex = defineDatasource("trace_index", {
	tenantColumn: "OrgId",
	description:
		"Where each trace's spans live in traces: one row per (trace, service, 5-minute bucket) with the bucket's first and last span start, its span count, whether it holds the trace's root span, and whether every span of the row was counted. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		TraceId: t.string(),
		ServiceName: t.string().lowCardinality(),
		Bucket: utcDateTime(),
		MinTimestamp: t.simpleAggregateFunction("min", utcDateTime64(9)),
		MaxTimestamp: t.simpleAggregateFunction("max", utcDateTime64(9)),
		RetentionDays: spanRetentionDaysColumn(),
		// Appended after RetentionDays so the managed warehouse adds them in place.
		SpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		HasRoot: t.simpleAggregateFunction("max", t.uint8()),
		// `min`, so a row written before the measures existed (it reads 0) keeps a merged row at 0.
		AllSpansCounted: t.simpleAggregateFunction("min", t.uint8()),
	},
	...RETENTION_COLUMN_FORWARD,
	engine: engine.aggregatingMergeTree({
		...rowRetentionStorage("Bucket"),
		// An aggregating table must sort by every non-aggregate column. RetentionDays goes last, so
		// trace-id reads still seek on the prefix; it is also in the partition key on managed storage.
		sortingKey: ["OrgId", "TraceId", "ServiceName", "Bucket", "RetentionDays"],
		// The key before RetentionDays joined it: a store upgraded by MODIFY ORDER BY keeps this
		// primary key, so a fresh one declares it too and both index the same.
		primaryKey: ["OrgId", "TraceId", "ServiceName", "Bucket"],
	}),
})

export type TraceIndexRow = InferRow<typeof traceIndex>

/** The most links one span adds to `span_links`: the OpenTelemetry SDKs' default link limit. */
export const SPAN_LINKS_MAX_PER_SPAN = 128

/**
 * Which spans link to a trace: one row per span link, keyed by the trace the link points at.
 * `traces` keeps a span's links on the span, so "what links to this trace" would scan every
 * span's link arrays; this locator answers it with a key seek (`spanLinkedFromQuery`).
 * About one span in a thousand carries a link, so the table stays a sliver of `traces`.
 */
export const spanLinks = defineDatasource("span_links", {
	tenantColumn: "OrgId",
	description:
		"One row per span link, keyed by the linked trace and span: the linking span's trace, id, service, name, kind and start. Answers which spans link to a trace. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		LinkedTraceId: t.string(),
		LinkedSpanId: t.string(),
		Timestamp: utcDateTime64(9),
		TraceId: t.string(),
		SpanId: t.string(),
		ServiceName: t.string().lowCardinality(),
		SpanName: t.string().lowCardinality(),
		SpanKind: t.string().lowCardinality(),
		RetentionDays: spanRetentionDaysColumn(),
	},
	engine: engine.mergeTree({
		...rowRetentionStorage("Timestamp"),
		sortingKey: ["OrgId", "LinkedTraceId", "LinkedSpanId", "Timestamp"],
	}),
})

export type SpanLinksRow = InferRow<typeof spanLinks>

/**
 * Filtered projection of GenAI agent spans — every span the ingest gateway
 * stamped with `maple_ai.vendor.id` — for the Agent Sessions read path
 * (`aiSessionPageQuery`, `aiSessionDetailsQuery` and `aiSessionFacetsQuery`).
 *
 * Why it exists: detecting agent traces by `mapContains(SpanAttributes, …)` on
 * raw `traces` cannot be indexed at this shape. GenAI spans are ~0.01% of rows
 * but arrive continuously — about one per index granule — so the
 * `mapKeys(SpanAttributes)` bloom index prunes nothing and the scan reads the
 * fat Map column for every span in the window (measured 2026-08-29: ~3.6s for
 * one hour, timeout at a day). This table holds only those spans, pre-extracted
 * to plain columns, so the same detection is a scan of ~10k narrow rows per day.
 *
 * The columns are what its readers need — the trace-id set, the grouping key,
 * the agent-span bounds that tell the fan-out which hours to read, the filter
 * dimensions the sidebar offers (service, environment, and the span's model,
 * agent and tool as stamped by the ingest gateway), and the per-span measures the
 * page ranks and filters on: whether the span is a model call, a tool call, a
 * failure, and the tokens and cost it reported, with `SpanId`/`ParentSpanId`
 * so a call observed at several levels is counted once. Every
 * one of those is a fact of the GenAI span itself, so the index can carry it
 * and the page can filter, sort and page on it without the fan-out. What the
 * index cannot carry is the trace's non-agent spans: the row's `spanCount`,
 * its all-span `errorSpanCount` and its true extent still come per-trace off
 * `traces` (through `trace_index`), over the page's bounds rather than the caller's window.
 *
 * `Model`/`AgentName`/`ToolName` are `''` on the rows that carry no such fact
 * — a chat span has no tool, a tool span no model — and the facets drop the
 * blank option. `DeploymentEnv` is the resource attribute under either semconv
 * spelling, like every other MV that pre-extracts it.
 *
 * Session ids live only on the turn-owning spans, so `SessionId` is '' for most
 * rows — resolution to a session key stays per-TRACE at read time, exactly as
 * documented in `query-engine-integrations/src/ai/ai-sessions.ts`.
 */
export const aiTraceIndex = defineDatasource("ai_trace_index", {
	tenantColumn: "OrgId",
	description:
		"GenAI agent spans only (maple_ai.vendor.id stamped), pre-extracted to plain columns. Detection/facet surface for the Agent Sessions pages. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Timestamp: utcDateTime64(9),
		TraceId: t.string(),
		SessionId: t.string(),
		VendorId: t.string().lowCardinality(),
		ServiceName: t.string().lowCardinality(),
		// Migration 0026 — the sidebar's other facet dimensions, and the per-span
		// measures the page ranks and filters on. Since 0035 the GenAI ones project a
		// fact the ingest gateway stamped (`gen-ai-columns.ts`).
		DeploymentEnv: t.string().lowCardinality(),
		Model: t.string().lowCardinality(),
		AgentName: t.string().lowCardinality(),
		ToolName: t.string().lowCardinality(),
		SpanId: t.string(),
		ParentSpanId: t.string(),
		Duration: t.uint64(),
		IsError: t.uint8(),
		IsLlmCall: t.uint8(),
		IsToolCall: t.uint8(),
		Tokens: t.float64(),
		Cost: t.float64(),
		// Migration 0029 — the provider's id for the response (`gen_ai.response.id`
		// and its Vercel spelling), so two observations of one model call — the
		// app's own span and a gateway's mirror of it (OpenRouter Broadcast,
		// Helicone, …), which land in the same session as separate traces — are
		// counted once. '' where the span carries none.
		ResponseId: t.string(),
		// Migration 0031 — the last facts the Agent Sessions list read off the
		// raw spans: the vendor's version beside its id, and the five disjoint
		// buckets `Tokens` is the sum of (the gateway's `maple_ai.usage.*`), so
		// a row renders from one index query instead of a fan-out over
		// the raw spans. '' / 0 on rows materialized before it.
		VendorVersion: t.string().lowCardinality(),
		InputTokens: t.float64(),
		CacheReadTokens: t.float64(),
		CacheWriteTokens: t.float64(),
		OutputTokens: t.float64(),
		ReasoningTokens: t.float64(),
		// Migration 0032 — why a failing span failed and what a tool call says it
		// does, so the tool detail page is this index too. `IsError` said THAT a
		// call failed and nothing more, so its Errors table, its failure modal and
		// its header each seeked `trace_detail_spans` inside the window's whole
		// spread of partitions — seconds to tens of seconds, and the header's
		// description was the page's render gate. All three are facts of the tool
		// span itself. `StatusMessage` is truncated by the view
		// (`GENAI_STATUS_MESSAGE_MAX`), `ToolDescription` by the ingest gateway,
		// which stamps it on tool calls only, so the column is '' on the rest.
		// `FailedToolCallResult` is a failed tool call's result (truncated by the
		// gateway; '' on every other span), because several frameworks describe
		// a tool failure there and nowhere else.
		// `ErrorFingerprint` groups failures: a hash of that result, else of the
		// status message, redacted as `error_events` redacts messages; 0 on spans
		// that did not fail. Redacting at read time would cost seconds per million
		// failures. '' / 0 on rows materialized before it, like 0026/0029/0031.
		ErrorType: t.string().lowCardinality(),
		StatusMessage: t.string(),
		ToolDescription: t.string(),
		FailedToolCallResult: t.string(),
		ErrorFingerprint: t.uint64(),
		RetentionDays: spanRetentionDaysColumn(),
		// Migration 0086: who served the call (`gen_ai.provider.name`, else the older
		// `gen_ai.system`) and what kind of call it was (`gen_ai.operation.name`), so both
		// are facets and filters like `Model`. Appended after RetentionDays so the managed
		// warehouse adds them in place. '' on rows materialized before it.
		Provider: t.string().lowCardinality(),
		Operation: t.string().lowCardinality(),
	},
	...RETENTION_COLUMN_FORWARD,
	engine: engine.mergeTree({
		...rowRetentionStorage("Timestamp"),
		sortingKey: ["OrgId", "Timestamp", "TraceId"],
	}),
})

export type AiTraceIndexRow = InferRow<typeof aiTraceIndex>

/**
 * One row per LLM evaluation score: the OTel GenAI `gen_ai.evaluation.result` event, from an OTLP
 * log record (`ai_evaluations_mv`) or a span event (`ai_evaluations_span_events_mv`). See
 * `gen-ai-evaluation.ts` for the attributes.
 *
 * `TraceId`/`SpanId` are the TARGET: the span the score grades, which is the record's own span
 * context unless `maple_ai.evaluation.target.*` names another. A session-scope score carries its
 * session in `SessionId`; every other row resolves its session per trace at read time, like Agent
 * Sessions. `ScoreValue` is 0 where `HasScore` is 0 (a label-only score). `Verdict` is `pass` /
 * `fail` read from the label, `''` when it says neither.
 *
 * TTL 90 days, longer than `traces`: scores are small and their trends outlive the traces, so a
 * score whose trace has aged out still counts and just cannot be opened.
 */
export const aiEvaluations = defineDatasource("ai_evaluations", {
	tenantColumn: "OrgId",
	description:
		"LLM evaluation scores (OTel gen_ai.evaluation.result events from log records and span events), one row per score, keyed to the span it grades. Populated by materialized views.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Timestamp: utcDateTime64(9),
		TraceId: t.string(),
		SpanId: t.string(),
		Scope: t.string().lowCardinality(),
		SessionId: t.string(),
		ResponseId: t.string(),
		Name: t.string().lowCardinality(),
		ScoreValue: t.float64(),
		HasScore: t.uint8(),
		ScoreLabel: t.string().lowCardinality(),
		Verdict: t.string().lowCardinality(),
		Explanation: t.string(),
		ErrorType: t.string().lowCardinality(),
		AnnotatorKind: t.string().lowCardinality(),
		Source: t.string().lowCardinality(),
		EvaluatorId: t.string().lowCardinality(),
		EvaluatorVersion: t.string().lowCardinality(),
		ExperimentId: t.string(),
		Identifier: t.string(),
		JudgeModel: t.string().lowCardinality(),
		ServiceName: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
	},
	...RETENTION_REPARTITION_FORWARD,
	// A session page reads its scores by trace: `TraceId` is not in the sorting key.
	indexes: [
		{
			name: "idx_trace_id",
			expr: "TraceId",
			type: "bloom_filter(0.01)",
			granularity: 1,
		},
	],
	engine: engine.mergeTree({
		partitionKey: "toDate(Timestamp)",
		sortingKey: ["OrgId", "Name", "Timestamp"],
		ttl: "toDate(Timestamp) + INTERVAL 90 DAY",
	}),
})

export type AiEvaluationRow = InferRow<typeof aiEvaluations>

/**
 * AI crawler requests: Server spans whose user agent names a published AI
 * fetcher (GPTBot, ClaudeBot, PerplexityBot, ...), for the Web Analytics AI tab.
 * One row per span, so read requests as `uniq(TraceId)`: a proxied request has several.
 */
export const aiCrawlerRequests = defineDatasource("ai_crawler_requests", {
	tenantColumn: "OrgId",
	description:
		"Server spans from AI crawlers (GPTBot, ClaudeBot, PerplexityBot, ...) with the crawler, host, path and HTTP status pre-extracted. Web Analytics AI tab. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Timestamp: utcDateTime64(9),
		TraceId: t.string(),
		ServiceName: t.string().lowCardinality(),
		Crawler: t.string().lowCardinality(),
		Host: t.string().lowCardinality(),
		Path: t.string(),
		HttpStatus: t.uint16(),
		RetentionDays: spanRetentionDaysColumn(),
	},
	...RETENTION_COLUMN_FORWARD,
	engine: engine.mergeTree({
		...rowRetentionStorage("Timestamp"),
		sortingKey: ["OrgId", "Timestamp", "TraceId"],
	}),
})

export type AiCrawlerRequestsRow = InferRow<typeof aiCrawlerRequests>

/**
 * Scanner requests: Server spans whose path matches a probe signature or whose user agent names a
 * scanning tool, for the Security Center's Exposure tab. One row per span, so read requests as
 * `uniq(TraceId)`. `Signature` is the matched path token, `''` for a scanner on an ordinary path.
 */
export const scannerRequests = defineDatasource("scanner_requests", {
	tenantColumn: "OrgId",
	description:
		"Server spans that probe for secrets, source control, debug endpoints and known exploits, or come from a named scanning tool, with the matched signature, path, status, client address and user agent pre-extracted. Security Center Exposure tab. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Timestamp: utcDateTime64(9),
		TraceId: t.string(),
		ServiceName: t.string().lowCardinality(),
		Signature: t.string().lowCardinality(),
		Scanner: t.string().lowCardinality(),
		Host: t.string().lowCardinality(),
		Path: t.string(),
		HttpStatus: t.uint16(),
		ClientAddress: t.string(),
		UserAgent: t.string(),
		RetentionDays: spanRetentionDaysColumn(),
	},
	...RETENTION_COLUMN_FORWARD,
	engine: engine.mergeTree({
		...rowRetentionStorage("Timestamp"),
		sortingKey: ["OrgId", "Timestamp", "TraceId"],
	}),
})

export type ScannerRequestsRow = InferRow<typeof scannerRequests>

/**
 * The runtime and telemetry SDK each service reports, per hour: the Security Center's Runtimes tab
 * checks the versions against end-of-life and patch releases. Values are cut to 64 characters.
 */
export const serviceRuntimesHourly = defineDatasource("service_runtimes_hourly", {
	tenantColumn: "OrgId",
	description:
		"Hourly span counts per service, environment, process runtime (name, version, executable) and telemetry SDK (language, name, version), from resource attributes. Security Center Runtimes tab. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
		RuntimeName: t.string().lowCardinality(),
		RuntimeVersion: t.string().lowCardinality(),
		ExecutableName: t.string().lowCardinality(),
		SdkLanguage: t.string().lowCardinality(),
		SdkName: t.string().lowCardinality(),
		SdkVersion: t.string().lowCardinality(),
		SpanCount: t.uint64(),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.summingMergeTree({
		partitionKey: "toDate(Hour)",
		sortingKey: [
			"OrgId",
			"Hour",
			"ServiceName",
			"DeploymentEnv",
			"RuntimeName",
			"RuntimeVersion",
			"ExecutableName",
			"SdkLanguage",
			"SdkName",
			"SdkVersion",
		],
		ttl: "toDate(Hour) + INTERVAL 90 DAY",
	}),
})

export type ServiceRuntimesHourlyRow = InferRow<typeof serviceRuntimesHourly>

/**
 * Per end user, service and hour, from `traces` and `logs` carrying `user.id` (else `enduser.id`).
 * Counts for the `/users` pages, and the (hour, service) rows that prune their raw trace/log reads.
 * Cardinality: users x services x active hours, no fan-out.
 */
export const userActivityHourly = defineDatasource("user_activity_hourly", {
	tenantColumn: "OrgId",
	description:
		"Hourly per end user (user.id, else enduser.id), service and service.namespace: span, request and error counts, distinct traces and sessions, request latency t-digest, top routes, log counts, first/last seen, web/mobile request counts and the latest user.name and user.email. Populated by materialized views from traces and logs.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		ServiceNamespace: t.string().lowCardinality(),
		UserId: t.string(),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		SpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		ErrorSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		// Entry-point spans (Server/Consumer or root): what the pages call requests.
		RequestCount: t.simpleAggregateFunction("sum", t.uint64()),
		FailedRequestCount: t.simpleAggregateFunction("sum", t.uint64()),
		TraceIds: t.aggregateFunction("uniqIf", t.string(), t.uint8()),
		SessionIds: t.aggregateFunction("uniqIf", t.string(), t.uint8()),
		// Entry-point durations only; read with `quantilesTDigestIfMerge(0.5, 0.95)`.
		RequestDurationQuantiles: t.aggregateFunction("quantilesTDigestIf(0.5, 0.95)", t.uint64(), t.uint8()),
		// Non-entry spans and logs write '' here, so a reader drops the '' entry.
		TopRoutes: t.aggregateFunction("approx_top_k(10)", t.string()),
		LogCount: t.simpleAggregateFunction("sum", t.uint64()),
		WarnLogCount: t.simpleAggregateFunction("sum", t.uint64()),
		ErrorLogCount: t.simpleAggregateFunction("sum", t.uint64()),
		FirstSeen: t.simpleAggregateFunction("min", utcDateTime()),
		LastSeen: t.simpleAggregateFunction("max", utcDateTime()),
		// The request channel split (migration 0058, appended last): entry-point requests the view
		// classified, and of those the ones from a browser and from a native mobile app. The rest are
		// API or, on an MCP server, MCP. Hours written before 0058 classify nothing.
		ClassifiedRequestCount: t.simpleAggregateFunction("sum", t.uint64()).default(0),
		WebRequestCount: t.simpleAggregateFunction("sum", t.uint64()).default(0),
		MobileRequestCount: t.simpleAggregateFunction("sum", t.uint64()).default(0),
		// The latest non-empty `user.name` / `user.email` (migration 0065, appended last), keyed by
		// epoch seconds; read with `argMaxIfMerge`. `*At` is that key, so readers rank identities
		// across sources by when they were carried. Hours written before 0065 hold empty states and 0.
		UserName: t.aggregateFunction("argMaxIf", t.string(), t.uint32(), t.uint8()),
		UserEmail: t.aggregateFunction("argMaxIf", t.string(), t.uint32(), t.uint8()),
		UserNameAt: t.simpleAggregateFunction("max", t.uint32()).default(0),
		UserEmailAt: t.simpleAggregateFunction("max", t.uint32()).default(0),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Hour)",
		sortingKey: ["OrgId", "ServiceNamespace", "UserId", "Hour", "ServiceName"],
		ttl: "toDate(Hour) + INTERVAL 90 DAY",
	}),
})

export type UserActivityHourlyRow = InferRow<typeof userActivityHourly>

/**
 * A year of `user_activity_hourly` at day grain (UTC days), for the user page's activity calendar.
 * Counts and sessions only: no names, emails, routes or latency, which stay in the 90-day hourly table.
 */
export const userActivityDaily = defineDatasource("user_activity_daily", {
	tenantColumn: "OrgId",
	description:
		"Daily (UTC) per end user (user.id, else enduser.id), service and service.namespace: request, failed request, error span and log counts and distinct sessions. Populated by a materialized view from user_activity_hourly; keeps 365 days.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		ServiceNamespace: t.string().lowCardinality(),
		UserId: t.string(),
		Day: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		RequestCount: t.simpleAggregateFunction("sum", t.uint64()),
		FailedRequestCount: t.simpleAggregateFunction("sum", t.uint64()),
		ErrorSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		LogCount: t.simpleAggregateFunction("sum", t.uint64()),
		ErrorLogCount: t.simpleAggregateFunction("sum", t.uint64()),
		SessionIds: t.aggregateFunction("uniqIf", t.string(), t.uint8()),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toYYYYMM(Day)",
		sortingKey: ["OrgId", "ServiceNamespace", "UserId", "Day", "ServiceName"],
		ttl: "toDate(Day) + INTERVAL 365 DAY",
	}),
})

/** Where a `user_active_days` row's activity came from. */
export const USER_ACTIVE_DAYS_ORIGINS = {
	/** Spans and logs carrying `user.id`, by way of `user_activity_daily`. */
	telemetry: "telemetry",
	/** `product_events` rows with a `UserId`. These name a service and no namespace. */
	events: "events",
} as const

/** The longest a `user_active_days` month is kept: a year of history, and the month it began in. */
export const USER_ACTIVE_DAYS_TTL_DAYS = 400

/**
 * How many buckets `user_active_days` spreads users over, by a hash of the user id. A read of an
 * org too large to count whole takes the first few: a fixed share of its users, every one with
 * all of its days.
 */
export const USER_ACTIVE_DAYS_BUCKETS = 1024

/**
 * The UTC days each end user was active on, one row per user, month, service and origin: bit `n`
 * of `Days` is the month's day `n + 1`. A year of a user's days is a dozen integers, where
 * `user_activity_daily` and `product_events` hold a row per day and per event. Read by the Users
 * page's Analytics tab (`user-analytics.ts`), which asks who was active on which days and nothing else.
 *
 * `Bucket` sits in the key before the user, so a read of `Bucket < k` seeks a fixed share of an
 * org's users instead of reading them all: one org sends 40 million users a month.
 */
export const userActiveDays = defineDatasource("user_active_days", {
	tenantColumn: "OrgId",
	description:
		"The UTC days each end user was active on, per month, service, service.namespace and origin ('telemetry' = spans and logs, 'events' = product events): bit n of Days is day n + 1 of Month. Bucket is a hash of the user id in 0..1023, for reading a fixed share of users. Populated by materialized views from user_activity_daily and product_events; keeps 400 days.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Origin: t.string().lowCardinality(),
		/** Empty on `events` rows: an event names a service and no namespace. */
		ServiceNamespace: t.string().lowCardinality(),
		/** Empty on events sent straight from a browser. */
		ServiceName: t.string().lowCardinality(),
		/** The month's first UTC day. */
		Month: utcDateTime(),
		/** `cityHash64(UserId) % USER_ACTIVE_DAYS_BUCKETS`. */
		Bucket: t.uint16(),
		UserId: t.string(),
		Days: t.simpleAggregateFunction("groupBitOr", t.uint32()),
	},
	engine: engine.aggregatingMergeTree({
		partitionKey: "toYYYYMM(Month)",
		sortingKey: ["OrgId", "Month", "Origin", "ServiceNamespace", "ServiceName", "Bucket", "UserId"],
		ttl: `toDate(Month) + INTERVAL ${USER_ACTIVE_DAYS_TTL_DAYS} DAY`,
	}),
})

/** `service.name` of the CI traces the GitHub App's workflow webhooks become. */
export const CI_SERVICE_NAME = "github-actions"

/**
 * CI workflow runs: the root span of each `github-actions` trace (CiTraceService), with its
 * `cicd.*` attributes as columns. Skipped runs are kept; the reads leave them out.
 * Tiny (one row per run) so it keeps a year, past the raw trace a run links to.
 */
export const ciRuns = defineDatasource("ci_runs", {
	tenantColumn: "OrgId",
	description:
		"One row per CI workflow run attempt (the root span of a github-actions trace) with repository, workflow, result, branch, revision and pull request pre-extracted. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Timestamp: utcDateTime64(9),
		TraceId: t.string(),
		SpanId: t.string(),
		Owner: t.string().lowCardinality(),
		Repository: t.string().lowCardinality(),
		Pipeline: t.string().lowCardinality(),
		RunId: t.string(),
		RunNumber: t.uint64(),
		Attempt: t.uint16(),
		Result: t.string().lowCardinality(),
		Duration: t.uint64(),
		Url: t.string(),
		Branch: t.string(),
		Revision: t.string(),
		TriggerEvent: t.string().lowCardinality(),
		Actor: t.string().lowCardinality(),
		/** 0 when the run has no pull request. */
		PullRequest: t.uint32(),
		WorkflowPath: t.string().lowCardinality(),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.mergeTree({
		partitionKey: "toYYYYMM(Timestamp)",
		sortingKey: ["OrgId", "Timestamp", "TraceId"],
		ttl: `toDate(Timestamp) + INTERVAL ${CI_TTL_DAYS} DAY`,
	}),
})

export type CiRunsRow = InferRow<typeof ciRuns>

/**
 * CI jobs: the run span's children that name a task but not a step. Steps and runner waits are
 * left out; a job carries its own queue time. Skipped jobs are kept; the reads leave them out.
 */
export const ciJobs = defineDatasource("ci_jobs", {
	tenantColumn: "OrgId",
	description:
		"One row per CI job (a child of a github-actions run span) with workflow, job name, result, queue time, runner and failure reason pre-extracted. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Timestamp: utcDateTime64(9),
		TraceId: t.string(),
		SpanId: t.string(),
		Owner: t.string().lowCardinality(),
		Repository: t.string().lowCardinality(),
		Pipeline: t.string().lowCardinality(),
		RunId: t.string(),
		Attempt: t.uint16(),
		Job: t.string().lowCardinality(),
		Result: t.string().lowCardinality(),
		StatusCode: t.string().lowCardinality(),
		Duration: t.uint64(),
		QueueMs: t.uint32(),
		Url: t.string(),
		FailureReason: t.string(),
		RunnerName: t.string().lowCardinality(),
		RunnerLabels: t.string().lowCardinality(),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.mergeTree({
		partitionKey: "toYYYYMM(Timestamp)",
		sortingKey: ["OrgId", "Timestamp", "TraceId"],
		ttl: `toDate(Timestamp) + INTERVAL ${CI_TTL_DAYS} DAY`,
	}),
})

export type CiJobsRow = InferRow<typeof ciJobs>

export const metricsSum = defineDatasource("metrics_sum", {
	tenantColumn: "OrgId",
	description: "This is a table that contains the metrics from the OpenTelemetry Collector.",
	schema: {
		OrgId: column(t.string().lowCardinality().brand(OrgId), {
			jsonPath: "$.resource_attributes.maple_org_id",
		}),
		ResourceAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.resource_attributes",
		}),
		ResourceSchemaUrl: column(t.string(), {
			jsonPath: "$.resource_schema_url",
		}),
		ScopeName: column(t.string(), { jsonPath: "$.scope_name" }),
		ScopeVersion: column(t.string(), { jsonPath: "$.scope_version" }),
		ScopeAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.scope_attributes",
		}),
		ScopeSchemaUrl: column(t.string(), { jsonPath: "$.scope_schema_url" }),
		ServiceName: column(t.string().lowCardinality(), {
			jsonPath: "$.service_name",
		}),
		MetricName: column(t.string().lowCardinality(), {
			jsonPath: "$.metric_name",
		}),
		MetricDescription: column(t.string().lowCardinality(), {
			jsonPath: "$.metric_description",
		}),
		MetricUnit: column(t.string().lowCardinality(), {
			jsonPath: "$.metric_unit",
		}),
		Attributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.metric_attributes",
		}),
		StartTimeUnix: column(utcDateTime64(9), { jsonPath: "$.start_timestamp" }),
		TimeUnix: column(utcDateTime64(9), { jsonPath: "$.timestamp" }),
		Value: column(t.float64(), { jsonPath: "$.value" }),
		Flags: column(t.uint32(), { jsonPath: "$.flags" }),
		ExemplarsTraceId: column(t.array(t.string()), {
			jsonPath: "$.exemplars_trace_id[:]",
		}),
		ExemplarsSpanId: column(t.array(t.string()), {
			jsonPath: "$.exemplars_span_id[:]",
		}),
		ExemplarsTimestamp: column(t.array(utcDateTime64(9)), {
			jsonPath: "$.exemplars_timestamp[:]",
		}),
		ExemplarsValue: column(t.array(t.float64()), {
			jsonPath: "$.exemplars_value[:]",
		}),
		ExemplarsFilteredAttributes: column(t.array(t.map(t.string().lowCardinality(), t.string())), {
			jsonPath: "$.exemplars_filtered_attributes[:]",
		}),
		AggregationTemporality: column(t.int32(), {
			jsonPath: "$.aggregation_temporality",
		}),
		IsMonotonic: column(t.bool(), { jsonPath: "$.is_monotonic" }),
		RetentionDays: retentionDaysColumn("metrics"),
	},
	engine: engine.mergeTree({
		...rowRetentionStorage("TimeUnix"),
		sortingKey: ["OrgId", "ServiceName", "MetricName", "Attributes", "toUnixTimestamp64Nano(TimeUnix)"],
	}),
})

export type MetricsSumRow = InferRow<typeof metricsSum>

export const metricsGauge = defineDatasource("metrics_gauge", {
	tenantColumn: "OrgId",
	description: "This is a table that contains the metrics from the OpenTelemetry Collector.",
	schema: {
		OrgId: column(t.string().lowCardinality().brand(OrgId), {
			jsonPath: "$.resource_attributes.maple_org_id",
		}),
		ResourceAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.resource_attributes",
		}),
		ResourceSchemaUrl: column(t.string(), {
			jsonPath: "$.resource_schema_url",
		}),
		ScopeName: column(t.string(), { jsonPath: "$.scope_name" }),
		ScopeVersion: column(t.string(), { jsonPath: "$.scope_version" }),
		ScopeAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.scope_attributes",
		}),
		ScopeSchemaUrl: column(t.string(), { jsonPath: "$.scope_schema_url" }),
		ServiceName: column(t.string().lowCardinality(), {
			jsonPath: "$.service_name",
		}),
		MetricName: column(t.string().lowCardinality(), {
			jsonPath: "$.metric_name",
		}),
		MetricDescription: column(t.string().lowCardinality(), {
			jsonPath: "$.metric_description",
		}),
		MetricUnit: column(t.string().lowCardinality(), {
			jsonPath: "$.metric_unit",
		}),
		Attributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.metric_attributes",
		}),
		StartTimeUnix: column(utcDateTime64(9), { jsonPath: "$.start_timestamp" }),
		TimeUnix: column(utcDateTime64(9), { jsonPath: "$.timestamp" }),
		Value: column(t.float64(), { jsonPath: "$.value" }),
		Flags: column(t.uint32(), { jsonPath: "$.flags" }),
		ExemplarsTraceId: column(t.array(t.string()), {
			jsonPath: "$.exemplars_trace_id[:]",
		}),
		ExemplarsSpanId: column(t.array(t.string()), {
			jsonPath: "$.exemplars_span_id[:]",
		}),
		ExemplarsTimestamp: column(t.array(utcDateTime64(9)), {
			jsonPath: "$.exemplars_timestamp[:]",
		}),
		ExemplarsValue: column(t.array(t.float64()), {
			jsonPath: "$.exemplars_value[:]",
		}),
		ExemplarsFilteredAttributes: column(t.array(t.map(t.string().lowCardinality(), t.string())), {
			jsonPath: "$.exemplars_filtered_attributes[:]",
		}),
		RetentionDays: retentionDaysColumn("metrics"),
	},
	engine: engine.mergeTree({
		...rowRetentionStorage("TimeUnix"),
		sortingKey: ["OrgId", "ServiceName", "MetricName", "Attributes", "toUnixTimestamp64Nano(TimeUnix)"],
	}),
})

export type MetricsGaugeRow = InferRow<typeof metricsGauge>

export const metricsHistogram = defineDatasource("metrics_histogram", {
	tenantColumn: "OrgId",
	description: "This is a table that contains the metrics from the OpenTelemetry Collector.",
	schema: {
		OrgId: column(t.string().lowCardinality().brand(OrgId), {
			jsonPath: "$.resource_attributes.maple_org_id",
		}),
		ResourceAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.resource_attributes",
		}),
		ResourceSchemaUrl: column(t.string(), {
			jsonPath: "$.resource_schema_url",
		}),
		ScopeName: column(t.string(), { jsonPath: "$.scope_name" }),
		ScopeVersion: column(t.string(), { jsonPath: "$.scope_version" }),
		ScopeAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.scope_attributes",
		}),
		ScopeSchemaUrl: column(t.string(), { jsonPath: "$.scope_schema_url" }),
		ServiceName: column(t.string().lowCardinality(), {
			jsonPath: "$.service_name",
		}),
		MetricName: column(t.string().lowCardinality(), {
			jsonPath: "$.metric_name",
		}),
		MetricDescription: column(t.string().lowCardinality(), {
			jsonPath: "$.metric_description",
		}),
		MetricUnit: column(t.string().lowCardinality(), {
			jsonPath: "$.metric_unit",
		}),
		Attributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.metric_attributes",
		}),
		StartTimeUnix: column(utcDateTime64(9), { jsonPath: "$.start_timestamp" }),
		TimeUnix: column(utcDateTime64(9), { jsonPath: "$.timestamp" }),
		Count: column(t.uint64(), { jsonPath: "$.count" }),
		Sum: column(t.float64(), { jsonPath: "$.sum" }),
		BucketCounts: column(t.array(t.uint64()), {
			jsonPath: "$.bucket_counts[:]",
		}),
		ExplicitBounds: column(t.array(t.float64()), {
			jsonPath: "$.explicit_bounds[:]",
		}),
		ExemplarsTraceId: column(t.array(t.string()), {
			jsonPath: "$.exemplars_trace_id[:]",
		}),
		ExemplarsSpanId: column(t.array(t.string()), {
			jsonPath: "$.exemplars_span_id[:]",
		}),
		ExemplarsTimestamp: column(t.array(utcDateTime64(9)), {
			jsonPath: "$.exemplars_timestamp[:]",
		}),
		ExemplarsValue: column(t.array(t.float64()), {
			jsonPath: "$.exemplars_value[:]",
		}),
		ExemplarsFilteredAttributes: column(t.array(t.map(t.string().lowCardinality(), t.string())), {
			jsonPath: "$.exemplars_filtered_attributes[:]",
		}),
		Flags: column(t.uint32(), { jsonPath: "$.flags" }),
		Min: column(t.float64().nullable(), { jsonPath: "$.min" }),
		Max: column(t.float64().nullable(), { jsonPath: "$.max" }),
		AggregationTemporality: column(t.int32(), {
			jsonPath: "$.aggregation_temporality",
		}),
		RetentionDays: retentionDaysColumn("metrics"),
	},
	engine: engine.mergeTree({
		...rowRetentionStorage("TimeUnix"),
		sortingKey: ["OrgId", "ServiceName", "MetricName", "Attributes", "toUnixTimestamp64Nano(TimeUnix)"],
	}),
})

export type MetricsHistogramRow = InferRow<typeof metricsHistogram>

export const metricsExponentialHistogram = defineDatasource("metrics_exponential_histogram", {
	tenantColumn: "OrgId",
	description: "This is a table that contains the metrics from the OpenTelemetry Collector.",
	schema: {
		OrgId: column(t.string().lowCardinality().brand(OrgId), {
			jsonPath: "$.resource_attributes.maple_org_id",
		}),
		ResourceAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.resource_attributes",
		}),
		ResourceSchemaUrl: column(t.string(), {
			jsonPath: "$.resource_schema_url",
		}),
		ScopeName: column(t.string(), { jsonPath: "$.scope_name" }),
		ScopeVersion: column(t.string(), { jsonPath: "$.scope_version" }),
		ScopeAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.scope_attributes",
		}),
		ScopeSchemaUrl: column(t.string(), { jsonPath: "$.scope_schema_url" }),
		ServiceName: column(t.string().lowCardinality(), {
			jsonPath: "$.service_name",
		}),
		MetricName: column(t.string().lowCardinality(), {
			jsonPath: "$.metric_name",
		}),
		MetricDescription: column(t.string().lowCardinality(), {
			jsonPath: "$.metric_description",
		}),
		MetricUnit: column(t.string().lowCardinality(), {
			jsonPath: "$.metric_unit",
		}),
		Attributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.metric_attributes",
		}),
		StartTimeUnix: column(utcDateTime64(9), { jsonPath: "$.start_timestamp" }),
		TimeUnix: column(utcDateTime64(9), { jsonPath: "$.timestamp" }),
		Count: column(t.uint64(), { jsonPath: "$.count" }),
		Sum: column(t.float64(), { jsonPath: "$.sum" }),
		Scale: column(t.int32(), { jsonPath: "$.scale" }),
		ZeroCount: column(t.uint64(), { jsonPath: "$.zero_count" }),
		PositiveOffset: column(t.int32(), { jsonPath: "$.positive_offset" }),
		PositiveBucketCounts: column(t.array(t.uint64()), {
			jsonPath: "$.positive_bucket_counts[:]",
		}),
		NegativeOffset: column(t.int32(), { jsonPath: "$.negative_offset" }),
		NegativeBucketCounts: column(t.array(t.uint64()), {
			jsonPath: "$.negative_bucket_counts[:]",
		}),
		ExemplarsTraceId: column(t.array(t.string()), {
			jsonPath: "$.exemplars_trace_id[:]",
		}),
		ExemplarsSpanId: column(t.array(t.string()), {
			jsonPath: "$.exemplars_span_id[:]",
		}),
		ExemplarsTimestamp: column(t.array(utcDateTime64(9)), {
			jsonPath: "$.exemplars_timestamp[:]",
		}),
		ExemplarsValue: column(t.array(t.float64()), {
			jsonPath: "$.exemplars_value[:]",
		}),
		ExemplarsFilteredAttributes: column(t.array(t.map(t.string().lowCardinality(), t.string())), {
			jsonPath: "$.exemplars_filtered_attributes[:]",
		}),
		Flags: column(t.uint32(), { jsonPath: "$.flags" }),
		Min: column(t.float64().nullable(), { jsonPath: "$.min" }),
		Max: column(t.float64().nullable(), { jsonPath: "$.max" }),
		AggregationTemporality: column(t.int32(), {
			jsonPath: "$.aggregation_temporality",
		}),
		RetentionDays: retentionDaysColumn("metrics"),
	},
	engine: engine.mergeTree({
		...rowRetentionStorage("TimeUnix"),
		sortingKey: ["OrgId", "ServiceName", "MetricName", "Attributes", "toUnixTimestamp64Nano(TimeUnix)"],
	}),
})

export type MetricsExponentialHistogramRow = InferRow<typeof metricsExponentialHistogram>

/**
 * Hourly catalog of distinct metrics — one row per
 * (OrgId, Hour, MetricType, ServiceName, MetricName) — with datapoint counts
 * and first/last-seen timestamps. AggregatingMergeTree MV target, fed by one
 * MV per raw metric table. Powers the Metrics page discovery queries
 * (`listMetricsQuery` / `metricsSummaryQuery`) so they read a tiny rollup
 * instead of scanning raw datapoints.
 */
export const metricCatalog = defineDatasource("metric_catalog", {
	tenantColumn: "OrgId",
	description:
		"Hourly catalog of distinct metrics (name/type/service) with datapoint counts, first/last-seen and the temporalities reported (Temporalities bits: 1 delta, 2 cumulative). AggregatingMergeTree MV target; powers the Metrics page discovery queries.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		MetricType: t.string().lowCardinality(),
		ServiceName: t.string().lowCardinality(),
		MetricName: t.string().lowCardinality(),
		MetricDescription: t.simpleAggregateFunction("anyLast", t.string()),
		MetricUnit: t.simpleAggregateFunction("anyLast", t.string()),
		IsMonotonic: t.simpleAggregateFunction("anyLast", t.uint8()),
		DataPointCount: t.simpleAggregateFunction("sum", t.uint64()),
		FirstSeen: t.simpleAggregateFunction("min", utcDateTime()),
		LastSeen: t.simpleAggregateFunction("max", utcDateTime()),
		// The OTLP temporalities the hour's points carried, as bits: 1 delta, 2 cumulative, 3 both.
		// 0: none (a gauge, an unspecified temporality, or an hour written before the column).
		Temporalities: t.simpleAggregateFunction("groupBitOr", t.uint8()),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Hour)",
		sortingKey: ["OrgId", "MetricType", "ServiceName", "MetricName", "Hour"],
		ttl: "toDate(Hour) + INTERVAL 90 DAY",
	}),
})

export type MetricCatalogRow = InferRow<typeof metricCatalog>

/** A `metric_resources` bucket (`toStartOfFiveMinutes` in its views): PromQL's lookback at most. */
export const METRIC_RESOURCES_BUCKET_SECONDS = 300

/**
 * The resources that reported metrics per 5 minutes, with their first and last report: PromQL's
 * `target_info` reads it, and two views fold it into the attribute rollups (`metric_resource`).
 * Created empty: a read takes raw points before `FirstInsertedAt`. Bound: resources x 288 a day.
 */
export const metricResources = defineDatasource("metric_resources", {
	tenantColumn: "OrgId",
	description:
		"Resources that reported metrics per 5-minute bucket (service, the job and instance datapoint attributes, resource attributes): datapoint count, first and last report. Populated by materialized views from the four raw metric tables; holds no rows from before it was created.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Bucket: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		// The datapoint attributes `job` and `instance`, which override the resource's in PromQL labels.
		Job: t.string(),
		Instance: t.string(),
		ResourceAttributes: t.map(t.string().lowCardinality(), t.string()),
		Samples: t.simpleAggregateFunction("sum", t.uint64()),
		FirstSeen: t.simpleAggregateFunction("min", utcDateTime64(9)),
		LastSeen: t.simpleAggregateFunction("max", utcDateTime64(9)),
		// When a view first wrote the row: coverage starts the bucket after an org's earliest one.
		// Insert time, not `Bucket`: a late point lands in a bucket whose earlier points predate the views.
		FirstInsertedAt: t.simpleAggregateFunction("min", utcDateTime()),
		// The raw points' period, so a bucket of a short-period source expires with its points.
		RetentionDays: t.uint16().default(DEFAULT_RETENTION_DAYS.metrics),
	},
	engine: engine.aggregatingMergeTree({
		...rowRetentionStorage("Bucket"),
		// The hour leads the bucket so a resource's twelve rows of an hour sit together and its map
		// compresses to about one copy.
		sortingKey: [
			"OrgId",
			"toStartOfHour(Bucket)",
			"ServiceName",
			"Job",
			"Instance",
			"ResourceAttributes",
			"Bucket",
			"RetentionDays",
		],
		// Reads seek on the org and the hour: the whole resource map stays out of the index.
		primaryKey: ["OrgId", "toStartOfHour(Bucket)", "ServiceName"],
	}),
})

export type MetricResourcesRow = InferRow<typeof metricResources>

/**
 * The CloudWatch stream's `aws.*` points per series and hour, from `metrics_sum` and
 * `metrics_gauge`, with region and account lifted out of `ResourceAttributes`. The AWS infra
 * reads take whole hours from here instead of scanning raw points and their resource maps.
 * Cardinality: AWS series (metric x dimension set x resource) x hours, no fan-out.
 */
export const awsMetricsHourly = defineDatasource("aws_metrics_hourly", {
	tenantColumn: "OrgId",
	description:
		"Hourly per AWS metric series (metric, table, service, point attributes, cloud.region, cloud.account.id): sum, count, max and newest point of the CloudWatch metric stream's aws.* metrics. Populated by materialized views from metrics_sum and metrics_gauge.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		// `sum` or `gauge`: the raw table the series came from.
		MetricType: t.string().lowCardinality(),
		MetricName: t.string().lowCardinality(),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		Attributes: t.map(t.string().lowCardinality(), t.string()),
		CloudRegion: t.string().lowCardinality(),
		CloudAccountId: t.string().lowCardinality(),
		Total: t.simpleAggregateFunction("sum", t.float64()),
		Samples: t.simpleAggregateFunction("sum", t.uint64()),
		Peak: t.simpleAggregateFunction("max", t.float64()),
		LastSeen: t.simpleAggregateFunction("max", utcDateTime()),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Hour)",
		sortingKey: [
			"OrgId",
			"MetricType",
			"MetricName",
			"Hour",
			"ServiceName",
			"Attributes",
			"CloudRegion",
			"CloudAccountId",
		],
		ttl: "toDate(Hour) + INTERVAL 90 DAY",
	}),
})

export type AwsMetricsHourlyRow = InferRow<typeof awsMetricsHourly>

/**
 * The Google Cloud poller's `gcp.*` points per series and hour, from `metrics_sum` and
 * `metrics_gauge`, without the per-statement metrics. The Google Cloud infra reads take whole hours
 * from here. Cardinality: polled series x hours, no fan-out.
 */
export const gcpMetricsHourly = defineDatasource("gcp_metrics_hourly", {
	tenantColumn: "OrgId",
	description:
		"Hourly per Google Cloud metric series (metric, table, service, point attributes, identity resource attributes): sum, count and per-database minutes of the poller's gcp.* metrics, Query Insights per statement excluded. Populated by materialized views from metrics_sum and metrics_gauge.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		// `sum` or `gauge`: the raw table the series came from.
		MetricType: t.string().lowCardinality(),
		MetricName: t.string().lowCardinality(),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		// `ResourceAttributes` filtered to `GCP_ROLLUP_RESOURCE_KEYS`.
		Resource: t.map(t.string().lowCardinality(), t.string()),
		Attributes: t.map(t.string().lowCardinality(), t.string()),
		Total: t.simpleAggregateFunction("sum", t.float64()),
		Samples: t.simpleAggregateFunction("sum", t.uint64()),
		// The minutes of a gauge kept per database, so its mean counts a minute once over all of them.
		DatabaseMinutes: t.aggregateFunction("uniqIf", utcDateTime(), t.uint8()),
		// The raw points' period, so an hour of a short-period source expires with its points.
		RetentionDays: t.uint16().default(DEFAULT_RETENTION_DAYS.metrics),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		...rowRetentionStorage("Hour"),
		sortingKey: [
			"OrgId",
			"MetricType",
			"MetricName",
			"Hour",
			"ServiceName",
			"Resource",
			"Attributes",
			"RetentionDays",
		],
	}),
})

export type GcpMetricsHourlyRow = InferRow<typeof gcpMetricsHourly>

/**
 * The infra pages' metrics (`INFRA_ROLLUP_METRICS`) per series, hour and retention period, keeping only the
 * keys those pages read, so a host's per-core CPU points fold into one row. Bound: raw series x hours.
 */
export const infraMetricsHourly = defineDatasource("infra_metrics_hourly", {
	tenantColumn: "OrgId",
	description:
		"Hourly per infra metric series (metric, table, kept resource and point attributes): sum, count, max, min, positive-only stats, first and last seen, earliest, latest and peak-time states of the host, Kubernetes and container metrics. Populated by materialized views from metrics_sum and metrics_gauge.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		// `sum` or `gauge`: the raw table the series came from.
		MetricType: t.string().lowCardinality(),
		MetricName: t.string().lowCardinality(),
		Hour: utcDateTime(),
		// `ResourceAttributes` and `Attributes` filtered to `INFRA_ROLLUP_RESOURCE_KEYS` / `_POINT_KEYS`.
		Resource: t.map(t.string().lowCardinality(), t.string()),
		Point: t.map(t.string().lowCardinality(), t.string()),
		Total: t.simpleAggregateFunction("sum", t.float64()),
		Samples: t.simpleAggregateFunction("sum", t.uint64()),
		Peak: t.simpleAggregateFunction("max", t.float64()),
		Floor: t.simpleAggregateFunction("min", t.float64()),
		PositiveTotal: t.simpleAggregateFunction("sum", t.float64()),
		PositiveSamples: t.simpleAggregateFunction("sum", t.uint64()),
		// The smallest positive point; inf when the hour had none.
		PositiveFloor: t.simpleAggregateFunction("min", t.float64()),
		FirstSeen: t.simpleAggregateFunction("min", utcDateTime64(9)),
		LastSeen: t.simpleAggregateFunction("max", utcDateTime64(9)),
		// argMin / argMax of Value by TimeUnix (the value type rides in the function name, see LastValue).
		Earliest: t.aggregateFunction("argMin, Float64", t.dateTime64(9)),
		Latest: t.aggregateFunction("argMax, Float64", t.dateTime64(9)),
		// When the series first reached its peak: argMax(TimeUnix, Value * 2^32 - toUnixTimestamp(TimeUnix)).
		PeakAt: t.aggregateFunction("argMax, DateTime64(9)", t.float64()),
		// The raw points' period, so an hour of a short-period source expires with its points.
		RetentionDays: t.uint16().default(DEFAULT_RETENTION_DAYS.metrics),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		...rowRetentionStorage("Hour"),
		sortingKey: ["OrgId", "MetricName", "Hour", "MetricType", "Resource", "Point", "RetentionDays"],
	}),
})

export type InfraMetricsHourlyRow = InferRow<typeof infraMetricsHourly>

/**
 * Pre-aggregated attribute keys with hourly usage counts, one `AttributeScope` per signal and map
 * (`ATTRIBUTE_SCOPES`): `span`, `resource` (traces), `log`, `log_resource`, `metric` (datapoint
 * attributes of every metric type) and `metric_resource` (from `metric_resources`).
 */
export const attributeKeysHourly = defineDatasource("attribute_keys_hourly", {
	tenantColumn: "OrgId",
	description:
		"Pre-aggregated attribute keys with hourly usage counts. AttributeScope: span and resource (traces), log and log_resource (logs), metric and metric_resource (metrics).",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		AttributeKey: t.string().lowCardinality(),
		AttributeScope: t.string().lowCardinality(),
		UsageCount: t.simpleAggregateFunction("sum", t.uint64()),
	},
	// Preserve hours older than the 30-day raw source while the source schema
	// change causes Tinybird to rebuild dependent materialized pipes.
	forwardQuery: `SELECT *`,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Hour)",
		sortingKey: ["OrgId", "AttributeScope", "Hour", "AttributeKey"],
		ttl: "toDate(Hour) + INTERVAL 90 DAY",
	}),
})

export type AttributeKeysHourlyRow = InferRow<typeof attributeKeysHourly>

/**
 * Pre-aggregated attribute values with hourly usage counts, in the scopes of `attribute_keys_hourly`.
 * Every view applies `attributeValueCardinalityBound`; the two per-signal resource scopes also leave
 * out `PER_INSTANCE_RESOURCE_KEYS`.
 */
export const attributeValuesHourly = defineDatasource("attribute_values_hourly", {
	tenantColumn: "OrgId",
	description:
		"Pre-aggregated attribute values with hourly usage counts. AttributeScope: span and resource (traces), log and log_resource (logs), metric and metric_resource (metrics).",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		AttributeKey: t.string().lowCardinality(),
		AttributeValue: t.string(),
		AttributeScope: t.string().lowCardinality(),
		UsageCount: t.simpleAggregateFunction("sum", t.uint64()),
	},
	// Preserve hours older than the 30-day raw source while the source schema
	// change causes Tinybird to rebuild dependent materialized pipes.
	forwardQuery: `SELECT *`,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Hour)",
		sortingKey: ["OrgId", "AttributeScope", "AttributeKey", "Hour", "AttributeValue"],
		ttl: "toDate(Hour) + INTERVAL 90 DAY",
	}),
})

export type AttributeValuesHourlyRow = InferRow<typeof attributeValuesHourly>

/**
 * One row per alert rule evaluation (approximately one per rule per group per minute).
 * Durable audit trail of every check — the underlying signal that incidents are derived from.
 *
 * Status/IncidentTransition/Comparator/SignalType are LowCardinality(String); their literal
 * values must stay in sync with the runtime literals in `packages/domain/src/http/alerts.ts`
 * and `NormalizedRule`.
 */
export const alertChecks = defineDatasource("alert_checks", {
	tenantColumn: "OrgId",
	description:
		"One row per alert rule evaluation. Durable audit trail of checks: status, observed value, threshold, sample count, incident linkage.",
	// jsonPaths enabled: alert_checks is ingested directly via POST /v0/events from
	// AlertsService.processEvaluation, not via a materialized view. Each column gets
	// an auto-generated `$.ColumnName` path matching the NDJSON keys in AlertChecksRow.
	// Status/SignalType/Comparator/IncidentTransition use LowCardinality(String) — not
	// Enum8 — because Tinybird's /v0/events JSONPath ingestion doesn't support Enum8.
	// The runtime literals live in http/alerts.ts and NormalizedRule; TS narrows them
	// at the assignment site in AlertsService.processEvaluation.
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		RuleId: t.string(),
		GroupKey: t.string(),
		Timestamp: utcDateTime64(3),
		Status: t.string().lowCardinality(),
		SignalType: t.string().lowCardinality(),
		Comparator: t.string().lowCardinality(),
		Threshold: t.float64(),
		ObservedValue: t.float64().nullable(),
		SampleCount: t.uint32(),
		WindowMinutes: t.uint16(),
		WindowStart: utcDateTime64(3),
		WindowEnd: utcDateTime64(3),
		ConsecutiveBreaches: t.uint16(),
		ConsecutiveHealthy: t.uint16(),
		IncidentId: t.string().nullable(),
		IncidentTransition: t.string().lowCardinality(),
		EvaluationDurationMs: t.uint32(),
		// Populated on Status='error' rows (failed evaluations). ErrorCategory uses
		// empty string (not NULL) for non-error rows — LowCardinality(Nullable) is
		// awkward in ClickHouse.
		ErrorMessage: t.string().nullable(),
		ErrorCategory: t.string().lowCardinality(),
		// Why a skipped check skipped (no_data, below_min_samples, no_value); '' otherwise.
		// Last, where migration 0036's ADD COLUMN puts it.
		SkipReason: t.string().lowCardinality().default(""),
		// Highest severity tier the check breached (warning, critical); '' otherwise.
		Level: t.string().lowCardinality().default(""),
	},
	engine: engine.mergeTree({
		partitionKey: "toDate(Timestamp)",
		sortingKey: ["OrgId", "RuleId", "GroupKey", "Timestamp"],
		ttl: "toDate(Timestamp) + INTERVAL 365 DAY",
	}),
})

export type AlertChecksRow = InferRow<typeof alertChecks>

/**
 * The org-wide audit log: one row per allowed or denied action, and per read
 * of telemetry or session replays, attributed to the user, API key, agent, or
 * Maple itself that performed it. Written by the API through `ingest` (the
 * audit events queue consumer, or the producer directly when no queue is
 * bound) and read only by the admin-gated `GET /v2/audit_log`; never fed by a
 * materialized view and never routed to a BYO ClickHouse — the log is Maple's
 * record, not the customer warehouse's.
 *
 * Absent values are empty strings rather than NULL: `LowCardinality(Nullable)`
 * is awkward in ClickHouse and every read maps `''` back to `null` on the wire.
 * `Changes`/`Metadata` hold JSON documents (`''` when none); `ChangedFields`
 * keeps the touched field names queryable without parsing `Changes`.
 *
 * Six-year retention: HIPAA §164.316(b)(2) keeps required documentation for six
 * years, and the audit trail is the documentation of who accessed what.
 */
export const auditLog = defineDatasource("audit_log", {
	tenantColumn: "OrgId",
	description:
		"Org-wide audit trail: allowed and denied actions plus telemetry/session-replay reads, attributed to the user, API key, or agent that performed them. Admin-only; read through GET /v2/audit_log.",
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Id: t.string(),
		OccurredAt: utcDateTime64(3),
		RecordedAt: utcDateTime64(3),
		ActorType: t.string().lowCardinality(),
		UserId: t.string(),
		ApiKeyId: t.string(),
		ActorId: t.string(),
		ActorLabel: t.string(),
		AffectedUserId: t.string(),
		Source: t.string().lowCardinality(),
		Action: t.string().lowCardinality(),
		Outcome: t.string().lowCardinality(),
		DenialReason: t.string(),
		ResourceType: t.string().lowCardinality(),
		ResourceId: t.string(),
		// `[:]` is what lets the Events API map a JSON array onto Array(String).
		ChangedFields: column(t.array(t.string()), { jsonPath: "$.ChangedFields[:]" }),
		Changes: t.string(),
		Metadata: t.string(),
		RequestId: t.string(),
		OriginIp: t.string(),
		OriginCountry: t.string().lowCardinality(),
	},
	// ReplacingMergeTree keyed on the entry id makes queue redelivery idempotent:
	// a second delivery of the same event collapses at the next merge. Until
	// then a page can carry both copies; `AuditLogService.list` drops the
	// repeat by id.
	engine: engine.replacingMergeTree({
		partitionKey: "toYYYYMM(OccurredAt)",
		sortingKey: ["OrgId", "OccurredAt", "Id"],
		ttl: "toDate(OccurredAt) + INTERVAL 2190 DAY",
	}),
})

export type AuditLogRow = InferRow<typeof auditLog>

/**
 * Audit events from every connected platform, and Maple's own changes and refusals, in one shape.
 * Written only by provider adapters, never from OTLP. `''` is absent; `Raw` is the payload as JSON.
 */
export const auditTrailEvents = defineDatasource("audit_trail_events", {
	tenantColumn: "OrgId",
	description:
		"Audit events from connected platforms and Maple itself, normalized to one shape: who did what to which target, with what outcome. Admin-only; read through the Security hub.",
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		// A hash of Provider, Account and ProviderEventId: a redelivery writes the same key.
		Id: t.string(),
		OccurredAt: utcDateTime64(3),
		// When Maple stored the row. Detections window on it: a polled event arrives late.
		IngestedAt: utcDateTime64(3),
		Provider: t.string().lowCardinality(),
		Account: t.string(),
		ProviderEventId: t.string(),
		ActorType: t.string().lowCardinality(),
		ActorId: t.string(),
		ActorName: t.string(),
		ActorEmail: t.string(),
		Action: t.string().lowCardinality(),
		Category: t.string().lowCardinality(),
		Outcome: t.string().lowCardinality(),
		// Why it failed or was refused, in the platform's words.
		OutcomeReason: t.string(),
		TargetType: t.string().lowCardinality(),
		TargetId: t.string(),
		TargetName: t.string(),
		OriginIp: t.string(),
		OriginCountry: t.string().lowCardinality(),
		UserAgent: t.string(),
		Raw: t.string(),
		// Falls as IngestedAt rises, so a merge keeps the first write: a redelivered event keeps
		// its first IngestedAt and never moves into a later detection window.
		Version: t.uint64(),
	},
	indexes: [{ name: "idx_ingested_at", expr: "IngestedAt", type: "minmax", granularity: 1 }],
	engine: engine.replacingMergeTree({
		partitionKey: "toYYYYMM(OccurredAt)",
		sortingKey: ["OrgId", "OccurredAt", "Id"],
		ver: "Version",
		// Thirteen months: a year of history plus a month to compare against.
		ttl: "toDate(OccurredAt) + INTERVAL 400 DAY",
	}),
})

export type AuditTrailEventsRow = InferRow<typeof auditTrailEvents>

/**
 * Minute-grain operation metrics used by the service-detail Operations panel.
 * The operation name is normalized once by the write-side MV, while exact and
 * sampling-weighted counts are retained side-by-side. Duration aggregates are
 * deliberately unweighted to preserve the existing service-operations API
 * semantics.
 *
 * Populated by materialized view, not direct ingestion.
 */
export const serviceOperationsMinutely = defineDatasource("service_operations_minutely", {
	tenantColumn: "OrgId",
	description:
		"Minute-grain service operation metrics with normalized HTTP names, exact and sampling-weighted counts, and unweighted duration t-digest state.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Minute: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
		// Falls back to url.path when no route template exists; keep this a plain
		// String so high-cardinality paths do not churn a LowCardinality dictionary.
		SpanName: t.string(),
		SpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		EstimatedSpanCount: t.simpleAggregateFunction("sum", t.float64()),
		ErrorCount: t.simpleAggregateFunction("sum", t.uint64()),
		EstimatedErrorCount: t.simpleAggregateFunction("sum", t.float64()),
		DurationSum: t.simpleAggregateFunction("sum", t.float64()),
		DurationQuantiles: t.aggregateFunction("quantilesTDigest(0.5, 0.95)", t.uint64()),
		// Discriminators added by migration 0023, as additive MEASURES rather than
		// GROUP BY dimensions: a new dimension would have to join the sorting key,
		// and on an AggregatingMergeTree a non-key column merges rows together and
		// sums across the values you were trying to separate. Counting instead keeps
		// the grain, the cardinality and the sorting key exactly as they were.
		//
		// ClassifiedSpanCount is written only by the post-0023 MV, so a bucket where
		// it is 0 predates the migration and its two siblings mean "unknown", not
		// "none" — that distinction is what stops historical windows reading as
		// zero-endpoint. Nothing is backfilled: raw `traces` keeps 30 days against
		// this table's 90, so a backfill could only ever repair part of the window.
		ClassifiedSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		// Spans that actually served a request. Outbound HTTP calls normalize to the
		// same `METHOD /path` name as an endpoint, so without this the API tab lists
		// a service's own outbound calls as endpoints it serves.
		ServerSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		// Spans that carried `http.route`. The normalized name falls back to
		// `url.path`, so a route template and a raw URL are indistinguishable in
		// SpanName alone — this is the difference.
		RoutedSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		// HTTP measures added by migration 0048, additive for the reason above. Only the
		// post-0048 view writes HttpClassifiedSpanCount, so a bucket where it is 0
		// predates the migration and the five below mean UNKNOWN there, not "no errors".
		// Not backfilled, like 0023. All five count Server spans only (see
		// `SERVICE_OPERATIONS_HTTP_MEASURES`), matching `service_endpoint_details_hourly`.
		HttpClassifiedSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		// Spans carrying an HTTP response status code; the denominator of the status mix.
		HttpStatusCount: t.simpleAggregateFunction("sum", t.uint64()),
		Http4xxCount: t.simpleAggregateFunction("sum", t.uint64()),
		Http5xxCount: t.simpleAggregateFunction("sum", t.uint64()),
		// `http.request.body.size` (legacy `http.request_content_length`) where present.
		RequestBodyBytes: t.simpleAggregateFunction("sum", t.uint64()),
		RequestBodyCount: t.simpleAggregateFunction("sum", t.uint64()),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Minute)",
		sortingKey: ["OrgId", "ServiceName", "DeploymentEnv", "Minute", "SpanName"],
		ttl: "toDate(Minute) + INTERVAL 90 DAY",
	}),
	// The SpanName LowCardinality(String) -> String migration is COMPLETE: the
	// deployed datasource already carries the widened column, so the schema here
	// is ALTER-compatible with live and no backfill runs. Keeping the completed
	// `CAST(SpanName, 'String')` forward query around makes Tinybird reject every
	// later deploy ("leftover forward query that is no longer needed") — same
	// cleanup as `service_map_db_edges_hourly` and friends.
})

export type ServiceOperationsMinutelyRow = InferRow<typeof serviceOperationsMinutely>

/**
 * Hour-grain companion to service_operations_minutely. It keeps the normalized
 * operation identity and mergeable latency state for one year without paying
 * the minute-level row cardinality for the full horizon.
 */
export const serviceOperationsHourly = defineDatasource("service_operations_hourly", {
	tenantColumn: "OrgId",
	description:
		"Hourly service operation metrics merged from the minutely rollup for one-year operation history.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
		SpanName: t.string(),
		SpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		EstimatedSpanCount: t.simpleAggregateFunction("sum", t.float64()),
		ErrorCount: t.simpleAggregateFunction("sum", t.uint64()),
		EstimatedErrorCount: t.simpleAggregateFunction("sum", t.float64()),
		DurationSum: t.simpleAggregateFunction("sum", t.float64()),
		DurationQuantiles: t.aggregateFunction("quantilesTDigest(0.5, 0.95)", t.uint64()),
		// Discriminators added by migration 0023, as additive MEASURES rather than
		// GROUP BY dimensions: a new dimension would have to join the sorting key,
		// and on an AggregatingMergeTree a non-key column merges rows together and
		// sums across the values you were trying to separate. Counting instead keeps
		// the grain, the cardinality and the sorting key exactly as they were.
		//
		// ClassifiedSpanCount is written only by the post-0023 MV, so a bucket where
		// it is 0 predates the migration and its two siblings mean "unknown", not
		// "none" — that distinction is what stops historical windows reading as
		// zero-endpoint. Nothing is backfilled: raw `traces` keeps 30 days against
		// this table's 365, so a backfill could only ever repair part of the window.
		ClassifiedSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		// Spans that actually served a request. Outbound HTTP calls normalize to the
		// same `METHOD /path` name as an endpoint, so without this the API tab lists
		// a service's own outbound calls as endpoints it serves.
		ServerSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		// Spans that carried `http.route`. The normalized name falls back to
		// `url.path`, so a route template and a raw URL are indistinguishable in
		// SpanName alone — this is the difference.
		RoutedSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		// Migration 0048's HTTP measures, summed from the minutely tier; see there.
		HttpClassifiedSpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		HttpStatusCount: t.simpleAggregateFunction("sum", t.uint64()),
		Http4xxCount: t.simpleAggregateFunction("sum", t.uint64()),
		Http5xxCount: t.simpleAggregateFunction("sum", t.uint64()),
		RequestBodyBytes: t.simpleAggregateFunction("sum", t.uint64()),
		RequestBodyCount: t.simpleAggregateFunction("sum", t.uint64()),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toYYYYMM(Hour)",
		sortingKey: ["OrgId", "ServiceName", "DeploymentEnv", "Hour", "SpanName"],
		ttl: "toDate(Hour) + INTERVAL 365 DAY",
	}),
})

export type ServiceOperationsHourlyRow = InferRow<typeof serviceOperationsHourly>

/**
 * Per-endpoint HTTP detail for the service API tab: status and `error.type` mix,
 * latency and request-body distributions, top user agents and the slowest request,
 * per hour. Server spans with a response status only, keyed on the same normalized
 * SpanName as `service_operations_*` so the two join.
 *
 * Cardinality: routes x status codes x error types per (service, env, hour). Routes
 * are bounded by `service_operations_*` already; codes are a few per route and
 * `error.type` is the status or an exception class, so expect ~2-5 rows per route
 * per hour. A service without `http.route` falls back to `url.path` here too.
 * `UserAgents` holds up to 30 counters per row, so its state grows with the number
 * of distinct agents per route, not with traffic.
 *
 * Single hour-grain tier on purpose: the reads floor the window to whole hours
 * (deliberately approximate, like `serviceHealthSnapshot`) and nothing splices it.
 */
export const serviceEndpointDetailsHourly = defineDatasource("service_endpoint_details_hourly", {
	tenantColumn: "OrgId",
	description:
		"Hourly HTTP server endpoint detail per status code and error.type: counts, latency and request-body t-digests, top user agents and the slowest request. Populated by materialized view.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		ServiceName: t.string().lowCardinality(),
		Hour: utcDateTime(),
		DeploymentEnv: t.string().lowCardinality(),
		// Plain String like `service_operations_*`: a url.path fallback can be high-cardinality.
		SpanName: t.string(),
		HttpStatusCode: t.string().lowCardinality(),
		ErrorType: t.string().lowCardinality(),
		SpanCount: t.simpleAggregateFunction("sum", t.uint64()),
		EstimatedSpanCount: t.simpleAggregateFunction("sum", t.float64()),
		DurationQuantiles: t.aggregateFunction("quantilesTDigest(0.5, 0.95, 0.99)", t.uint64()),
		// Only spans that carry a body size feed the digest; read it with `quantilesTDigestIfMerge`.
		BodySizeQuantiles: t.aggregateFunction("quantilesTDigestIf(0.5, 0.95, 0.99)", t.uint64(), t.uint8()),
		BodySizeMax: t.simpleAggregateFunction("max", t.uint64()),
		BodyCount: t.simpleAggregateFunction("sum", t.uint64()),
		// Keeps (value, count, error) per agent, so the merged list carries counts.
		UserAgents: t.aggregateFunction("approx_top_k(10)", t.string()),
		SlowestDuration: t.simpleAggregateFunction("max", t.uint64()),
		SlowestTraceId: t.aggregateFunction("argMax", t.string(), t.uint64()),
		SlowestTimestamp: t.aggregateFunction("argMax", utcDateTime64(9), t.uint64()),
		// -1 when the slowest request carried no body size: argMax skips a NULL argument.
		SlowestBodySize: t.aggregateFunction("argMax", t.int64(), t.uint64()),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toYYYYMM(Hour)",
		sortingKey: [
			"OrgId",
			"ServiceName",
			"Hour",
			"DeploymentEnv",
			"SpanName",
			"HttpStatusCode",
			"ErrorType",
		],
		ttl: "toDate(Hour) + INTERVAL 90 DAY",
	}),
})

export type ServiceEndpointDetailsHourlyRow = InferRow<typeof serviceEndpointDetailsHourly>

/**
 * Generalized hourly aggregating MV target for traces. Stores partial state
 * (`-State` aggregates) keyed on the dimensions that show up in 90%+ of
 * traces queries. Query layer finalizes via `-Merge` combinators at read
 * time, so a single MV serves timeseries, breakdown, and service-overview
 * shapes for any combination of these dimensions.
 *
 * Sample-aware from day one — counts and quantiles are weighted by
 * `SampleRate`, so upstream sampling does not bias dashboards.
 *
 * Populated by materialized view, not direct ingestion.
 *
 * SOURCE TTL: 30d (matches `traces.ttl`). Update in lockstep if raw TTL
 * changes — see docs/persistence.md.
 */
export const tracesAggregatesHourly = defineDatasource("traces_aggregates_hourly", {
	tenantColumn: "OrgId",
	description:
		"Hourly pre-aggregated trace metrics with sampling-weighted state columns. Generalized MV target for timeseries/breakdown/service-overview queries. AggregatingMergeTree.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		SpanName: t.string().lowCardinality(),
		SpanKind: t.string().lowCardinality(),
		StatusCode: t.string().lowCardinality(),
		IsEntryPoint: t.uint8(),
		DeploymentEnv: t.string().lowCardinality(),
		// Sample-corrected count: sum of SampleRate (1.0 for unsampled, >1 for sampled)
		WeightedCount: t.simpleAggregateFunction("sum", t.float64()),
		// Sample-corrected duration sum: sum(Duration * SampleRate). Pair with WeightedCount for weighted avg.
		WeightedDurationSum: t.simpleAggregateFunction("sum", t.float64()),
		// Sample-corrected error count: sum of SampleRate for error spans
		WeightedErrorCount: t.simpleAggregateFunction("sum", t.float64()),
		// Quantile state (t-digest, weighted) — finalize with
		// quantilesTDigestWeightedMerge(0.5, 0.95, 0.99)(DurationQuantiles),
		// which returns Array(Float64) of [p50, p95, p99].
		//
		// CH type sig: AggregateFunction(quantilesTDigestWeighted(...), value_type, weight_type)
		// Tinybird SDK's aggregateFunction(func, type) only emits one type slot,
		// so we smuggle the value type (UInt64 for Duration) into the function
		// name and pass the weight type (UInt32 for toUInt32(SampleRate)) as
		// the explicit type argument. Generated SQL:
		//   AggregateFunction(quantilesTDigestWeighted(0.5, 0.95, 0.99), UInt64, UInt32)
		DurationQuantiles: t.aggregateFunction(
			"quantilesTDigestWeighted(0.5, 0.95, 0.99), UInt64",
			t.uint32(),
		),
		// Min/max are not weighted — true population extremes
		DurationMin: t.simpleAggregateFunction("min", t.uint64()),
		DurationMax: t.simpleAggregateFunction("max", t.uint64()),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Hour)",
		sortingKey: [
			"OrgId",
			"Hour",
			"ServiceName",
			"SpanName",
			"SpanKind",
			"StatusCode",
			"IsEntryPoint",
			"DeploymentEnv",
		],
		ttl: "toDate(Hour) + INTERVAL 365 DAY",
	}),
})

export type TracesAggregatesHourlyRow = InferRow<typeof tracesAggregatesHourly>

/**
 * Hourly per-series last-value rollup of the span-metrics `calls` counter, so
 * the dashboard's sampling-aware throughput reads pre-aggregated data for
 * completed hours instead of scanning raw `metrics_sum` with a window function
 * (the ~7s p95 offender). Per-series identity =
 * (ServiceName, MetricName, SpanKind, AttrFingerprint, ResourceFingerprint,
 * StartTimeUnix); `LastValue` is the cumulative counter at the end of each hour
 * (argMax by TimeUnix). Per-hour increase = LastValue(hour) − LastValue(prev
 * hour) per series, summed per service — telescopes to exactly what
 * `metricsTimeseriesRateQuery` computes (the in-progress hour stays on the live
 * window query; see query-engine runtime).
 *
 * Populated by materialized view, not direct ingestion.
 *
 * SOURCE TTL: 90d (matches `metrics_sum.ttl`). Update in lockstep if raw TTL
 * changes — see docs/persistence.md.
 */
export const spanMetricsCallsHourly = defineDatasource("span_metrics_calls_hourly", {
	tenantColumn: "OrgId",
	description:
		"Hourly per-series last-value (argMax) rollup of the span-metrics calls counter. AggregatingMergeTree MV target powering sampling-aware throughput without scanning raw metrics_sum.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		MetricName: t.string().lowCardinality(),
		SpanKind: t.string().lowCardinality(),
		// cityHash64 fingerprints of the metric / resource attribute Maps — a
		// fixed-width series identity (mirrors the window-query partition fix in
		// metricsTimeseriesRateQuery).
		AttrFingerprint: t.uint64(),
		ResourceFingerprint: t.uint64(),
		// Counter-reset epoch; isolates accumulation runs within one series.
		StartTimeUnix: utcDateTime64(9),
		// Cumulative counter value at the end of the hour for this series-epoch.
		// Finalize with argMaxMerge(LastValue). Tinybird's aggregateFunction(func,
		// type) emits one type slot, so the value type (Float64) is smuggled into
		// the function name and the key type (DateTime64(9)) is the type arg:
		//   AggregateFunction(argMax, Float64, DateTime64(9))
		LastValue: t.aggregateFunction("argMax, Float64", t.dateTime64(9)),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Hour)",
		sortingKey: [
			"OrgId",
			"Hour",
			"ServiceName",
			"MetricName",
			"SpanKind",
			"AttrFingerprint",
			"ResourceFingerprint",
			"StartTimeUnix",
		],
		ttl: "toDate(Hour) + INTERVAL 90 DAY",
	}),
})

export type SpanMetricsCallsHourlyRow = InferRow<typeof spanMetricsCallsHourly>

/**
 * The span-metrics calls counter (`SPAN_CALLS_METRICS`) per series, start time and hour. It keeps
 * what an hour's increase needs: first, last and highest value, or the total of delta points.
 * Replaces `span_metrics_calls_hourly`, whose last value alone misses restarts, new series and
 * delta points. Bound: series x hours, more when a series restarts.
 */
export const spanCallsHourly = defineDatasource("span_calls_hourly", {
	tenantColumn: "OrgId",
	description:
		"Hourly span-metrics calls per series and counter start: first, last and highest value of a cumulative counter, total of a delta one. Populated by a materialized view from metrics_sum.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		MetricName: t.string().lowCardinality(),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		// `service.namespace`, which a namespace-limited role is kept to.
		ServiceNamespace: t.string().lowCardinality(),
		SpanKind: t.string().lowCardinality(),
		// The series: hashes of the instrumentation scope, the labels and the resource attributes.
		ScopeHash: t.uint64(),
		AttributesHash: t.uint64(),
		ResourceHash: t.uint64(),
		// 1: delta points, whose `Total` is the increase. 0: a running total.
		IsDelta: t.uint8(),
		// When the counter started; a later one is a restart. 0 for delta points, which each start anew.
		CounterStart: utcDateTime64(9),
		FirstValue: t.aggregateFunction("argMin, Float64", t.dateTime64(9)),
		LastValue: t.aggregateFunction("argMax, Float64", t.dateTime64(9)),
		// Above the last value: the counter dropped within the hour without a new start time.
		Peak: t.simpleAggregateFunction("max", t.float64()),
		Total: t.simpleAggregateFunction("sum", t.float64()),
		Samples: t.simpleAggregateFunction("sum", t.uint64()),
		FirstSeen: t.simpleAggregateFunction("min", utcDateTime64(9)),
		LastSeen: t.simpleAggregateFunction("max", utcDateTime64(9)),
		// The raw points' period, so an hour of a short-period source expires with its points.
		RetentionDays: t.uint16().default(DEFAULT_RETENTION_DAYS.metrics),
	},
	engine: engine.aggregatingMergeTree({
		...rowRetentionStorage("Hour"),
		sortingKey: [
			"OrgId",
			"MetricName",
			"Hour",
			"ServiceName",
			"ServiceNamespace",
			"SpanKind",
			"ScopeHash",
			"AttributesHash",
			"ResourceHash",
			"IsDelta",
			"CounterStart",
			"RetentionDays",
		],
	}),
})

export type SpanCallsHourlyRow = InferRow<typeof spanCallsHourly>

/**
 * Generalized hourly aggregating MV target for logs. Severity-aware so
 * "errors per service per hour" / "log volume by severity" queries no
 * longer scan raw logs.
 *
 * SOURCE TTL: 30d (matches `logs.ttl`).
 */
export const logsAggregatesHourly = defineDatasource("logs_aggregates_hourly", {
	tenantColumn: "OrgId",
	description:
		"Hourly pre-aggregated log counts and sizes by service × severity × deployment env. AggregatingMergeTree.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		Hour: utcDateTime(),
		ServiceName: t.string().lowCardinality(),
		SeverityText: t.string().lowCardinality(),
		DeploymentEnv: t.string().lowCardinality(),
		Count: t.simpleAggregateFunction("sum", t.uint64()),
		SizeBytes: t.simpleAggregateFunction("sum", t.uint64()),
		ServiceNamespace: t.string().lowCardinality(),
	},
	// Preserve annual aggregate history while `logs` is rebuilt from its
	// 30-day retained source.
	forwardQuery: `SELECT *`,
	engine: engine.aggregatingMergeTree({
		partitionKey: "toDate(Hour)",
		// ServiceNamespace is a grouping dimension, so it must live in the sorting
		// key (like DeploymentEnv) — AggregatingMergeTree collapses non-key,
		// non-aggregate columns on merge otherwise.
		sortingKey: ["OrgId", "Hour", "ServiceName", "SeverityText", "DeploymentEnv", "ServiceNamespace"],
		ttl: "toDate(Hour) + INTERVAL 365 DAY",
	}),
	indexes: [
		{
			name: "idx_service_namespace",
			expr: "ServiceNamespace",
			type: "set(1000)",
			granularity: 4,
		},
	],
})

export type LogsAggregatesHourlyRow = InferRow<typeof logsAggregatesHourly>

/**
 * Session replay session metadata — one row per browser session.
 *
 * Ingested directly via `POST /v1/sessionReplays/meta` (NDJSON) from the
 * `@maple-dev/browser` SDK, not via a materialized view. The SDK writes a partial
 * row at session start (`Version=1`, `Status='active'`) and a complete row on
 * page hide / unload (`Version=2`, `Status='ended'`, final `EndTime`/`DurationMs`).
 * ReplacingMergeTree keyed by Version keeps the latest, so consumers should
 * read with `FINAL` (or dedupe `LIMIT 1 BY (OrgId, SessionId) ORDER BY Version DESC`).
 * The SDK also heartbeats an `active` row while the tab is visible, and writes
 * `PageViews`/`ClickCount`/`ErrorCount`/`ExitPath`/`LastActivityAt` on *every*
 * row (not just the ended one) — otherwise a tab killed without an unload beacon
 * leaves only the v1 row's zeroes, and bounce rate reads 100%.
 *
 * The rrweb event payloads live in `sessionReplayEvents` (one row per chunk);
 * this table only holds small, queryable metadata so the sessions list/filter
 * views never touch the multi-MB rrweb blobs.
 *
 * `TraceIds` carries the OTel trace ids observed during the session — the
 * correlation key that lets the trace detail view link to a replay and back.
 *
 * TTL is 30 days (matches traces/logs) — replays are large and lose value
 * fast; keep in lockstep with `sessionReplayEvents`' TTL.
 */
export const sessionReplays = defineDatasource("session_replays", {
	tenantColumn: "OrgId",
	description:
		"Per-session browser replay metadata (one row per session). Ingested directly from the @maple-dev/browser SDK via POST /v1/sessionReplays/meta. Event payloads live inline in session_replay_events; this holds only queryable metadata. ReplacingMergeTree(Version) for start/end upsert.",
	schema: {
		OrgId: column(t.string().lowCardinality().brand(OrgId), { jsonPath: "$.org_id" }),
		SessionId: column(t.string(), { jsonPath: "$.session_id" }),
		StartTime: column(utcDateTime64(9), { jsonPath: "$.start_time" }),
		EndTime: column(utcDateTime64(9).nullable(), { jsonPath: "$.end_time" }),
		DurationMs: column(t.uint32().nullable(), { jsonPath: "$.duration_ms" }),
		Status: column(t.string().lowCardinality(), { jsonPath: "$.status" }),
		UserId: column(t.string(), { jsonPath: "$.user_id" }),
		UrlInitial: column(t.string(), { jsonPath: "$.url_initial" }),
		UserAgent: column(t.string(), { jsonPath: "$.user_agent" }),
		BrowserName: column(t.string().lowCardinality(), {
			jsonPath: "$.browser_name",
		}),
		OsName: column(t.string().lowCardinality(), { jsonPath: "$.os_name" }),
		DeviceType: column(t.string().lowCardinality(), {
			jsonPath: "$.device_type",
		}),
		// Server-derived at the ingest gateway from the Cf-IPCountry header — the
		// client's value (if any) is overwritten, so it can never be spoofed. Empty
		// when the gateway is not behind a trusted proxy (local dev, self-hosted),
		// hence the default: an absent value must not quarantine the row.
		Country: column(t.string().lowCardinality().default(""), {
			jsonPath: "$.country",
		}),
		ServiceName: column(t.string().lowCardinality(), {
			jsonPath: "$.service_name",
		}),
		PageViews: column(t.uint32().default(0), { jsonPath: "$.page_views" }),
		ClickCount: column(t.uint32().default(0), { jsonPath: "$.click_count" }),
		ErrorCount: column(t.uint32().default(0), { jsonPath: "$.error_count" }),
		// Only present on the ended (v2) row — the active (v1) row omits it, so
		// default to [] to keep the in-progress row out of quarantine.
		TraceIds: column(t.array(t.string()).default([]), {
			jsonPath: "$.trace_ids[:]",
		}),
		ResourceAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.resource_attributes",
		}),
		Version: column(t.uint32(), { jsonPath: "$.version" }),

		// Analytics dimensions (added in migration 0011).
		//
		// Two rules govern everything below:
		//
		// 1. Every column carries a DEFAULT. Tinybird quarantines a row that omits
		//    a non-defaulted column, so defaults are what let an older SDK keep
		//    writing after this schema ships (and unknown JSON keys are ignored in
		//    the other direction). Never add one without a default.
		// 2. ReplacingMergeTree replaces the WHOLE row, not field-by-field. If the
		//    ended (v2) row omits VisitorId/Referrer/Utm*, the merge destroys them
		//    and all attribution is lost. `buildSessionMetaRow` must emit these in
		//    its shared base object, never inside the `status === "ended"` branch.
		//
		// LowCardinality is applied only where distinct-values-per-part is small
		// and repeats on nearly every row (that is what makes GROUP BY cheap).
		// VisitorId/UserEmail/GroupId/Referrer/UtmTerm/UtmContent/paths are
		// near-unique per row, where an LC dictionary is strictly worse.

		/** Persistent per-browser id (localStorage). `uniq(VisitorId)` = unique visitors. */
		VisitorId: column(t.string().default(""), { jsonPath: "$.visitor_id" }),
		/**
		 * 1 when the visitor id was minted on this page load. The client is the only
		 * place that knows this: a `WHERE VisitorId IN (earlier window)` self-join is
		 * both a second full scan and wrong past the 30-day TTL, which drops the very
		 * history the join needs.
		 */
		VisitorIsNew: column(t.uint8().default(0), {
			jsonPath: "$.visitor_is_new",
		}),

		UserEmail: column(t.string().default(""), { jsonPath: "$.user_email" }),
		UserName: column(t.string().default(""), { jsonPath: "$.user_name" }),
		/** Company/team/tenant the user belongs to — the grouping dimension. */
		GroupId: column(t.string().default(""), { jsonPath: "$.group_id" }),
		GroupName: column(t.string().default(""), { jsonPath: "$.group_name" }),
		/** Open-ended identity traits (plan, role, …). Keys are arbitrary, so plain String. */
		UserTraits: column(t.map(t.string(), t.string()).defaultExpr("map()"), {
			jsonPath: "$.user_traits",
		}),

		/** Full `document.referrer`. Often empty — see ReferrerHost. */
		Referrer: column(t.string().default(""), { jsonPath: "$.referrer" }),
		/**
		 * Normalized referrer host, derived at the gateway (lowercased, `www.`
		 * stripped) so there is exactly one normalization implementation. `''` means
		 * direct **or** internal **or** referrer-policy-suppressed — the default
		 * `strict-origin-when-cross-origin` policy hides a lot of real referrers, so
		 * this bucket is not "direct traffic". UTM is the reliable acquisition signal.
		 */
		ReferrerHost: column(t.string().lowCardinality().default(""), {
			jsonPath: "$.referrer_host",
		}),

		UtmSource: column(t.string().lowCardinality().default(""), {
			jsonPath: "$.utm_source",
		}),
		UtmMedium: column(t.string().lowCardinality().default(""), {
			jsonPath: "$.utm_medium",
		}),
		UtmCampaign: column(t.string().lowCardinality().default(""), {
			jsonPath: "$.utm_campaign",
		}),
		// Search keywords / ad creative ids — near-unique, so no dictionary.
		UtmTerm: column(t.string().default(""), { jsonPath: "$.utm_term" }),
		UtmContent: column(t.string().default(""), { jsonPath: "$.utm_content" }),

		/** `location.host` — separates apex/app/marketing traffic under one org. */
		Host: column(t.string().lowCardinality().default(""), {
			jsonPath: "$.host",
		}),
		/**
		 * Entry/exit pathname. **Pathname only** — no query string or hash, which are
		 * the most common accidental PII carriers. Plain String because any app with
		 * `/orders/:uuid` has unbounded paths; ZSTD dedups the repeats well.
		 *
		 * Note `UrlInitial` above is a misnomer inherited from the original schema:
		 * the SDK sets it from `location.href` at post time, so it tracks the *latest*
		 * URL, not the entry one. `EntryPath` is the real entry page.
		 */
		EntryPath: column(t.string().default(""), { jsonPath: "$.entry_path" }),
		ExitPath: column(t.string().default(""), { jsonPath: "$.exit_path" }),

		Language: column(t.string().lowCardinality().default(""), {
			jsonPath: "$.language",
		}),

		/**
		 * Last activity observed, refreshed by the SDK heartbeat on every row. A tab
		 * killed without an unload beacon never posts an ended row, so `EndTime` is
		 * null and `DurationMs` unknown; `LastActivityAt - StartTime` recovers a
		 * usable duration for those sessions.
		 */
		LastActivityAt: column(utcDateTime64(9).nullable(), {
			jsonPath: "$.last_activity_at",
		}),
		RetentionDays: retentionDaysColumn("sessions"),
	},
	engine: engine.replacingMergeTree({
		...rowRetentionStorage("StartTime"),
		sortingKey: ["OrgId", "SessionId"],
		ver: "Version",
	}),
})

export type SessionReplaysRow = InferRow<typeof sessionReplays>

/**
 * Session replay events — one row per uploaded rrweb chunk.
 *
 * `Events` holds the rrweb event array as JSON text, but only for chunks
 * written before the R2 cutover and for deployments with no blob store
 * configured (self-hosted, BYO-ClickHouse). On the managed path the gateway
 * stores the chunk's gzip in R2 under a key derived from
 * `(OrgId, SessionId, ChunkSeq)` and writes `Events = ''`; the API refills it
 * on read. So an empty `Events` means "blob-backed", never "empty chunk" — the
 * SDK never uploads a chunk with no events.
 *
 * `IsCheckpoint=1` marks chunks that contain a full rrweb DOM snapshot, so the
 * player can seek to a timestamp by loading the nearest preceding checkpoint
 * rather than replaying from t=0.
 *
 * Sorted by (OrgId, SessionId, ChunkSeq) so fetching a whole session's chunks
 * in playback order is a single contiguous range scan. 30-day TTL matches
 * `sessionReplays`.
 */
export const sessionReplayEvents = defineDatasource("session_replay_events", {
	tenantColumn: "OrgId",
	description:
		"Session replay rrweb events, one row per chunk. `Events` carries the event-array JSON inline for pre-cutover rows and for deployments without a blob store; otherwise it is empty and the payload lives in R2 under v1/{OrgId}/{SessionId}/{ChunkSeq}.json.gz.",
	schema: {
		OrgId: column(t.string().lowCardinality().brand(OrgId), { jsonPath: "$.org_id" }),
		SessionId: column(t.string(), { jsonPath: "$.session_id" }),
		ChunkSeq: column(t.uint32(), { jsonPath: "$.chunk_seq" }),
		// Gateway receipt time. Drives partitioning and the TTL, and doubles as the
		// chunk index's playback anchor: it trails the recording's own clock by the
		// upload latency, which is well inside a single chunk's duration.
		Timestamp: column(utcDateTime64(9), { jsonPath: "$.timestamp" }),
		DurationMs: column(t.uint32().default(0), { jsonPath: "$.duration_ms" }),
		EventCount: column(t.uint32().default(0), { jsonPath: "$.event_count" }),
		// Uncompressed byte length of the events JSON (telemetry / debugging).
		ByteSize: column(t.uint32().default(0), { jsonPath: "$.byte_size" }),
		// The rrweb event array, serialized as a JSON string.
		Events: column(t.string(), { jsonPath: "$.events" }),
		IsCheckpoint: column(t.uint8().default(0), { jsonPath: "$.is_checkpoint" }),
		RetentionDays: retentionDaysColumn("sessions"),
	},
	engine: engine.mergeTree({
		...rowRetentionStorage("Timestamp"),
		sortingKey: ["OrgId", "SessionId", "ChunkSeq"],
	}),
})

export type SessionReplayEventsRow = InferRow<typeof sessionReplayEvents>

/**
 * Distilled session events — structured semantic events (navigation, clicks,
 * console logs, network requests, errors) captured client-side by the
 * `@maple-dev/browser` SDK and ingested via `POST /v1/sessionEvents` (NDJSON).
 *
 * This is the small, queryable layer that powers in-session search, the
 * console/network/error panels, and the agent transcript — distinct from the
 * raw rrweb payloads in `sessionReplayEvents`. Sparse: only the columns
 * relevant to a row's `Type` are populated; the rest default empty.
 *
 * Plain MergeTree (immutable append, no dedup) sorted by
 * (OrgId, SessionId, Timestamp, Seq) so a whole session's transcript is a
 * single contiguous range scan. 30-day TTL matches `sessionReplays`.
 */
export const sessionEvents = defineDatasource("session_events", {
	tenantColumn: "OrgId",
	description:
		"Distilled structured session events (navigation, click, input, console, network, error) captured client-side and ingested via POST /v1/sessionEvents. Powers in-session search, replay panels, and agent transcripts.",
	schema: {
		OrgId: column(t.string().lowCardinality().brand(OrgId), { jsonPath: "$.org_id" }),
		SessionId: column(t.string(), { jsonPath: "$.session_id" }),
		Timestamp: column(utcDateTime64(9), { jsonPath: "$.timestamp" }),
		Seq: column(t.uint32().default(0), { jsonPath: "$.seq" }),
		Type: column(t.string().lowCardinality(), { jsonPath: "$.type" }),
		Url: column(t.string().default(""), { jsonPath: "$.url" }),
		TraceId: column(t.string().default(""), { jsonPath: "$.trace_id" }),
		Level: column(t.string().lowCardinality().default(""), {
			jsonPath: "$.level",
		}),
		Message: column(t.string().default(""), { jsonPath: "$.message" }),
		TargetSelector: column(t.string().default(""), {
			jsonPath: "$.target_selector",
		}),
		TargetText: column(t.string().default(""), { jsonPath: "$.target_text" }),
		NetMethod: column(t.string().lowCardinality().default(""), {
			jsonPath: "$.net_method",
		}),
		NetUrl: column(t.string().default(""), { jsonPath: "$.net_url" }),
		NetStatus: column(t.uint16().default(0), { jsonPath: "$.net_status" }),
		NetDurationMs: column(t.uint32().default(0), {
			jsonPath: "$.net_duration_ms",
		}),
		ErrorStack: column(t.string().default(""), { jsonPath: "$.error_stack" }),
		// Plain String keys, not LowCardinality: `track(name, props)` lets the
		// customer's app choose them, so a per-event unique key would churn a
		// shared dictionary. Same reasoning as `session_replays.UserTraits`.
		Attributes: column(t.map(t.string(), t.string()), {
			jsonPath: "$.attributes",
		}),
		// Identity, stamped by the SDK on every event (the same lazy `identify()`
		// read that fills session rows and spans). All defaulted: an SDK build that
		// predates them keeps writing, and `product_events_mv` copies them through
		// so a funnel never needs an insert-order-dependent join back to
		// `session_replays`. `''` means "unidentified", never "unknown".
		VisitorId: column(t.string().default(""), { jsonPath: "$.visitor_id" }),
		UserId: column(t.string().default(""), { jsonPath: "$.user_id" }),
		GroupId: column(t.string().default(""), { jsonPath: "$.group_id" }),
		RetentionDays: retentionDaysColumn("sessions"),
		EventsRetentionDays: eventsRetentionDaysColumn(),
	},
	...EVENTS_RETENTION_COLUMN_FORWARD,
	engine: engine.mergeTree({
		...rowRetentionStorage("Timestamp"),
		sortingKey: ["OrgId", "SessionId", "Timestamp", "Seq"],
	}),
	indexes: [
		{
			// `Type` is not in the sorting key, so the "top custom events" query
			// would otherwise scan every session's whole transcript. Declared here
			// rather than only in migration 0011 because this datasource — not the
			// migration — is the schema managed orgs actually run.
			name: "idx_type",
			expr: "Type",
			type: "set(16)",
			granularity: 4,
		},
	],
})

export type SessionEventsRow = InferRow<typeof sessionEvents>

/**
 * Product events fact table — every event a funnel or product-analytics query
 * can step on, from every surface: browser page views and `track()` calls
 * (materialized out of `session_events`), and events posted directly by
 * backends and mobile apps via `POST /v1/events`.
 *
 * ## Why this exists (the browser half)
 *
 * `session_events` is sorted `(OrgId, SessionId, Timestamp, Seq)`, so a
 * time-range filter cannot use the primary index at all — only
 * `PARTITION BY toDate(Timestamp)` prunes, at day granularity. Its `idx_type`
 * skip index does not rescue that: navigation rows are interleaved with every
 * session's clicks and network calls, so at `GRANULARITY 4` essentially every
 * granule contains one and it prunes ~nothing. Measured on one production org
 * over 7 days: 6,879 navigation rows out of 88,250 — the analytics queries read
 * ~13x the data they used, and evaluated `domain(Url)`/`path(Url)` per row.
 *
 * So: time-first sorting key, `Host`/`PagePath` materialized at write time, and
 * only the event types product analytics asks about (navigation + custom —
 * clicks are ~2x more rows and a CSS selector is not a stable step definition).
 * In-session debugging still reads `session_events` directly.
 *
 * ## Why it is dual-fed (the server/mobile half)
 *
 * "Started a plan" happens on a Stripe/webhook path the browser never sees, and
 * a mobile app has no `session_events` transcript. Those events are posted
 * straight into this table with `Source = 'server' | 'mobile'` and no
 * `SessionId`. `Source` is also what keeps the browser backfill re-runnable:
 * it deletes `WHERE Source = 'browser'` rather than truncating, so a re-run can
 * never destroy directly ingested rows (which have no source to rebuild from).
 *
 * ## Person key
 *
 * `VisitorId` (device/anonymous id — the browser's cross-subdomain cookie, a
 * mobile install id) and `UserId`/`GroupId` from `identify()`, stamped on the
 * row by the SDK. A funnel keys on `if(UserId != '', UserId, VisitorId)`,
 * stitched across the anonymous→identified boundary by `identity_links`.
 * `VisitorId` sits third in the sorting key so a per-person `windowFunnel`
 * groups over contiguous rows inside the time range.
 *
 * ## Kind vs EventName
 *
 * Both, deliberately. `track()` puts a caller-supplied name straight into the
 * event with no reserved-prefix check on the browser path, so a customer calling
 * `track('$pageview')` would silently inflate page views if `EventName` were the
 * only discriminator. `Kind` is the column that is provably identical to the old
 * `Type = 'navigation'` predicate; `EventName` is the funnel's step key.
 *
 * TTL 365 days. The browser half can never be rebuilt past `session_events`'
 * 30 days, but this table's rows are tiny (a handful of event names per org) and
 * a referral → paid funnel spans weeks, so retention here is the primary copy,
 * not a rebuildable cache.
 */
export const productEvents = defineDatasource("product_events", {
	tenantColumn: "OrgId",
	description:
		"Product events fact table: browser page views and track() calls (materialized from session_events) plus events posted directly by backends and mobile apps via POST /v1/events. Carries the person key (VisitorId/UserId/GroupId). Powers page views, top pages and funnels.",
	schema: {
		OrgId: column(t.string().lowCardinality().brand(OrgId), { jsonPath: "$.org_id" }),
		Timestamp: column(utcDateTime64(9), { jsonPath: "$.timestamp" }),
		/** `browser` (from session_events) | `server` | `mobile`. */
		Source: column(t.string().lowCardinality().default("browser"), {
			jsonPath: "$.source",
		}),
		/** Empty for server events. */
		SessionId: column(t.string().default(""), { jsonPath: "$.session_id" }),
		/** Breaks ties within a millisecond, so a funnel's step order is stable. 0 for direct rows. */
		Seq: column(t.uint32().default(0), { jsonPath: "$.seq" }),
		VisitorId: column(t.string().default(""), { jsonPath: "$.visitor_id" }),
		UserId: column(t.string().default(""), { jsonPath: "$.user_id" }),
		GroupId: column(t.string().default(""), { jsonPath: "$.group_id" }),
		/** `navigation` | `custom` | `screen` — the source type, carried through unchanged. */
		Kind: column(t.string().lowCardinality(), { jsonPath: "$.kind" }),
		/** `$pageview` for navigation, `$screen` for mobile screen views, else the `track()` name. */
		EventName: column(t.string(), { jsonPath: "$.event_name" }),
		/** `domain(Url)`. LowCardinality: an org has a handful of hosts. */
		Host: column(t.string().lowCardinality().default(""), { jsonPath: "$.host" }),
		/** `path(Url)` — pathname only, so no query string or fragment. Unbounded for `/orders/:uuid` apps, hence plain String. */
		PagePath: column(t.string().default(""), { jsonPath: "$.page_path" }),
		Url: column(t.string().default(""), { jsonPath: "$.url" }),
		/** The emitting service (`maple-api`, `acme-ios`). Empty on browser rows — the session carries it. */
		ServiceName: column(t.string().lowCardinality().default(""), {
			jsonPath: "$.service_name",
		}),
		/** `track()` props. Plain String keys — the customer's app chooses them. */
		Attributes: column(t.map(t.string(), t.string()).defaultExpr("map()"), {
			jsonPath: "$.attributes",
		}),
		/**
		 * The trace this event was derived from — set on `Source = 'trace'` rows,
		 * `''` otherwise. A real column because both link directions filter on it
		 * and a `Map` lookup reads the whole map per row. Last because
		 * `ALTER TABLE … ADD COLUMN` appends.
		 *
		 * NO `jsonPath`, deliberately: only `product_events_traces_mv` and its
		 * backfill write these. The insert-mapping generator skips path-less
		 * columns, so the gateway's INSERT never names them and migration 0028 can
		 * stay `requiredForIngest: false`. Give them a path and every `/v1/events`
		 * batch for a BYO cluster stamped below 28 is rejected.
		 */
		TraceId: t.string().default(""),
		/** The annotated span within {@link TraceId}. `''` on non-trace rows. */
		SpanId: t.string().default(""),
		/**
		 * The source's `events` period. Direct rows carry the gateway's stamp; the two views copy
		 * `EventsRetentionDays` from their session_events or traces row, never its own stamp.
		 */
		RetentionDays: retentionDaysColumn("events"),
	},
	// REQUIRED: without it Tinybird REBUILDS this table from its 30-day sources,
	// dropping history past 30 days and every `/v1/events` row at any age (they
	// have no source).
	forwardQuery: PRODUCT_EVENTS_FORWARD_QUERY,
	engine: engine.mergeTree({
		...rowRetentionStorage("Timestamp"),
		sortingKey: ["OrgId", "Timestamp", "VisitorId", "SessionId", "Seq"],
	}),
	indexes: [
		{
			// A funnel over a rare custom event would otherwise scan the whole
			// window. `set(64)` because an org's distinct event names are few —
			// past 64 per granule the index degrades to always-match, which is the
			// same cost as not having it.
			name: "idx_event_name",
			expr: "EventName",
			type: "set(64)",
			granularity: 4,
		},
		{
			// "Everything this user did" — the person drill-in and the
			// UserId-keyed funnel branch. Near-unique values, so a bloom filter.
			name: "idx_user_id",
			expr: "UserId",
			type: "bloom_filter",
			granularity: 4,
		},
		{
			// The trace view looks up by id alone; near-unique values and `''` on
			// most rows make a bloom filter prune hard and stay cheap.
			name: "idx_trace_id",
			expr: "TraceId",
			type: "bloom_filter",
			granularity: 4,
		},
	],
})

export type ProductEventsRow = InferRow<typeof productEvents>

/**
 * Identity links — one row per (visitor, user) pair ever observed together on a
 * session, materialized out of `session_replays`, and on a server, mobile or
 * trace product event (`identity_links_events_mv`). The `description` below still
 * names sessions only, so the datafile changes no more than it has to. This is how a funnel collapses a person's anonymous
 * marketing visit (VisitorId only) and their later server-side events (UserId
 * only) into one row: a `product_events` row resolves its person as
 * `if(UserId != '', UserId, coalesce(link.UserId, VisitorId))`.
 *
 * AggregatingMergeTree keyed on the pair, with `FirstSeen` as
 * `SimpleAggregateFunction(min, …)`, so re-observing a pair collapses to the
 * EARLIEST sighting. That engine choice is load-bearing, not tidiness: the
 * reader ranks a visitor's users by `FirstSeen` to pick the one they became
 * first, and under a plain ReplacingMergeTree (no version column) a merge keeps
 * an arbitrary duplicate — commonly the newest. A visitor linked to A in
 * January and again in March, and to B in February, then answers "A" until the
 * merge lands and "B" afterwards, moving funnel counts with merge timing rather
 * than with the data. Read-time `min()` cannot repair that: by then the January
 * row is gone. The merge itself has to keep the minimum.
 *
 * Readers still aggregate `min(FirstSeen)` per pair — unmerged parts hold
 * several rows — and only then rank; see `identityLinksByVisitor` in
 * `@maple/query-engine`'s `ch/queries/product-events.ts`.
 */
export const identityLinks = defineDatasource("identity_links", {
	tenantColumn: "OrgId",
	description:
		"Visitor→user identity links, one row per (VisitorId, UserId) pair observed on a session_replays row with both set. Stitches anonymous and identified product_events into one person for funnels.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		VisitorId: t.string(),
		UserId: t.string(),
		FirstSeen: t.simpleAggregateFunction("min", utcDateTime64(9)),
	},
	// REQUIRED: adding a feeding view makes Tinybird rebuild this table from its views, and
	// `session_replays` keeps 30 days against these links' 365: without it every older link is
	// dropped (seen in the #2960 preview plan). The copy and the views' backfill overlap, which
	// the `min(FirstSeen)` merge collapses.
	forwardQuery: "SELECT *",
	engine: engine.aggregatingMergeTree({
		partitionKey: "tuple()",
		sortingKey: ["OrgId", "VisitorId", "UserId"],
		// A pair not re-observed for a year is dead weight. Keyed off the pair's
		// first sighting, which `min` now makes stable, so the TTL of a link does
		// not move every time the visitor signs in again.
		ttl: "toDate(FirstSeen) + INTERVAL 365 DAY",
	}),
})

export type IdentityLinksRow = InferRow<typeof identityLinks>

/**
 * Person and group properties: one row per (Kind, Id, Key) after merging, where
 * Kind is `user` (Id = UserId) or `group` (Id = GroupId). Written only by views:
 * `person_properties_events_mv` from the `$<op>.<property>` keys a product event
 * carries (`PERSON_PROPERTY_OPS` in `product-event-attributes.ts`) and
 * `person_properties_traits_mv` from browser `identify()` traits.
 *
 * Each column merges to one answer whatever the merge timing, so a read never
 * depends on which parts have merged: `set` keeps its newest value
 * (`argMaxIf` by event time), `set_once` its earliest (`argMinIf`), `unset` its
 * newest time. `PERSON_PROPERTY_VALUE_SQL` resolves them. Sorted by Key before Id
 * so "everyone's plan" is one contiguous range.
 *
 * Kept a year past the property's last write. Browser traits rewrite their keys
 * every session, so an active user never ages out.
 */
export const personProperties = defineDatasource("person_properties", {
	tenantColumn: "OrgId",
	description:
		"Person (Kind = 'user', Id = UserId) and group (Kind = 'group', Id = GroupId) properties, one row per (Kind, Id, Key) after merging. Populated by views from product events' $set/$set_once/$unset attributes and browser identify() traits. Read the value with argMaxIfMerge(SetValue) when max(SetAt) > max(UnsetAt), else argMinIfMerge(OnceValue) when min(OnceAt) is after max(UnsetAt) and before 2199.",
	jsonPaths: false,
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		/** `user` | `group`. */
		Kind: t.string().lowCardinality(),
		Id: t.string(),
		Key: t.string(),
		SetAt: t.simpleAggregateFunction("max", utcDateTime64(9)),
		SetValue: t.aggregateFunction("argMaxIf", t.string(), utcDateTime64(9), t.uint8()),
		/** `PERSON_PROPERTY_NEVER_SQL` when no `set_once` touched the key. */
		OnceAt: t.simpleAggregateFunction("min", utcDateTime64(9)),
		OnceValue: t.aggregateFunction("argMinIf", t.string(), utcDateTime64(9), t.uint8()),
		UnsetAt: t.simpleAggregateFunction("max", utcDateTime64(9)),
		LastSeen: t.simpleAggregateFunction("max", utcDateTime64(9)),
	},
	...RETENTION_REPARTITION_FORWARD,
	engine: engine.aggregatingMergeTree({
		partitionKey: "tuple()",
		sortingKey: ["OrgId", "Kind", "Key", "Id"],
		ttl: "toDate(LastSeen) + INTERVAL 365 DAY",
	}),
})

export type PersonPropertiesRow = InferRow<typeof personProperties>

/**
 * Google Search Console per (site, grain, Pacific day as midnight UTC, page, query, country, device), from `SearchConsoleImportService`.
 * Grains never sum together; `PositionSum` = position * impressions. Days up to today are partial.
 * The page grain has Country = Device = '': Google drops anonymized traffic when page is split by them.
 * Each (day, grain) import is written whole under one `IngestedAt`: readers keep rows whose IngestedAt is the max per (SiteUrl, Grain, Date).
 */
export const searchConsoleDaily = defineDatasource("search_console_daily", {
	tenantColumn: "OrgId",
	description:
		"Google Search Console clicks, impressions and position per site, day, page, query, country and device, at three grains (site totals, per page, per query). Imported daily; never sum across Grain.",
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		SiteUrl: t.string().lowCardinality(),
		Grain: t.string().lowCardinality(),
		SearchType: t.string().lowCardinality(),
		Date: utcDateTime(),
		Page: t.string(),
		Query: t.string(),
		Country: t.string().lowCardinality(),
		Device: t.string().lowCardinality(),
		Clicks: t.uint64(),
		Impressions: t.uint64(),
		PositionSum: t.float64(),
		IngestedAt: utcDateTime64(3),
	},
	engine: engine.replacingMergeTree({
		partitionKey: "toYYYYMM(Date)",
		sortingKey: ["OrgId", "SiteUrl", "Grain", "SearchType", "Date", "Page", "Query", "Country", "Device"],
		ver: "IngestedAt",
		// Google keeps 16 months; a month past that keeps a full year-over-year window.
		ttl: "toDate(Date) + INTERVAL 520 DAY",
	}),
})

export type SearchConsoleDailyRow = InferRow<typeof searchConsoleDaily>

/** Two years and a month, so a month always has the same month a year earlier beside it. */
const COST_DAILY_TTL_DAYS = 760

/**
 * Cloud cost per (source, UTC day, cloud service, usage type, region, resource), from the cost sync.
 * `ServiceName` is the telemetry service a resource resolves to ('' when none); the provider's own
 * service is `CloudService`. `EffectiveCost` spreads upfront commitments over their term.
 * Each pull writes a source's whole day under one `IngestedAt`: readers keep rows whose IngestedAt
 * is the max per (SourceId, Date), since providers restate recent days and can drop keys.
 */
export const costDaily = defineDatasource("cost_daily", {
	tenantColumn: "OrgId",
	description:
		"Cloud cost per day, cloud service, usage type, region and resource, per connected cost source. Pulled from each provider's billing data; recent days are restated and Estimated = 1 until the provider finalizes them.",
	schema: {
		OrgId: t.string().lowCardinality().brand(OrgId),
		SourceId: t.string().lowCardinality(),
		Provider: t.string().lowCardinality(),
		AccountId: t.string().lowCardinality(),
		Date: utcDateTime(),
		CloudService: t.string().lowCardinality(),
		ServiceCategory: t.string().lowCardinality(),
		UsageType: t.string().lowCardinality(),
		Region: t.string().lowCardinality(),
		ResourceId: t.string(),
		ResourceType: t.string().lowCardinality(),
		ServiceName: t.string().lowCardinality(),
		ChargeCategory: t.string().lowCardinality(),
		Basis: t.string().lowCardinality(),
		Currency: t.string().lowCardinality(),
		BilledCost: t.float64(),
		EffectiveCost: t.float64(),
		ListCost: t.float64(),
		ConsumedQuantity: t.float64(),
		ConsumedUnit: t.string().lowCardinality(),
		Tags: t.map(t.string().lowCardinality(), t.string()),
		Estimated: t.uint8(),
		IngestedAt: utcDateTime64(3),
	},
	engine: engine.replacingMergeTree({
		partitionKey: "toYYYYMM(Date)",
		sortingKey: [
			"OrgId",
			"SourceId",
			"Date",
			"CloudService",
			"UsageType",
			"Region",
			"ResourceId",
			"ChargeCategory",
			// Rows of one pull that differ only in these are different charges, not copies.
			"AccountId",
			"ServiceName",
			"Currency",
		],
		ver: "IngestedAt",
		ttl: `toDate(Date) + INTERVAL ${COST_DAILY_TTL_DAYS} DAY`,
	}),
})

export type CostDailyRow = InferRow<typeof costDaily>

/**
 * Continuous profiling: one row per distinct stack per exported profile, the producer's samples of
 * that stack summed. Flattened at ingest from the pprof-shaped OTLP payload, so the dictionary
 * never reaches the warehouse and a proto change stays an ingest change.
 *
 * `Frames` runs root first (the wire runs leaf first), so `arraySlice(Frames, 1, n)` is a common
 * prefix and the leaf is `Frames[-1]`. `FrameFiles` and `FrameLines` are parallel to it.
 */
export const profiles = defineDatasource("profiles", {
	tenantColumn: "OrgId",
	description:
		"Continuous profiling samples: one row per distinct call stack per exported profile, with the summed value (CPU nanoseconds, allocated bytes) and the span it ran under when the producer linked one. Powers flame graphs and top functions.",
	schema: {
		OrgId: column(t.string().lowCardinality().brand(OrgId), {
			jsonPath: "$.resource_attributes.maple_org_id",
		}),
		/** Start of the profile's window, or of the linked span's slice of it. */
		Timestamp: column(utcDateTime64(9), { jsonPath: "$.timestamp" }),
		ServiceName: column(t.string().lowCardinality(), { jsonPath: "$.service_name" }),
		/** Real columns: a release diff and an environment filter must not read the attribute map. */
		ServiceVersion: column(t.string().lowCardinality().default(""), {
			jsonPath: "$.service_version",
		}),
		Environment: column(t.string().lowCardinality().default(""), { jsonPath: "$.environment" }),
		ServiceInstanceId: column(t.string().default(""), { jsonPath: "$.service_instance_id" }),
		ResourceAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.resource_attributes",
		}),
		ProfileId: column(t.string().default(""), { jsonPath: "$.profile_id" }),
		/** `cpu` | `wall` | `alloc_space` | `alloc_objects` | whatever the producer named it. */
		SampleType: column(t.string().lowCardinality(), { jsonPath: "$.sample_type" }),
		/** `nanoseconds` | `bytes` | `count`. */
		SampleUnit: column(t.string().lowCardinality(), { jsonPath: "$.sample_unit" }),
		Value: column(t.int64(), { jsonPath: "$.value" }),
		/** How many of the producer's samples `Value` sums. */
		Samples: column(t.uint64().default(0), { jsonPath: "$.samples" }),
		/** Length of the window the profile covers: `sum(Value) / DurationNano` is cores for CPU. */
		DurationNano: column(t.uint64().default(0), { jsonPath: "$.duration_nano" }),
		Frames: column(t.array(t.string().lowCardinality()), { jsonPath: "$.frames[:]" }),
		/** `''` where the producer had no file (native and eBPF frames). */
		FrameFiles: column(t.array(t.string().lowCardinality()), { jsonPath: "$.frame_files[:]" }),
		/** 0 where unknown. */
		FrameLines: column(t.array(t.int32()), { jsonPath: "$.frame_lines[:]" }),
		TraceId: column(t.string().default(""), { jsonPath: "$.trace_id" }),
		SpanId: column(t.string().default(""), { jsonPath: "$.span_id" }),
		SampleAttributes: column(t.map(t.string().lowCardinality(), t.string()), {
			jsonPath: "$.sample_attributes",
		}),
		/**
		 * Computed by the warehouse, so the gateway and Maple Local cannot disagree on it. No
		 * `jsonPath`: the insert never names it. Wrap it in `toString()` in every SELECT.
		 */
		StackHash: t.uint64().defaultExpr("cityHash64(Frames, FrameFiles, FrameLines)"),
		RetentionDays: retentionDaysColumn("profiles"),
	},
	indexes: [
		// The span panel looks samples up by span alone; near-unique values and `''` on most rows.
		{ name: "idx_span_id", expr: "SpanId", type: "bloom_filter(0.01)", granularity: 1 },
		{ name: "idx_trace_id", expr: "TraceId", type: "bloom_filter(0.01)", granularity: 1 },
	],
	engine: engine.mergeTree({
		...rowRetentionStorage("Timestamp"),
		sortingKey: ["OrgId", "ServiceName", "SampleType", "toStartOfHour(Timestamp)", "StackHash"],
	}),
})

export type ProfilesRow = InferRow<typeof profiles>
