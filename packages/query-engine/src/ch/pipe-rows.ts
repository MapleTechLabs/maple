// Rows a pipe returns over the wire, derived from the query that fills it, so a
// column change in the query is a type change for every pipe reader.

import type { DateTime } from "effect"
import type { InferQueryOutput } from "@maple-dev/effect-orm/clickhouse"
import type { WarehouseQueryName } from "@maple/domain/warehouse-queries"
import type {
	attributeKeysQuery,
	metricAttributeValuesQuery,
	resourceAttributeValuesQuery,
	spanAttributeValuesQuery,
} from "./queries/attribute-keys"
import type {
	errorDetailTracesQuery,
	errorIssueEnvironmentsQuery,
	errorIssueSampleTracesQuery,
	errorIssuesQuery,
	errorIssueTimeseriesQuery,
	errorsByTypeQuery,
	ErrorsFacetsOutput,
	errorsSummaryQuery,
	errorsTimeseriesQuery,
	spanHierarchyQuery,
	tracesDurationStatsQuery,
	TracesFacetsOutput,
} from "./queries/errors"
import type {
	errorRateByServiceQuery,
	LogPatternSampleOutput,
	logsCountQuery,
	LogsFacetsOutput,
	logsListQuery,
} from "./queries/logs"
import type { ListMetricsOutput, metricsSummaryQuery } from "./queries/metrics"
import type { ServiceDependenciesOutput } from "./queries/service-map"
import type {
	serviceApdexTimeseriesQuery,
	serviceOverviewQuery,
	serviceReleasesTimelineQuery,
	ServicesFacetsOutput,
	serviceUsageQuery,
} from "./queries/services"
import type { topOperationsQuery } from "./queries/top-operations"
import type {
	slowTracesQuery,
	spanSearchQuery,
	tracesBreakdownQuery,
	tracesRootListQuery,
	tracesTimeseriesQuery,
} from "./queries/traces"

/** A decoded row in wire form: the pipe executor encodes a `DateTime.Utc` back to its string. */
export type WireRow<Row> = { readonly [K in keyof Row]: Row[K] extends DateTime.Utc ? string : Row[K] }

/** The wire row a query builder produces. */
export type PipeRow<F extends (...args: never) => object> = WireRow<InferQueryOutput<ReturnType<F>>>

export type ListTracesRow = PipeRow<typeof tracesRootListQuery>
export type SpanHierarchyRow = PipeRow<typeof spanHierarchyQuery>
export type TracesDurationStatsRow = PipeRow<typeof tracesDurationStatsQuery>
export type TracesFacetsRow = WireRow<TracesFacetsOutput>
export type ListLogsRow = PipeRow<typeof logsListQuery>
export type ListLogPatternSamplesRow = WireRow<LogPatternSampleOutput>
export type LogsCountRow = PipeRow<typeof logsCountQuery>
export type LogsFacetsRow = WireRow<LogsFacetsOutput>
export type ErrorRateByServiceRow = PipeRow<typeof errorRateByServiceQuery>
/** `isMonotonic` stays `boolean | number`: chDB returns 0/1, the remote API a boolean. */
export type ListMetricsRow = WireRow<ListMetricsOutput>
export type MetricsSummaryRow = PipeRow<typeof metricsSummaryQuery>
export type ServiceOverviewRow = PipeRow<typeof serviceOverviewQuery>
export type ServiceOverviewCompareRow = { readonly period: string } & ServiceOverviewRow
export type ServiceUsageRow = PipeRow<typeof serviceUsageQuery>
export type ServiceUsageCompareRow = { readonly period: string } & ServiceUsageRow
export type ServicesFacetsRow = WireRow<ServicesFacetsOutput>
export type ServiceReleasesTimelineRow = PipeRow<typeof serviceReleasesTimelineQuery>
export type ServiceApdexTimeSeriesRow = PipeRow<typeof serviceApdexTimeseriesQuery>
export type ServiceDependenciesRow = WireRow<ServiceDependenciesOutput>
export type ErrorsByTypeRow = PipeRow<typeof errorsByTypeQuery>
export type ErrorsTimeseriesRow = PipeRow<typeof errorsTimeseriesQuery>
export type ErrorsFacetsRow = WireRow<ErrorsFacetsOutput>
export type ErrorsSummaryRow = PipeRow<typeof errorsSummaryQuery>
export type ErrorDetailTracesRow = PipeRow<typeof errorDetailTracesQuery>
export type ErrorIssuesRow = PipeRow<typeof errorIssuesQuery>
export type ErrorIssueTimeseriesRow = PipeRow<typeof errorIssueTimeseriesQuery>
export type ErrorIssueSampleTracesRow = PipeRow<typeof errorIssueSampleTracesQuery>
export type ErrorIssueEnvironmentsRow = PipeRow<typeof errorIssueEnvironmentsQuery>
export type CustomTracesTimeseriesRow = PipeRow<typeof tracesTimeseriesQuery>
export type CustomTracesBreakdownRow = PipeRow<typeof tracesBreakdownQuery>
export type TopOperationsRow = PipeRow<typeof topOperationsQuery>
export type SlowTracesRow = PipeRow<typeof slowTracesQuery>
export type SpanSearchRow = PipeRow<typeof spanSearchQuery>
export type AttributeKeysRow = PipeRow<typeof attributeKeysQuery>
export type AttributeValuesRow = PipeRow<typeof spanAttributeValuesQuery>
export type ResourceAttributeValuesRow = PipeRow<typeof resourceAttributeValuesQuery>
export type MetricAttributeValuesRow = PipeRow<typeof metricAttributeValuesQuery>

interface PipeRowMapEntries {
	readonly list_traces: ListTracesRow
	readonly span_hierarchy: SpanHierarchyRow
	readonly list_logs: ListLogsRow
	readonly list_log_pattern_samples: ListLogPatternSamplesRow
	readonly logs_count: LogsCountRow
	readonly logs_facets: LogsFacetsRow
	readonly error_rate_by_service: ErrorRateByServiceRow
	readonly get_service_usage: ServiceUsageRow
	readonly get_service_usage_compare: ServiceUsageCompareRow
	readonly list_metrics: ListMetricsRow
	readonly metrics_summary: MetricsSummaryRow
	readonly traces_facets: TracesFacetsRow
	readonly traces_duration_stats: TracesDurationStatsRow
	readonly service_overview: ServiceOverviewRow
	readonly service_overview_compare: ServiceOverviewCompareRow
	readonly services_facets: ServicesFacetsRow
	readonly service_releases_timeline: ServiceReleasesTimelineRow
	readonly errors_by_type: ErrorsByTypeRow
	readonly error_detail_traces: ErrorDetailTracesRow
	readonly errors_facets: ErrorsFacetsRow
	readonly errors_summary: ErrorsSummaryRow
	readonly errors_timeseries: ErrorsTimeseriesRow
	readonly error_issues: ErrorIssuesRow
	readonly error_issue_timeseries: ErrorIssueTimeseriesRow
	readonly error_issue_sample_traces: ErrorIssueSampleTracesRow
	readonly service_apdex_time_series: ServiceApdexTimeSeriesRow
	readonly custom_traces_timeseries: CustomTracesTimeseriesRow
	readonly custom_traces_breakdown: CustomTracesBreakdownRow
	readonly top_operations: TopOperationsRow
	readonly slow_traces: SlowTracesRow
	readonly span_search: SpanSearchRow
	readonly service_dependencies: ServiceDependenciesRow
	readonly metric_attribute_keys: AttributeKeysRow
	readonly span_attribute_keys: AttributeKeysRow
	readonly span_attribute_values: AttributeValuesRow
	readonly resource_attribute_keys: AttributeKeysRow
	readonly resource_attribute_values: ResourceAttributeValuesRow
	readonly metric_attribute_values: MetricAttributeValuesRow
	readonly error_issue_environments: ErrorIssueEnvironmentsRow
}

/** Exhaustive map from every named warehouse pipe to its wire row type. */
export type PipeRowMap = { readonly [P in WarehouseQueryName]: PipeRowMapEntries[P] }
