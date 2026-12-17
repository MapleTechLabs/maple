export {
	WarehouseExecutor,
	type WarehouseExecutorError,
	type WarehouseExecutorApi,
} from "./WarehouseExecutor"
export {
	attributeIndexMode,
	baselineWarehouseCapabilities,
	hasWarehouseFeature,
	logBodySearchMode,
	type AttributeIndexMode,
	type LogBodySearchMode,
	type WarehouseCapabilities,
	type WarehouseIndexCapability,
	type WarehouseSearchFeature,
} from "../capabilities"
export type { SqlQueryOptions } from "../profiles"
export type * from "./types"
export { toSpanResult, toLogEntry, toErrorSummary } from "./row-mappers"
export { aggregateServiceRows, weightedAvg } from "./aggregation"
export { listServices } from "./list-services"
export { MAX_ANY_SPAN_WINDOW_HOURS, searchTraces } from "./search-traces"
export { MAX_ANY_SPAN_FILTERS, TRACE_WINDOW_PAD_HOURS } from "../ch/queries/traces"
export { MIN_SAMPLED_RATE, inspectTrace, isRedundantTreeAttribute } from "./inspect-trace"
export { locateTrace } from "./locate-trace"
export { spanDetail, type SpanDetailInput, type SpanDetailResult } from "./span-detail"
// The agent tools decode a span's flags the way the span panel does.
export { genAiModelLabel, spanFidelity, spanFlagBits, spanFlagsHex } from "@maple/query-client"
export { linkedFrom, type LinkedFromInput, type LinkedFromResult, type LinkingSpan } from "./linked-from"
export {
	traceIndexMeasures,
	type TraceIndexMeasure,
	type TraceIndexMeasuresInput,
} from "./trace-index-measures"
export { traceGenAiMeasures, type TraceGenAiMeasuresInput } from "./trace-genai-measures"
export type { TraceGenAiMeasure } from "../ch/queries/trace-genai"
export {
	freshnessRow,
	INGEST_FRESHNESS_MAX_HOURS,
	ingestFreshness,
	type IngestFreshnessOutput,
	type IngestFreshnessRow,
} from "./ingest-freshness"
export { findErrors, findErrorsTotals } from "./find-errors"
export {
	isUnlabelledError,
	labelExceptionlessFingerprints,
	spanErrorLabel,
	UNKNOWN_ERROR_LABEL,
} from "./fingerprint-labels"
export {
	errorDetail,
	type ErrorDetailIdentity,
	type ErrorDetailSpan,
	type ErrorDetailTrace,
	type ErrorDetailOutput,
} from "./error-detail"
export { diagnoseService } from "./diagnose-service"
export { searchLogs } from "./search-logs"
export {
	mineLogPatterns,
	clusterLogPatterns,
	makeLogTemplateMiner,
	LOG_TEMPLATE_MASKS,
	type ClusterableLogRow,
} from "./mine-log-patterns"
export { compareLogPatterns, diffLogPatterns } from "./compare-log-patterns"
export { compareOperations, diffOperations } from "./compare-operations"
export { exploreAttributeKeys, exploreAttributeValues } from "./explore-attributes"
export { serviceMap } from "./service-map"
export {
	foldServiceDependencies,
	serviceDependencies,
	type DependencyDirection,
	type DependencyEdgeRows,
	type DependencyKind,
	type ServiceDependenciesInput,
	type ServiceDependenciesResult,
	type ServiceDependency,
} from "./service-dependencies"
export { findSlowTraces } from "./find-slow-traces"
export {
	metricDistribution,
	type HistogramMetricType,
	type MetricDistributionBucket,
	type MetricDistributionInput,
	type MetricDistributionResult,
	type MetricDistributionSlice,
} from "./metric-distribution"
export {
	metricExemplars,
	type MetricExemplar,
	type MetricExemplarsInput,
	type MetricExemplarsResult,
} from "./metric-exemplars"
export { metricDeclaredUnit, type MetricDeclaredUnit, type MetricDeclaredUnitInput } from "./metric-unit"
export {
	listMetricsWithTemporality,
	type ListMetricsWithTemporalityInput,
	type MetricCatalogEntry,
	metricTemporality,
	type MetricTemporalityInput,
	type MetricTemporalityResult,
} from "./metric-temporality"
export { topOperations, type TopOperation } from "./top-operations"
export {
	searchSessions,
	getSessionTranscript,
	type SearchSessionsInput,
	type SessionReplaysListOutput,
} from "./session-events"
export {
	getSessionTraces,
	type SessionTracesInput,
	type SessionTracesOutput,
	type SessionReplayDetailOutput,
	type SessionTraceSummaryOutput,
} from "./session-replays"
export {
	productEventsFunnel,
	productEventsFunnelBreakdown,
	productEventsFunnelCoverage,
	productEventsFunnelTiming,
	productEventsFunnelLeavers,
	productEventsPaths,
	type ProductEventsPathsInput,
	productEventsCohort,
	type ProductEventsCohortInput,
	productEventsTotal,
	productEventsRetention,
	type ProductEventsRetentionInput,
	type ProductEventsRetentionOutput,
	productEventAttributeKeys,
	productEventAttributeValues,
	personPropertyKeys,
	personPropertyValues,
	productEventNames,
	type ProductEventsFunnelInput,
	type ProductEventsFunnelBreakdownInput,
	type ProductEventNamesInput,
	type ProductEventsFunnelOutput,
	type ProductEventsFunnelBreakdownOutput,
	type ProductEventsFunnelCoverageOutput,
	type ProductEventNamesOutput,
} from "./product-events"
