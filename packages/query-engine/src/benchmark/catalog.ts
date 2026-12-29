// SQL Catalog
//
// Every SQL string the product can emit, enumerated from the real dispatch and
// lowering code paths rather than hand-written.
//
// This exists because query-engine's tests assert on SQL *text*. Text is not a
// contract ClickHouse honours: `if(sum(Float64Col) > 0, …, sum(UInt64Col))`
// compiles to exactly the expected string and is then rejected by the analyzer
// with `NO_COMMON_TYPE`. That shipped, took every main chart to a 502, and CI
// stayed green because the assertion pinned the broken text verbatim.
//
// The catalog feeds a sweep that runs each SQL through `DESCRIBE (SELECT …)` on
// a real ClickHouse. `DESCRIBE` runs the full analyzer without reading a row and
// returns each output column's resolved type, which catches two classes at once:
//
//   1. SQL the analyzer rejects (the bug above).
//   2. 64-bit integer columns that a query's `rowSchema` decodes with a bare
//      `Schema.Number`. ClickHouse's `FORMAT JSON` emits UInt64/Int64 as JSON
//      *strings*, so those are a plain 500 for BYO-ClickHouse orgs. See
//      `CHNumber` in `ch/schema.ts`.
//
// Fixtures are a route matrix, not a happy path. A query function that picks
// between materialized views and raw scans is several unrelated SQL shapes
// wearing one name, and only the shape the fixture happens to select is ever
// executed. `routeCoverage` below reports a route that is never exercised.

import { Number as Num, Effect, Array as Arr, String as Str, Option, Schema } from "effect"
import { TracesMetric } from "@maple/domain/query-engine"
import type { CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import {
	DeploymentEnvironment,
	MetricName,
	QueryEngineExecuteRequest,
	ServiceName,
	warehouseQueries,
	type QuerySpec,
	type WarehouseQueryName,
} from "@maple/domain"
import { baselineWarehouseCapabilities, type WarehouseCapabilities } from "../capabilities"
import * as CH from "../ch"
import { builderFixtures } from "./builders"
import { builderCatalogEntries, FIXTURE_END_TIME, FIXTURE_ORG_ID, FIXTURE_START_TIME } from "./fixture"
import { compilePipeQuery } from "../ch/pipe-dispatch"
import { compiledQueryOf } from "../execution/compiled-input"
import { fingerprintSql } from "../execution/fingerprint"
import { makeQueryEngineExecute, type QueryEngineWarehouse, type QueryTenant } from "../runtime"
import { BenchmarkError, validateSuite, type Suite } from "@maple-dev/effect-orm/benchmark"

const ORG_ID = FIXTURE_ORG_ID
const START_TIME = FIXTURE_START_TIME
const END_TIME = FIXTURE_END_TIME
/** Narrow window for fine-grained buckets — the lowering rejects a timeseries
 *  whose bucket count is unreasonable, so a 60s fixture needs hours, not days. */
const SHORT_START_TIME = "2026-01-03 10:30:00"
const SHORT_END_TIME = "2026-01-03 14:15:00"

/**
 * Capability sets that change generated SQL. `attributeIndexMode` and
 * `logBodySearchMode` fan out into different WHERE shapes (`hasToken`, bloom
 * lookups, plain scans), so a fixture run under one set says nothing about the
 * others.
 */
export const capabilityVariants: ReadonlyArray<{
	readonly label: string
	readonly capabilities: WarehouseCapabilities
}> = [
	{ label: "baseline", capabilities: baselineWarehouseCapabilities() },
	{
		label: "bloom",
		capabilities: {
			...baselineWarehouseCapabilities(),
			metadataAvailable: true,
			features: new Set(["logs.attributes.bloom", "traces.attributes.bloom", "logs.body.tokenbf"]),
		},
	},
	{
		label: "text",
		capabilities: {
			...baselineWarehouseCapabilities(),
			metadataAvailable: true,
			fullTextSearchSetting: "enabled",
			features: new Set(["logs.attributes.text", "traces.attributes.text", "logs.body.text"]),
		},
	},
]

export interface PipeFixture {
	readonly pipe: WarehouseQueryName
	/** Distinguishes fixtures for the same pipe; appears in failure output. */
	readonly label: string
	/** The routing decision this fixture exists to pin, if any. */
	readonly route?: string
	readonly params: Record<string, unknown>
	/** Run under every capability variant, not just the baseline. */
	readonly allCapabilities?: boolean
	/** Overrides for the synthetic zero-value row where the row schema demands
	 *  more than the ClickHouse type — see `BuilderFixture.sampleValues`. */
	readonly sampleValues?: Readonly<Record<string, unknown>>
}

const TRACE_ID = "0af7651916cd43dd8448eb211c80319c"
const FINGERPRINT = "11640393269246331608"

/**
 * At least one fixture per name in `warehouseQueries` — enforced by
 * `uncoveredPipes`, so adding a pipe without a fixture breaks the build.
 */
export const pipeFixtures: ReadonlyArray<PipeFixture> = [
	{ pipe: "list_traces", label: "default", params: {}, allCapabilities: true },
	{
		pipe: "list_traces",
		label: "filtered",
		params: {
			service: "api",
			span_name: "GET /v1/x",
			has_error: "1",
			min_duration_ms: 5,
			max_duration_ms: 5000,
			deployment_env: "production",
			attribute_filter_key: "http.method",
			attribute_filter_value: "GET",
			resource_filter_key: "service.namespace",
			resource_filter_value: "core",
			limit: 25,
		},
		allCapabilities: true,
	},
	{
		pipe: "list_traces",
		label: "contains-match",
		params: { service: "ap", service_match_mode: "contains", span_name_match_mode: "contains" },
		allCapabilities: true,
	},
	{
		pipe: "list_traces",
		label: "any-span",
		params: {
			service: "api",
			attribute_filters: [{ key: "span.kind", value: "Server", mode: "equals" }],
			any_span_attribute_filters: [
				{ key: "db.system", value: "postgresql", mode: "equals" },
				{ key: "cache.hit", mode: "exists", negated: true },
			],
			any_span_resource_filters: [{ key: "k8s.pod.name", value: "pay-1", mode: "equals" }],
			limit: 20,
			offset: 20,
		},
		allCapabilities: true,
	},
	{ pipe: "list_traces", label: "trace-id", params: { trace_id: TRACE_ID } },
	{ pipe: "list_traces", label: "ok-only", params: { has_error: false } },
	{ pipe: "span_search", label: "ok-only", params: { span_name: "GET /v1/x", has_error: false } },
	{
		pipe: "span_hierarchy",
		label: "windowed",
		params: { trace_id: TRACE_ID, span_id: "00f067aa0ba902b7" },
	},
	{
		pipe: "span_hierarchy",
		label: "unwindowed",
		route: "span_hierarchy:full-scan",
		params: { trace_id: TRACE_ID, start_time: undefined, end_time: undefined },
	},
	{ pipe: "traces_duration_stats", label: "default", params: {} },
	{ pipe: "traces_facets", label: "default", params: {}, allCapabilities: true },
	{
		pipe: "traces_facets",
		label: "attribute-filtered",
		params: {
			attribute_filter_key: "http.method",
			attribute_filter_value: "GE",
			attribute_filter_value_match_mode: "contains",
			resource_filter_key: "host.name",
			resource_filter_value: "web",
		},
		allCapabilities: true,
	},
	{ pipe: "slow_traces", label: "default", params: { service: "api", deployment_env: "production" } },
	{
		pipe: "slow_traces",
		label: "kind-status",
		params: { service: "api", span_kind: "Server", status_code: "Error" },
	},
	{
		pipe: "traces_duration_stats",
		label: "kind-status",
		params: { service: "api", span_kind: "Server", status_code: "Error" },
	},
	{ pipe: "span_search", label: "default", params: { search: "timeout" }, allCapabilities: true },
	{
		pipe: "top_operations",
		label: "default",
		route: "top_operations:rollup",
		params: { service_name: "api", metric: "p95_duration" },
	},
	{
		// apdex scores each span against its thresholds, so it stays on raw spans.
		pipe: "top_operations",
		label: "apdex",
		route: "top_operations:raw",
		params: { service_name: "api", metric: "apdex", environment: "production" },
	},

	// The pipe adapter forwards `bucket_seconds` into `tracesTimeseriesQuery`,
	// reaching both the hourly+minutely (3600s) and minutely-only (300s) annual
	// service-overview rollup tiers.
	{
		pipe: "custom_traces_timeseries",
		label: "root-only",
		route: "traces_timeseries:annual",
		params: { root_only: "1", bucket_seconds: 3600 },
	},
	{
		pipe: "custom_traces_timeseries",
		label: "root-only-minutely",
		route: "traces_timeseries:annual",
		params: { root_only: "1", bucket_seconds: 300 },
	},
	{ pipe: "custom_traces_timeseries", label: "ungrouped", params: { bucket_seconds: 3600 } },
	{
		pipe: "custom_traces_timeseries",
		label: "grouped-by-service",
		params: { bucket_seconds: 60, group_by_service: "1" },
		allCapabilities: true,
	},
	{
		pipe: "custom_traces_timeseries",
		label: "grouped-by-attribute",
		params: { bucket_seconds: 300, group_by_attributes: "http.route,http.method" },
		allCapabilities: true,
	},
	{
		pipe: "custom_traces_timeseries",
		label: "errors-only",
		params: { root_only: "1", bucket_seconds: 3600, errors_only: "1" },
	},
	{
		pipe: "custom_traces_timeseries",
		label: "numeric-attribute",
		params: {
			bucket_seconds: 3600,
			numeric_attribute_key: "gen_ai.usage.cost",
			numeric_aggregation: "avg",
		},
	},
	{
		pipe: "custom_traces_breakdown",
		label: "numeric-attribute",
		params: {
			group_by_service: "1",
			numeric_attribute_key: "gen_ai.usage.cost",
			numeric_aggregation: "sum",
		},
	},
	{ pipe: "custom_traces_breakdown", label: "by-service", params: { group_by_service: "1" } },
	{
		// The digest's summary row: one row for the whole window, so the P95 is a
		// real merged quantile rather than a mean of per-service quantiles.
		pipe: "custom_traces_breakdown",
		label: "all-root-only",
		params: { group_by_all: "1", root_only: "1", limit: 1 },
	},
	{
		// True namespace grain — service_overview's namespace column is a dominant
		// argMax, so per-namespace totals cannot be summed out of it.
		pipe: "custom_traces_breakdown",
		label: "by-namespace",
		params: { group_by_namespace: "1", root_only: "1", limit: 10 },
	},
	{
		pipe: "custom_traces_breakdown",
		label: "by-environment",
		params: { group_by_environment: "1", root_only: "1", limit: 10 },
	},
	{
		pipe: "custom_traces_breakdown",
		label: "all-scoped",
		params: {
			group_by_all: "1",
			root_only: "1",
			limit: 1,
			environments: "production",
			namespaces: "commerce",
		},
	},
	{
		pipe: "custom_traces_breakdown",
		label: "by-attribute",
		params: { group_by_attribute: "http.route" },
		allCapabilities: true,
	},

	{ pipe: "list_logs", label: "default", params: {}, allCapabilities: true },
	{
		pipe: "list_logs",
		label: "searched",
		params: {
			search: "upstream connection refused by peer",
			severity: "ERROR",
			service: "api",
			trace_id: TRACE_ID,
		},
		allCapabilities: true,
	},
	{ pipe: "list_log_pattern_samples", label: "default", params: {}, allCapabilities: true },
	{
		pipe: "list_log_pattern_samples",
		label: "searched-asc",
		params: { search: "timeout", service: "api", order: "asc", limit: 1000 },
		allCapabilities: true,
	},
	{ pipe: "logs_count", label: "default", params: {}, allCapabilities: true },
	{ pipe: "logs_count", label: "searched", params: { search: "timeout" }, allCapabilities: true },
	{ pipe: "logs_facets", label: "default", params: {}, allCapabilities: true },

	{ pipe: "error_rate_by_service", label: "default", params: {} },
	{ pipe: "service_overview", label: "default", params: {} },
	{
		pipe: "service_overview",
		label: "filtered",
		params: { environments: "production,staging", commit_shas: "abc123,def456" },
	},
	{
		pipe: "service_overview",
		label: "namespace-scoped",
		params: { environments: "production", namespaces: "commerce,edge" },
	},
	{
		pipe: "service_overview_compare",
		label: "default",
		params: {
			current_start_time: START_TIME,
			current_end_time: END_TIME,
			previous_start_time: "2025-12-30 10:30:00",
			previous_end_time: "2026-01-01 14:15:00",
		},
	},
	{
		pipe: "service_overview_compare",
		label: "namespace-scoped",
		params: {
			current_start_time: START_TIME,
			current_end_time: END_TIME,
			previous_start_time: "2025-12-30 10:30:00",
			previous_end_time: "2026-01-01 14:15:00",
			environments: "production",
			namespaces: "commerce",
		},
	},
	{ pipe: "services_facets", label: "default", params: {} },
	{
		pipe: "service_releases_timeline",
		label: "default",
		params: { service_name: "api", bucket_seconds: 300 },
	},
	{
		pipe: "service_apdex_time_series",
		label: "default",
		params: { service_name: "api", bucket_seconds: 60 },
	},
	{
		pipe: "service_apdex_time_series",
		label: "custom-threshold",
		params: { service_name: "api", bucket_seconds: 3600, apdex_threshold_ms: 250 },
	},
	{ pipe: "get_service_usage", label: "default", params: { service: "api" } },
	{
		// `service_usage` has no env/namespace column, so a scoped digest narrows
		// it by the service membership it resolved from the overview rows.
		pipe: "get_service_usage",
		label: "by-services",
		params: { services: "api,checkout" },
	},
	{
		pipe: "get_service_usage_compare",
		label: "by-services",
		params: {
			services: "api,checkout",
			current_start_time: START_TIME,
			current_end_time: END_TIME,
			previous_start_time: "2025-12-30 10:30:00",
			previous_end_time: "2026-01-01 14:15:00",
		},
	},
	{
		pipe: "get_service_usage_compare",
		label: "default",
		params: {
			service: "api",
			current_start_time: START_TIME,
			current_end_time: END_TIME,
			previous_start_time: "2025-12-30 10:30:00",
			previous_end_time: "2026-01-01 14:15:00",
		},
	},
	{ pipe: "service_dependencies", label: "default", params: { deployment_env: "production" } },

	{ pipe: "errors_by_type", label: "default", params: {} },
	{
		pipe: "errors_by_type",
		label: "fingerprint-scoped",
		params: { fingerprint_hashes: FINGERPRINT, deployment_envs: "production", limit: 1 },
	},
	{ pipe: "errors_by_type", label: "unexpected-identity", params: { identity: "unexpected" } },
	{ pipe: "errors_timeseries", label: "default", params: { fingerprint_hash: FINGERPRINT } },
	{ pipe: "errors_facets", label: "default", params: {} },
	{ pipe: "errors_summary", label: "default", params: {} },
	{ pipe: "error_detail_traces", label: "default", params: { fingerprint_hash: FINGERPRINT } },
	{ pipe: "error_issues", label: "default", params: {} },
	{ pipe: "error_issue_timeseries", label: "default", params: { fingerprint_hash: FINGERPRINT } },
	{
		pipe: "error_issue_sample_traces",
		label: "default",
		params: { fingerprint_hash: FINGERPRINT },
		// TraceId/SpanId decode through their branded schemas (minLength 1), which
		// the synthetic row's "" would fail.
		sampleValues: { traceId: TRACE_ID, spanId: "b7ad6b7169203331" },
	},
	{ pipe: "error_issue_environments", label: "default", params: { fingerprint_hash: FINGERPRINT } },

	{ pipe: "list_metrics", label: "default", params: {} },
	{ pipe: "metrics_summary", label: "default", params: {} },

	{ pipe: "span_attribute_keys", label: "default", params: {}, allCapabilities: true },
	{ pipe: "resource_attribute_keys", label: "default", params: {}, allCapabilities: true },
	{ pipe: "metric_attribute_keys", label: "default", params: {} },
	{
		pipe: "metric_attribute_keys",
		label: "metric-scoped",
		route: "metric_attribute_keys:scoped",
		params: { metric_name: "http.server.duration", metric_type: "histogram" },
	},
	{
		pipe: "span_attribute_values",
		label: "default",
		params: { attribute_key: "http.method" },
		allCapabilities: true,
	},
	{
		pipe: "resource_attribute_values",
		label: "default",
		params: { attribute_key: "service.namespace" },
		allCapabilities: true,
	},
	{ pipe: "metric_attribute_values", label: "default", params: { attribute_key: "http.route" } },
	{
		pipe: "metric_attribute_values",
		label: "metric-scoped",
		route: "metric_attribute_values:scoped",
		params: {
			attribute_key: "http.route",
			metric_name: "http.server.duration",
			metric_type: "histogram",
		},
	},
]

export interface CatalogEntry {
	/** Stable identifier, e.g. `pipe:list_traces:filtered:bloom`. */
	readonly id: string
	readonly source: "pipe" | "query-spec" | "builder"
	readonly name: string
	readonly label: string
	readonly capabilityLabel: string
	readonly route: string | undefined
	readonly sql: string
	/** Normalized FNV-1a over literal-stripped SQL; equal fingerprints are one
	 *  shape, so the sweep DESCRIBEs each shape once. */
	readonly fingerprint: string
	/** Present when the SQL came from a compiled DSL query. Absent for raw-SQL
	 *  paths. `decodeRows` is what the 64-bit-int assertion exercises. */
	readonly compiled?: CompiledQuery<unknown>
	/** Sample values for output columns the row schema narrows beyond their
	 *  ClickHouse type — see `BuilderFixture.sampleValues`. */
	readonly sampleValues?: Readonly<Record<string, unknown>>
}

/**
 * Compile every fixture. Pure — no I/O, no warehouse. A fixture that throws
 * fails here rather than silently dropping out of the sweep.
 */
export function collectPipeCatalog(): ReadonlyArray<CatalogEntry> {
	const entries: Array<CatalogEntry> = []

	for (const fixture of pipeFixtures) {
		const variants = fixture.allCapabilities ? capabilityVariants : capabilityVariants.slice(0, 1)
		for (const variant of variants) {
			const params = {
				org_id: ORG_ID,
				start_time: START_TIME,
				end_time: END_TIME,
				...fixture.params,
			} as Record<string, unknown> & { org_id: string }

			const lowered = compilePipeQuery(fixture.pipe, params as never, variant.capabilities)
			if (lowered === undefined) {
				throw new Error(
					`SQL catalog: compilePipeQuery returned undefined for "${fixture.pipe}" (${fixture.label}). ` +
						`The pipe is in warehouseQueries but has no dispatch arm.`,
				)
			}
			// The catalog wants a throw: a fixture that will not compile must fail
			// its test rather than drop silently out of the sweep.
			const compiled = Effect.runSync(lowered)
			entries.push({
				id: `pipe:${fixture.pipe}:${fixture.label}:${variant.label}`,
				source: "pipe",
				name: fixture.pipe,
				label: fixture.label,
				capabilityLabel: variant.label,
				route: fixture.route,
				sql: compiled.sql,
				fingerprint: fingerprintSql(compiled.sql),
				compiled,
				...(fixture.sampleValues ? { sampleValues: fixture.sampleValues } : undefined),
			})
		}
	}

	return entries
}

// The pipe registry is only half the product. Dashboards and the overview go
// through `QueryEngineService.execute`, and the two adapters do NOT agree:
// `pipeParamsToTracesTimeseriesOpts` never forwards `bucketSeconds` into the
// query opts, so `canUseAnnualServiceOverview` is unreachable from a pipe. The
// annual route — the one that shipped `NO_COMMON_TYPE` — exists ONLY on this
// path. A sweep built on pipes alone would have missed the outage entirely.

export interface QuerySpecFixture {
	readonly label: string
	readonly route?: string
	readonly query: QuerySpec
	readonly startTime?: string
	readonly endTime?: string
	readonly allCapabilities?: boolean
}

// Branded via their real constructors rather than cast — the fixtures are held
// to the same contract as the callers they stand in for.
const service = (name: string) => ServiceName.make(name)
const environment = (name: string) => DeploymentEnvironment.make(name)
const metric = (name: string) => MetricName.make(name)

const TRACES_FILTERS = { serviceName: service("api"), environments: [environment("production")] } as const
const METRICS_FILTERS = {
	metricName: metric("http.server.request.duration"),
	metricType: "histogram",
	serviceName: service("api"),
} as const

export const querySpecFixtures: ReadonlyArray<QuerySpecFixture> = [
	...Arr.map(
		[
			"count",
			"error_rate",
			"avg_duration",
			"p50_duration",
			"p95_duration",
			"p99_duration",
			"apdex",
		] as const,
		(metric): QuerySpecFixture => ({
			label: `traces-timeseries-annual-single-${metric}`,
			route: "traces_timeseries:annual",
			query: {
				kind: "timeseries",
				source: "traces",
				metric,
				bucketSeconds: 300,
				groupBy: ["service"],
				filters: { rootSpansOnly: true },
			},
			startTime: SHORT_START_TIME,
			endTime: SHORT_END_TIME,
		}),
	),
	{
		label: "traces-timeseries-annual",
		route: "traces_timeseries:annual",
		query: {
			kind: "timeseries",
			source: "traces",
			metric: "count",
			allMetrics: true,
			bucketSeconds: 3600,
			filters: { ...TRACES_FILTERS, rootSpansOnly: true },
		},
	},
	{
		label: "traces-timeseries-annual-daily-buckets",
		route: "traces_timeseries:annual",
		query: {
			kind: "timeseries",
			source: "traces",
			metric: "count",
			allMetrics: true,
			bucketSeconds: 86400,
			filters: { rootSpansOnly: true },
		},
		startTime: "2025-11-01 00:00:00",
		endTime: "2025-11-25 00:00:00",
	},
	{
		// The services list's sparkline request, verbatim. Sub-hour bucket + a real
		// groupBy: before the minute tier existed this combination was rejected and
		// every services-list load scanned raw `traces`.
		label: "traces-timeseries-annual-minutely-grouped",
		route: "traces_timeseries:annual",
		query: {
			kind: "timeseries",
			source: "traces",
			metric: "count",
			allMetrics: true,
			bucketSeconds: 300,
			groupBy: ["service"],
			filters: { ...TRACES_FILTERS, rootSpansOnly: true },
		},
		startTime: SHORT_START_TIME,
		endTime: SHORT_END_TIME,
	},
	{
		// Hour-multiple bucket WITH a groupBy: all three tiers, and the group key
		// has to survive the three-way UNION with identical types on every branch.
		label: "traces-timeseries-annual-grouped-all-tiers",
		route: "traces_timeseries:annual",
		query: {
			kind: "timeseries",
			source: "traces",
			metric: "count",
			allMetrics: true,
			bucketSeconds: 3600,
			groupBy: ["service"],
			filters: { rootSpansOnly: true },
		},
	},
	{
		// `seriesLimit` was unreachable on this route until the groupBy predicate
		// was relaxed — `hasRealGroupBy` was always false. This is the
		// series-cap-over-rollup-union that no fixture had ever executed.
		label: "traces-timeseries-annual-grouped-series-cap",
		route: "traces_timeseries:annual",
		query: {
			kind: "timeseries",
			source: "traces",
			metric: "count",
			allMetrics: true,
			bucketSeconds: 300,
			groupBy: ["service"],
			seriesLimit: 10,
			filters: { rootSpansOnly: true },
		},
		startTime: SHORT_START_TIME,
		endTime: SHORT_END_TIME,
	},
	{
		// The rejecting side of the predicate: `status_code` is aggregated away by
		// both rollups, so this must fall through to another route. Keeps
		// `canUseAnnualServiceOverview` covered in both directions.
		label: "traces-timeseries-annual-rejected-status-code",
		query: {
			kind: "timeseries",
			source: "traces",
			metric: "count",
			allMetrics: true,
			bucketSeconds: 3600,
			groupBy: ["status_code"],
			filters: { rootSpansOnly: true },
		},
	},
	{
		label: "traces-timeseries-aggregates-mv",
		route: "traces_timeseries:aggregates-mv",
		query: {
			kind: "timeseries",
			source: "traces",
			metric: "count",
			bucketSeconds: 3600,
			filters: TRACES_FILTERS,
		},
	},
	{
		label: "traces-timeseries-raw",
		route: "traces_timeseries:raw",
		query: {
			kind: "timeseries",
			source: "traces",
			metric: "p95_duration",
			bucketSeconds: 60,
			filters: TRACES_FILTERS,
		},
		startTime: SHORT_START_TIME,
		endTime: SHORT_END_TIME,
		allCapabilities: true,
	},
	{
		label: "traces-timeseries-all-metrics-grouped",
		route: "traces_timeseries:raw",
		query: {
			kind: "timeseries",
			source: "traces",
			metric: "count",
			allMetrics: true,
			bucketSeconds: 3600,
			groupBy: ["service"],
			filters: TRACES_FILTERS,
		},
	},
	{
		label: "traces-timeseries-apdex",
		query: {
			kind: "timeseries",
			source: "traces",
			metric: "apdex",
			apdexThresholdMs: 250,
			bucketSeconds: 300,
			filters: TRACES_FILTERS,
		},
	},
	{
		label: "traces-timeseries-series-cap",
		route: "traces_timeseries:series-cap",
		query: {
			kind: "timeseries",
			source: "traces",
			metric: "count",
			bucketSeconds: 300,
			groupBy: ["span_name"],
			seriesLimit: 10,
			filters: TRACES_FILTERS,
		},
	},
	{
		label: "traces-timeseries-attribute-filtered",
		query: {
			kind: "timeseries",
			source: "traces",
			metric: "error_rate",
			bucketSeconds: 300,
			filters: {
				...TRACES_FILTERS,
				attributeFilters: [{ key: "http.method", value: "GET", mode: "equals" }],
			},
		},
		allCapabilities: true,
	},

	{
		label: "logs-timeseries",
		query: {
			kind: "timeseries",
			source: "logs",
			metric: "count",
			bucketSeconds: 3600,
			filters: { serviceName: service("api") },
		},
		allCapabilities: true,
	},
	{
		label: "logs-timeseries-grouped",
		query: {
			kind: "timeseries",
			source: "logs",
			metric: "count",
			bucketSeconds: 60,
			groupBy: ["severity"],
			seriesLimit: 5,
		},
		startTime: SHORT_START_TIME,
		endTime: SHORT_END_TIME,
	},
	{
		// Hour-aligned, so only the attribute group keeps it off the hourly rollup.
		label: "logs-timeseries-by-attribute",
		query: {
			kind: "timeseries",
			source: "logs",
			metric: "count",
			bucketSeconds: 3600,
			groupBy: ["severity", "attribute", "resource_attribute"],
			filters: {
				serviceName: service("api"),
				groupByAttributeKey: "http.route",
				groupByResourceAttributeKey: "k8s.pod.name",
			},
		},
	},
	{
		label: "product-events-timeseries",
		query: {
			kind: "timeseries",
			source: "product_events",
			metric: "count",
			bucketSeconds: 3600,
			filters: { eventNames: ["signup_completed"] },
		},
	},
	{
		label: "product-events-timeseries-grouped",
		query: {
			kind: "timeseries",
			source: "product_events",
			metric: "persons",
			bucketSeconds: 60,
			groupBy: ["event_name", "attribute"],
			filters: { groupByAttributeKey: "plan", country: "DE" },
			seriesLimit: 5,
		},
		startTime: SHORT_START_TIME,
		endTime: SHORT_END_TIME,
	},
	// A numeric span attribute reads raw `traces` even where every rollup could
	// otherwise answer (root-only, hourly bucket, grouped by service).
	{
		label: "traces-timeseries-numeric-attribute",
		query: {
			kind: "timeseries",
			source: "traces",
			metric: "count",
			bucketSeconds: 3600,
			groupBy: ["service"],
			filters: {
				...TRACES_FILTERS,
				rootSpansOnly: true,
				numericAggregation: { key: "gen_ai.usage.cost", fn: "sum" },
			},
		},
	},
	{
		label: "traces-breakdown-numeric-attribute",
		query: {
			kind: "breakdown",
			source: "traces",
			metric: "count",
			groupBy: "service",
			filters: {
				rootSpansOnly: true,
				numericAggregation: { key: "gen_ai.usage.output_tokens", fn: "p95" },
			},
			limit: 10,
		},
		// Raw breakdowns over a long window go through the span budget first.
		startTime: SHORT_START_TIME,
		endTime: SHORT_END_TIME,
	},
	{
		label: "product-events-breakdown",
		query: {
			kind: "breakdown",
			source: "product_events",
			metric: "sessions",
			groupBy: "page_path",
			filters: { hosts: ["maple.dev"] },
			limit: 25,
		},
	},
	{
		label: "product-events-list",
		query: { kind: "list", source: "product_events", filters: { kinds: ["custom"] }, limit: 50 },
	},
	{ label: "attribute-keys-product-events", query: { kind: "attributeKeys", source: "product_events" } },
	{
		label: "attribute-values-product-events",
		query: { kind: "attributeValues", source: "product_events", scope: "event", attributeKey: "plan" },
	},
	{
		label: "metrics-timeseries",
		query: {
			kind: "timeseries",
			source: "metrics",
			metric: "avg",
			bucketSeconds: 3600,
			filters: METRICS_FILTERS,
		},
	},
	{
		label: "metrics-timeseries-histogram-percentile",
		query: {
			kind: "timeseries",
			source: "metrics",
			metric: "p95",
			bucketSeconds: 300,
			groupBy: ["service"],
			filters: METRICS_FILTERS,
		},
	},
	{
		label: "metrics-timeseries-exponential-histogram-percentile",
		query: {
			kind: "timeseries",
			source: "metrics",
			metric: "p95",
			bucketSeconds: 300,
			groupBy: ["service"],
			filters: {
				metricName: metric("db.client.operation.duration"),
				metricType: "exponential_histogram",
			},
		},
	},
	{
		label: "metrics-timeseries-rate",
		query: {
			kind: "timeseries",
			source: "metrics",
			metric: "rate",
			bucketSeconds: 3600,
			filters: { metricName: metric("http.server.requests"), metricType: "sum" },
		},
	},
	{
		label: "metrics-timeseries-grouped-by-attribute",
		query: {
			kind: "timeseries",
			source: "metrics",
			metric: "sum",
			bucketSeconds: 300,
			groupBy: ["attribute"],
			filters: { ...METRICS_FILTERS, groupByAttributeKey: "http.route" },
		},
	},
	{
		label: "metrics-timeseries-grouped-by-resource",
		query: {
			kind: "timeseries",
			source: "metrics",
			metric: "avg",
			bucketSeconds: 300,
			groupBy: ["resource_attribute"],
			filters: { ...METRICS_FILTERS, groupByResourceAttributeKey: "host.name" },
		},
	},
	{
		label: "metrics-timeseries-grouped-by-several-keys",
		query: {
			kind: "timeseries",
			source: "metrics",
			metric: "avg",
			bucketSeconds: 300,
			groupBy: ["resource_attribute", "attribute"],
			filters: {
				...METRICS_FILTERS,
				groupByResourceAttributeKeys: ["k8s.namespace.name"],
				groupByAttributeKeys: ["job", "http.route"],
			},
		},
	},
	{
		label: "metrics-timeseries-rate-grouped-by-several-keys",
		query: {
			kind: "timeseries",
			source: "metrics",
			metric: "rate",
			bucketSeconds: 300,
			groupBy: ["resource_attribute", "attribute"],
			filters: {
				metricName: metric("http.server.requests"),
				metricType: "sum",
				groupByResourceAttributeKeys: ["k8s.namespace.name"],
				groupByAttributeKeys: ["job"],
			},
		},
	},

	{
		label: "traces-breakdown",
		query: {
			kind: "breakdown",
			source: "traces",
			metric: "count",
			groupBy: "service",
			filters: TRACES_FILTERS,
		},
	},
	{
		label: "traces-breakdown-by-attribute",
		query: {
			kind: "breakdown",
			source: "traces",
			metric: "p99_duration",
			groupBy: "attribute",
			filters: { ...TRACES_FILTERS, groupByAttributeKeys: ["http.route"] },
		},
		allCapabilities: true,
	},
	{
		label: "logs-breakdown",
		query: {
			kind: "breakdown",
			source: "logs",
			metric: "count",
			groupBy: "severity",
			filters: { serviceName: service("api") },
		},
	},
	{
		label: "logs-breakdown-by-resource-attribute",
		query: {
			kind: "breakdown",
			source: "logs",
			metric: "count",
			groupBy: "resource_attribute",
			filters: { serviceName: service("api"), groupByResourceAttributeKey: "k8s.pod.name" },
		},
	},
	{
		label: "metrics-breakdown",
		query: {
			kind: "breakdown",
			source: "metrics",
			metric: "avg",
			groupBy: "service",
			filters: METRICS_FILTERS,
		},
	},
	{
		label: "metrics-sparklines",
		query: {
			kind: "sparklines",
			source: "metrics",
			metricType: "sum",
			metricNames: [metric("http.server.requests"), metric("rpc.server.duration")],
			bucketSeconds: 3600,
		},
	},
	{
		label: "metrics-sparklines-histogram",
		query: {
			kind: "sparklines",
			source: "metrics",
			metricType: "histogram",
			metricNames: [metric("http.server.request.duration")],
			bucketSeconds: 3600,
		},
	},

	{
		label: "traces-list",
		query: { kind: "list", source: "traces", limit: 50, filters: TRACES_FILTERS },
		allCapabilities: true,
	},
	{
		label: "traces-list-grouped",
		query: { kind: "list", source: "traces", groupByTrace: true, limit: 50, filters: TRACES_FILTERS },
		allCapabilities: true,
	},
	{
		// An attribute filter the MV cannot express — covers the raw-`traces`
		// stage-1 fallback of traceListQuery.
		label: "traces-list-grouped-attr-fallback",
		query: {
			kind: "list",
			source: "traces",
			groupByTrace: true,
			limit: 50,
			filters: {
				...TRACES_FILTERS,
				attributeFilters: [{ key: "user.id", value: "u1", mode: "equals" }],
			},
		},
		allCapabilities: true,
	},
	{
		label: "traces-list-grouped-duration-sort",
		query: {
			kind: "list",
			source: "traces",
			groupByTrace: true,
			limit: 50,
			offset: 100,
			sortBy: "durationMs",
			sortDir: "desc",
			filters: TRACES_FILTERS,
		},
	},
	{
		// Every trace, rooted or not: the index-paged stage 1 of traceListQuery.
		label: "traces-list-grouped-any-root",
		query: {
			kind: "list",
			source: "traces",
			groupByTrace: true,
			limit: 50,
			root: "any",
			filters: { serviceName: service("api") },
		},
		// Reads that group the trace index take a day at most.
		startTime: SHORT_START_TIME,
		endTime: SHORT_END_TIME,
	},
	{
		label: "traces-list-grouped-span-count",
		startTime: SHORT_START_TIME,
		endTime: SHORT_END_TIME,
		query: {
			kind: "list",
			source: "traces",
			groupByTrace: true,
			limit: 50,
			sortBy: "spanCount",
			minSpanCount: 20,
			filters: TRACES_FILTERS,
		},
	},
	// NB: `{kind: "list", source: "logs"}` is a declared QuerySpec variant that
	// `QueryEngineService.execute` does not implement — log lists only reach the
	// warehouse through the `list_logs` pipe, covered above.
	{
		label: "logs-count",
		query: { kind: "count", source: "logs", filters: { serviceName: service("api") } },
		allCapabilities: true,
	},
	{
		// The baseline probe saw no `logs.EventName`: the filter reads the attribute, on raw logs.
		label: "logs-count-by-event-name",
		query: {
			kind: "count",
			source: "logs",
			filters: { eventNames: ["checkout.failed", "cart.add"] },
		},
	},
	{ label: "traces-stats", query: { kind: "stats", source: "traces", filters: TRACES_FILTERS } },

	{
		label: "traces-facets",
		query: { kind: "facets", source: "traces", filters: TRACES_FILTERS },
		allCapabilities: true,
	},
	{
		label: "traces-facets-single-dimension",
		route: "facets:single-dimension",
		query: { kind: "facets", source: "traces", facet: "spanName", filters: TRACES_FILTERS },
	},
	{
		label: "traces-facets-root",
		route: "facets:root",
		query: { kind: "facets", source: "traces", facet: "root", filters: { serviceName: service("api") } },
		startTime: SHORT_START_TIME,
		endTime: SHORT_END_TIME,
	},
	{
		label: "logs-facets",
		query: { kind: "facets", source: "logs", filters: { serviceName: service("api") } },
	},
	{
		label: "logs-facets-single-dimension",
		route: "facets:single-dimension",
		query: { kind: "facets", source: "logs", facet: "severity" },
	},
	{ label: "errors-facets", query: { kind: "facets", source: "errors" } },
	{ label: "services-facets", query: { kind: "facets", source: "services" } },

	{
		label: "attribute-keys-span",
		query: { kind: "attributeKeys", source: "traces", scope: "span" },
		allCapabilities: true,
	},
	{
		label: "attribute-keys-resource",
		query: { kind: "attributeKeys", source: "traces", scope: "resource" },
	},
	{ label: "attribute-keys-logs", query: { kind: "attributeKeys", source: "logs" } },
	{ label: "attribute-keys-metrics", query: { kind: "attributeKeys", source: "metrics" } },
	{
		label: "attribute-keys-metrics-scoped",
		route: "attribute_keys:metric-scoped",
		query: {
			kind: "attributeKeys",
			source: "metrics",
			metricName: metric("http.server.requests"),
			metricType: "sum",
		},
	},
	{
		label: "attribute-values-span",
		query: { kind: "attributeValues", source: "traces", scope: "span", attributeKey: "http.method" },
		allCapabilities: true,
	},
	{
		label: "attribute-values-log",
		query: { kind: "attributeValues", source: "logs", scope: "log", attributeKey: "log.level" },
	},
	{
		label: "attribute-values-metrics",
		query: { kind: "attributeValues", source: "metrics", scope: "metric", attributeKey: "http.route" },
	},
	{
		label: "metric-scopes",
		query: {
			kind: "metricScopes",
			source: "metrics",
			metricName: metric("http.server.requests"),
			metricType: "sum",
		},
	},
	{
		label: "attribute-values-metrics-scoped",
		route: "attribute_values:metric-scoped",
		query: {
			kind: "attributeValues",
			source: "metrics",
			scope: "metric",
			attributeKey: "http.route",
			metricName: metric("http.server.requests"),
			metricType: "sum",
		},
	},
]

interface CapturedSql {
	readonly sql: string
	readonly compiled?: CompiledQuery<unknown>
}

/**
 * A `QueryEngineWarehouse` that records SQL and returns no rows. Capture happens
 * before result shaping, so a fixture whose downstream shaping fails on an empty
 * result still contributes its SQL — the SQL is the artifact under test.
 */
function makeCapturingWarehouse(capabilities: WarehouseCapabilities): {
	readonly warehouse: QueryEngineWarehouse
	readonly captured: ReadonlyArray<CapturedSql>
} {
	const captured: Array<CapturedSql> = []
	const empty = Effect.succeed([] as ReadonlyArray<never>)
	const warehouse: QueryEngineWarehouse = {
		rawSqlQuery: (_tenant, sql) => {
			captured.push({ sql })
			return empty
		},
		compiledQuery: (_tenant, input) => {
			const compiled = compiledQueryOf(input)
			captured.push({ sql: compiled.sql, compiled: compiled })
			return empty
		},
		compiledQueryWithCapabilities: (_tenant, compile) => {
			const compiled = Effect.runSync(compile(capabilities))
			captured.push({ sql: compiled.sql, compiled: compiled })
			return empty
		},
	}
	return { warehouse, captured }
}

/**
 * Drive every QuerySpec fixture through the real lowering and collect the SQL it
 * would have executed.
 */
export function collectQuerySpecCatalog(): ReadonlyArray<CatalogEntry> {
	const entries: Array<CatalogEntry> = []
	const tenant: QueryTenant = { orgId: ORG_ID }

	for (const fixture of querySpecFixtures) {
		const variants = fixture.allCapabilities ? capabilityVariants : capabilityVariants.slice(0, 1)
		for (const variant of variants) {
			const { warehouse, captured } = makeCapturingWarehouse(variant.capabilities)
			const execute = makeQueryEngineExecute(warehouse)
			const request = new QueryEngineExecuteRequest({
				startTime: fixture.startTime ?? START_TIME,
				endTime: fixture.endTime ?? END_TIME,
				query: fixture.query,
			})

			// Shaping errors on an empty result are irrelevant — the SQL is captured
			// before shaping. A fixture that captured nothing never reached the
			// warehouse at all, and the validation error explains why.
			const outcome = Effect.runSync(Effect.exit(execute(tenant, request)))

			if (captured.length === 0) {
				const reason = outcome._tag === "Failure" ? String(outcome.cause) : "no error reported"
				throw new Error(
					`SQL catalog: QuerySpec fixture "${fixture.label}" (${variant.label}) executed no query: ${reason}`,
				)
			}

			Arr.forEach(captured, (capture, index) => {
				const suffix = captured.length > 1 ? `#${Num.increment(index)}` : ""
				entries.push({
					id: `spec:${fixture.label}${suffix}:${variant.label}`,
					source: "query-spec",
					name: `${fixture.query.source}.${fixture.query.kind}`,
					label: `${fixture.label}${suffix}`,
					capabilityLabel: variant.label,
					route: fixture.route,
					sql: capture.sql,
					fingerprint: fingerprintSql(capture.sql),
					...(capture.compiled ? { compiled: capture.compiled } : undefined),
				})
			})
		}
	}

	return entries
}

// The pipe registry + QuerySpec lowering cover only ~36 of 161 exported query
// builders; the rest are compiled directly at call sites in apps/api and never
// met the analyzer. `builderFixtures` (benchmark/builders.ts) enumerates them
// with production-shaped params; the e2e sweep picks these entries up with
// zero test changes because it iterates the catalog.

export const collectBuilderCatalog = (): ReadonlyArray<CatalogEntry> =>
	builderCatalogEntries("SQL catalog builder fixture", builderFixtures)

/** The benchmark and analyzer consume these same compiled cases. Compilation
 * failures stay typed at CLI boundaries instead of dropping fixtures. */
export const collectQueryCatalog = Effect.try({
	try: () => [...collectPipeCatalog(), ...collectQuerySpecCatalog(), ...collectBuilderCatalog()],
	catch: (cause) => new BenchmarkError({ message: `Core catalog compilation failed: ${String(cause)}` }),
})

/** Composition happens in the app, keeping integration knowledge out of core. */
export const mergeQueryCatalogs = (...catalogs: ReadonlyArray<ReadonlyArray<CatalogEntry>>) => {
	const entries = catalogs.flat()
	const seen = new Set<string>()
	const duplicate = Arr.findFirst(entries, (entry) => {
		if (seen.has(entry.id)) return true
		seen.add(entry.id)
		return false
	})
	return Option.match(duplicate, {
		onNone: () => Effect.succeed(entries),
		onSome: (entry) =>
			Effect.fail(new BenchmarkError({ message: `Duplicate query case ID: ${entry.id}` })),
	})
}

/** The only conversion from compiled catalog cases to a serializable workload.
 * Analyzer-only decoder metadata stays on the in-memory catalog. */
export const suiteFromCatalog = (
	entries: ReadonlyArray<CatalogEntry>,
): Effect.Effect<Suite, BenchmarkError> => {
	const suite: Suite = {
		source: "maple-query-catalog",
		samples: Arr.map(entries, (entry) => ({
			id: entry.id,
			context: entry.name,
			profile: "",
			sampleSql: entry.sql,
			fingerprint: entry.fingerprint,
			inputs: "sql-catalog-fixtures-v1",
		})),
	}
	// validateSuite succeeds with its input; its declared result type is wider than `Suite`.
	return validateSuite(suite).pipe(Effect.as(suite))
}

/** One entry per distinct SQL shape, keeping the first fixture that produced it. */
export function dedupeByFingerprint(entries: ReadonlyArray<CatalogEntry>): ReadonlyArray<CatalogEntry> {
	const seen = new Map<string, CatalogEntry>()
	for (const entry of entries) {
		if (!seen.has(entry.fingerprint)) seen.set(entry.fingerprint, entry)
	}
	return [...seen.values()]
}

/**
 * Catalog entries whose rows nothing validates.
 *
 * `rowSchemaSource: "none"` means at least one selected expression had no type
 * to read — a `rawExpr` without a column type, a `dynamicColumn`, an
 * un-annotated custom function — so `decodeRows` degrades to an identity cast
 * and a warehouse that changes a column's wire format is invisible until the
 * value reaches a `Schema.Class` constructor several layers away.
 *
 * The allowlist below is asserted *exactly*, in both directions: a query that
 * stops deriving fails, and so does one still listed here after it starts.
 *
 * It is empty, and that is the invariant worth keeping: every SQL shape the
 * product can emit validates the rows it gets back. Adding an entry is how you
 * say a query cannot — and it needs a sentence here saying why.
 */
export const UNDECODED_QUERIES: ReadonlySet<string> = new Set([])

/** `source:name` for every catalog entry that decodes nothing. */
export function undecodedQueries(entries: ReadonlyArray<CatalogEntry>): ReadonlyArray<string> {
	const undecoded = new Set<string>()
	for (const entry of entries) {
		if (entry.compiled?.rowSchemaSource === "none") undecoded.add(`${entry.source}:${entry.name}`)
	}
	return [...undecoded].sort()
}

/**
 * The same list with the columns responsible, for the assertion's failure
 * message. Derivation is all-or-nothing, so "this query decodes nothing" is
 * useless on its own — these are the aliases to give a type.
 */
export function undecodedColumns(
	entries: ReadonlyArray<CatalogEntry>,
): ReadonlyMap<string, ReadonlyArray<string>> {
	const columns = new Map<string, ReadonlyArray<string>>()
	for (const entry of entries) {
		if (entry.compiled?.rowSchemaSource !== "none") continue
		const key = `${entry.source}:${entry.name}`
		if (!columns.has(key)) columns.set(key, entry.compiled.untypedColumns)
	}
	return columns
}

/** Pipe names in `warehouseQueries` that no fixture covers. */
/**
 * Tables that hold pre-aggregated buckets, and the raw per-row tables a query
 * splices against them. A query naming BOTH is reconstructing a window from two
 * tiers, and its boundary is the thing `./ch/queries/rollup-splice` exists to
 * own.
 */
const ROLLUP_TABLE_RE = /\w_(?:hourly|minutely|daily)\b|\w_aggregates_\w/
const RAW_TABLE_RE =
	/\bFROM\s+(?:traces|logs|service_map_spans|service_map_children|service_overview_spans|trace_list_mv)\b/

/** A rollup read only for the set of services a raw scan is narrowed to: no rows to splice. */
const SERVICE_SET_SUBQUERY_RE =
	/IN \(SELECT\s+(\w+)\.ServiceName AS service\s+FROM \1\s+WHERE[\s\S]*?GROUP BY service\)/g

/**
 * The `firstFullBucket` fragment `makeGrain` emits. Structural rather than a
 * string match on the whole expression: what matters is that the boundary is
 * *computed* — floor, compare to the unrounded start, advance one bucket only
 * when it is not already aligned — not that it is spelled a particular way.
 */
const SPLICE_OPEN_RE = /=\s*toStartOf\w+\(/
const SPLICE_CLOSE_RE = /\+ INTERVAL 1 (?:HOUR|MINUTE)\)/

/** A `rollup-splice` boundary: the floored start, closed by its `+ INTERVAL 1` tail. */
const hasSpliceBoundary = (sql: string): boolean => {
	const open = SPLICE_OPEN_RE.exec(sql)
	return open !== null && SPLICE_CLOSE_RE.test(Str.slice(Num.sum(open.index, open[0].length))(sql))
}

/**
 * Two-tier queries whose window boundary does not come from `rollup-splice`.
 *
 * A rollup tier and a raw tier have to tile the window exactly once — no gap, no
 * overlap. Written by hand that is two inequalities that must stay each other's
 * complement, and the failure is silent: counts inflate or drop, nothing errors.
 * The service-map family carried both outcomes at once — `serviceDependencies`
 * hand-rolled it correctly, `serviceDbEdges` hand-rolled the same boundary with
 * the start floored to the hour, and for every non-aligned window the DB numbers
 * read high against the service edges drawn beside them.
 *
 * There is deliberately no allowlist. A single-tier query never trips this (it
 * names one class of table); a genuinely approximate one — `serviceHealthSnapshot`
 * floors to the hour on purpose — reads only its rollup and so never trips it
 * either. If a new query needs to be exempt, that is a signal the rule found
 * something, not that the rule needs a hole.
 */
export function unsplicedTwoTierQueries(entries: ReadonlyArray<CatalogEntry>): ReadonlyArray<string> {
	return Arr.map(
		Arr.filter(
			entries,
			(entry) =>
				ROLLUP_TABLE_RE.test(Str.replace(SERVICE_SET_SUBQUERY_RE, "")(entry.sql)) &&
				RAW_TABLE_RE.test(entry.sql) &&
				!hasSpliceBoundary(entry.sql),
		),
		(entry) => entry.id,
	)
}

const TABLE_READ_RE = /\b(?:FROM|JOIN)\s+([a-z]\w*)(\s+AS\s+\w+)?/g

/**
 * Queries that read one table both under an alias and bare.
 *
 * The managed warehouse gateway puts the alias in place of the table name in the whole statement, so a
 * bare read inside a subquery turns into a reference to the outer row and the query is refused.
 * ClickHouse itself accepts it, so the DESCRIBE sweep cannot catch this.
 */
export function aliasedAndBareReads(entries: ReadonlyArray<CatalogEntry>): ReadonlyArray<string> {
	return Arr.map(
		Arr.filter(entries, (entry) => {
			const reads = [...Str.matchAll(TABLE_READ_RE)(entry.sql)]
			const tables = (aliased: boolean) =>
				Arr.map(
					Arr.filter(reads, (read) => (read[2] !== undefined) === aliased),
					(read) => read[1],
				)
			return Arr.intersection(tables(false), tables(true)).length > 0
		}),
		(entry) => entry.id,
	)
}

export function uncoveredPipes(entries: ReadonlyArray<CatalogEntry>): ReadonlyArray<WarehouseQueryName> {
	const covered = new Set(Arr.map(entries, (entry) => entry.name))
	return Arr.filter(warehouseQueries, (name) => !covered.has(name))
}

/**
 * Routing predicates the fixture set must exercise **both ways**. A predicate
 * only ever seen true (or only false) means one whole SQL shape is untested —
 * which is what let the annual service-overview branch reach production
 * unexecuted.
 *
 * Keyed by predicate name; the value reports which sides the fixtures hit.
 */
export function routeCoverage(): ReadonlyMap<string, { true: number; false: number }> {
	const coverage = new Map<string, { true: number; false: number }>()
	const record = (name: string, value: boolean) => {
		const current = coverage.get(name) ?? { true: 0, false: 0 }
		if (value) current.true = Num.increment(current.true)
		else current.false = Num.increment(current.false)
		coverage.set(name, current)
	}

	for (const fixture of querySpecFixtures) {
		const query = fixture.query
		if (query.source !== "traces" || query.kind !== "timeseries") continue
		const filters = (query.filters ?? {}) as Record<string, unknown>
		record(
			"canUseAnnualServiceOverview",
			CH.canUseAnnualServiceOverview({
				metric: query.metric,
				needsSampling: true,
				allMetrics: query.allMetrics === true,
				groupBy: query.groupBy,
				bucketSeconds: query.bucketSeconds,
				apdexThresholdMs: query.apdexThresholdMs,
				rootOnly: filters.rootSpansOnly === true,
				errorsOnly: filters.errorsOnly as boolean | undefined,
				spanName: filters.spanName as string | undefined,
				attributeFilters: filters.attributeFilters as never,
				resourceAttributeFilters: filters.resourceAttributeFilters as never,
			}),
		)
	}

	// The grouped trace list pages over root spans or, for rootless traces and span counts,
	// over `trace_index`: two stage-1 shapes.
	Arr.forEach(querySpecFixtures, ({ query }) => {
		if (query.source !== "traces" || query.kind !== "list" || query.groupByTrace !== true) return
		record(
			"traceListReadsIndex",
			CH.traceListReadsIndex({
				sortBy: query.sortBy,
				root: query.root,
				minSpanCount: query.minSpanCount,
				maxSpanCount: query.maxSpanCount,
			}),
		)
	})

	// `useProductEvents` picks the page-view source: the `product_events` rollup, or raw
	// `session_events`. Read off the fixture labels rather than re-deriving it —
	// `webAnalyticsVariants` emits every web-analytics fixture in both variants
	// and suffixes the rollup one, so this records exactly what the baseline
	// contains. If someone adds a one-sided fixture by hand, this is what notices.
	for (const fixture of builderFixtures) {
		if (fixture.module !== "web-analytics") continue
		record("useProductEvents", Str.endsWith("-rollup")(fixture.label))
	}

	for (const fixture of pipeFixtures) {
		if (fixture.pipe !== "top_operations") continue
		const metric = Schema.decodeUnknownOption(TracesMetric)(fixture.params.metric ?? "count")
		record("isRollupTopOperationsMetric", Option.exists(metric, CH.isRollupTopOperationsMetric))
	}

	return coverage
}

/**
 * Verifies the pipe adapter forwards `bucketSeconds` into `tracesTimeseriesQuery`
 * so `custom_traces_timeseries` reaches the annual service-overview rollup tiers
 * (`service_overview_hourly` and `service_overview_minutely`).
 */
export function pipePathReachesAnnualRoute(
	entries: ReadonlyArray<CatalogEntry> = collectPipeCatalog(),
): boolean {
	const hasHourly = Arr.some(
		entries,
		(entry) =>
			entry.name === "custom_traces_timeseries" && Str.includes("service_overview_hourly")(entry.sql),
	)
	const hasMinutelyOnly = Arr.some(
		entries,
		(entry) =>
			entry.name === "custom_traces_timeseries" &&
			Str.includes("service_overview_minutely")(entry.sql) &&
			!Str.includes("service_overview_hourly")(entry.sql),
	)
	return hasHourly && hasMinutelyOnly
}
