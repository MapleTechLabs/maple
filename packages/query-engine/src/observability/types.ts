import type { TraceId, SpanId } from "@maple/domain"
import type { AttributeFilter } from "@maple/domain/query-engine"
import type { LogPattern } from "@maple/query-client/log-patterns"
export type { LogPattern }

export interface TimeRange {
	readonly startTime: string
	readonly endTime: string
}

export interface ServiceSummary {
	readonly name: string
	readonly throughput: number
	readonly errorRate: number
	readonly errorCount: number
	readonly p50Ms: number
	readonly p95Ms: number
	readonly p99Ms: number
}

/** A row of `listServices`: the summary and the namespaces the warehouse read holds for it. */
export interface ListedService extends ServiceSummary {
	/** The main `service.namespace` of each of the service's environments, busiest first; empty when it sets none. */
	readonly namespaces: ReadonlyArray<string>
}

export interface ListServicesInput {
	readonly timeRange: TimeRange
	readonly environment?: string
	/** Only spans whose resource carries this `service.namespace`. */
	readonly namespace?: string
}

export interface SpanResult {
	readonly traceId: TraceId
	readonly spanId: SpanId | null
	readonly spanName: string
	readonly serviceName: string
	readonly durationMs: number
	readonly statusCode: string
	readonly statusMessage: string
	readonly attributes: Record<string, string>
	readonly resourceAttributes: Record<string, string>
	readonly timestamp: string
}

/** An attribute predicate of a trace search. `mode` defaults to `equals`. */
export interface SearchAttributeFilter {
	readonly key: string
	readonly value?: string
	/** The candidates of `mode: "in"`. */
	readonly values?: ReadonlyArray<string>
	readonly mode?: string
	readonly negated?: boolean
}

export interface AnySpanSearchFilter extends SearchAttributeFilter {
	readonly scope: "span" | "resource"
}

export interface SearchTracesInput {
	readonly timeRange: TimeRange
	readonly service?: string
	readonly spanName?: string
	readonly spanNameMatchMode?: "exact" | "contains"
	/** Match any of these deployment environments (either semconv spelling). */
	readonly environment?: string | ReadonlyArray<string>
	readonly hasError?: boolean
	readonly minDurationMs?: number
	readonly maxDurationMs?: number
	readonly httpMethod?: string
	readonly traceId?: string
	/** On the row's span: the entry span at root level, the matched span at span level. */
	readonly attributeFilters?: ReadonlyArray<SearchAttributeFilter>
	/** Equality filter on a ResourceAttributes key of the row's span. */
	readonly resourceAttributeFilter?: { readonly key: string; readonly value: string }
	/** More ResourceAttributes filters of the row's span, in any mode. */
	readonly resourceAttributeFilters?: ReadonlyArray<SearchAttributeFilter>
	/**
	 * Predicates any span of the trace may satisfy, each on its own; a negated one keeps the
	 * traces no span of which matches. Root-level search only, at most `MAX_ANY_SPAN_FILTERS`.
	 */
	readonly anySpanFilters?: ReadonlyArray<AnySpanSearchFilter>
	/** Search matching spans even without a span name. rootOnly takes precedence. */
	readonly spanLevel?: boolean
	readonly rootOnly?: boolean
	readonly limit?: number
	readonly offset?: number
}

export interface SearchTracesOutput {
	readonly timeRange: TimeRange
	readonly spans: ReadonlyArray<SpanResult>
	readonly pagination: {
		readonly offset: number
		readonly limit: number
		readonly hasMore: boolean
		/** Warehouse offset for the next page when `hasMore` is true (accounts for skipped invalid rows). */
		readonly nextOffset?: number
	}
	/** Set when the window before this time did not finish: only `[coveredFrom, end]` was read. */
	readonly coveredFrom?: string
}

/** The span events one span recorded, summarised for the trace tree. */
export interface SpanEventsSummary {
	/** Every event the span stores. */
	readonly count: number
	/** The first few event names, in stored order; `count` can be larger. */
	readonly names: ReadonlyArray<string>
	readonly exceptionCount: number
	/** `exception.type` and `exception.message` of the first exception event, clipped. */
	readonly exception?: { readonly type: string; readonly message: string }
}

export interface SpanNode {
	readonly spanId: SpanId
	/** The stored parent id. With `orphan`, it names a span that was not read. */
	readonly parentSpanId: string
	/** True when the span names a parent that is not among the spans read: it is listed as a root. */
	readonly orphan?: boolean
	/** Present when the span recorded events and the signals read succeeded. */
	readonly events?: SpanEventsSummary
	/** Population spans this stored row stands for, when it was sampled (above 1). */
	readonly sampleRate?: number
	readonly spanName: string
	/** The stored SpanName when `spanName` is a display rewrite of it. */
	readonly rawSpanName?: string
	readonly serviceName: string
	/** OTel span kind (e.g. "Server", "Client", "Internal"). Used to prioritise
	 * service-entry spans when bounding a large trace to an overview. */
	readonly spanKind: string
	readonly durationMs: number
	/** When the span started, as the warehouse or API reported it (UTC). */
	readonly startTime: string
	readonly statusCode: string
	readonly statusMessage: string
	readonly attributes: Record<string, string>
	readonly resourceAttributes: Record<string, string>
	readonly children: SpanNode[]
}

export interface InspectTraceOutput {
	readonly traceId: TraceId
	readonly serviceCount: number
	/** Spans in `spans`: at most the 5,000 span cap, however many the trace stores. */
	readonly spanCount: number
	/**
	 * True when the trace stores more spans than the cap, so `spans` is incomplete: the earliest
	 * ones, or those around the hinted time when the trace runs past the hinted window.
	 */
	readonly truncated: boolean
	/**
	 * Span rows stored in the window read; for a truncated trace that ran past its hinted window,
	 * the wider window, not the one `spans` came from. Absent when the count could not be read,
	 * or when the trace runs past the hinted window and the wider read gave no answer.
	 */
	readonly totalSpanCount?: number
	readonly rootDurationMs: number
	readonly spans: ReadonlyArray<SpanNode>
	/**
	 * False when the read of span events and sample rates failed: no span carries `events` or
	 * `sampleRate` then, and their absence means unknown. Absent on reads that have no such step.
	 */
	readonly signalsRead?: boolean
	/** True when `truncated` and `spans` holds the spans around the hint, not the trace's earliest. */
	readonly keptHintWindow?: boolean
	/**
	 * True when a hinted read could not confirm the trace fits the window read (the bounds check
	 * or the widened read failed): spans outside `scanned`, the root included, may be stored.
	 */
	readonly boundsUnchecked?: boolean
	/**
	 * The window `spans` were read from; `widened` when that is wider than the hint asked for,
	 * because the hinted read found nothing or the trace ran past it. A truncated trace keeps the
	 * hinted window here (`widened` false) and counts `totalSpanCount` over the wider one. A hinted
	 * read checks a day either side of its window and follows the trace on from there, a day at a
	 * time; spans a whole empty day from the rest are found only without the hint.
	 */
	readonly scanned?: { readonly startTime: string; readonly endTime: string; readonly widened: boolean }
	/** Set when the trace has more logs than `logs`, which then holds the newest. */
	readonly logsTruncated?: boolean
	readonly logs: ReadonlyArray<{
		readonly timestamp: string
		readonly severityText: string
		readonly serviceName: string
		readonly body: string
		readonly spanId: string
		/** Cause-bearing attributes (`log.error`, `exception.*`, ...), when the log has any. */
		readonly keyAttributes?: Readonly<Record<string, string>>
	}>
}

export interface ErrorSummary {
	/** Stable fingerprint hash (the error identity; pass to error_detail). */
	readonly fingerprintHash: string
	/** Human-readable display label derived at ingest. */
	readonly label: string
	/** One occurrence's status message — what tells two fingerprints with the same label apart. */
	readonly sampleMessage: string
	readonly count: number
	readonly affectedServicesCount: number
	readonly lastSeen: string
}

export interface FindErrorsInput {
	readonly timeRange: TimeRange
	readonly service?: string
	readonly environment?: string
	/** "unexpected": only identities outside `namespacePrefix` plus the 5xx/unexpected-envelope markers. */
	readonly identity?: "unexpected"
	readonly namespacePrefix?: string
	readonly limit?: number
}

export interface LogEntry {
	readonly timestamp: string
	readonly severityText: string
	readonly serviceName: string
	readonly body: string
	readonly traceId: string
	readonly spanId: string
	/** The record's OTel event name; only on a log search, and only when the record is an event. */
	readonly eventName?: string
	/** Every non-empty log attribute; only when the search asked for them. */
	readonly attributes?: Readonly<Record<string, string>>
	/** Every non-empty resource attribute, alongside `attributes`. */
	readonly resourceAttributes?: Readonly<Record<string, string>>
}

/** The filters every log read takes. Each one reaches every query of the read, counts included. */
export interface LogFilterInput {
	readonly service?: string
	readonly severity?: string
	/** At or above this OTel severity number (INFO 9, WARN 13, ERROR 17, FATAL 21). */
	readonly minSeverity?: number
	readonly search?: string
	readonly traceId?: string
	readonly spanId?: string
	readonly environment?: string
	/** Matched on the log record's own attributes. */
	readonly attributeFilters?: ReadonlyArray<AttributeFilter>
	/** Matched on the resource that emitted the log (`k8s.pod.name`, `host.name`). */
	readonly resourceAttributeFilters?: ReadonlyArray<AttributeFilter>
}

export interface SearchLogsInput extends LogFilterInput {
	readonly timeRange: TimeRange
	readonly limit?: number
	readonly offset?: number
	/** Return each entry's full log and resource attribute maps, not just the error-carrying keys. */
	readonly includeAttributes?: boolean
}

export interface SearchLogsOutput {
	readonly timeRange: TimeRange
	readonly total: number
	readonly logs: ReadonlyArray<LogEntry>
	readonly pagination: {
		readonly offset: number
		readonly limit: number
		readonly hasMore: boolean
	}
}

export interface MineLogPatternsInput extends LogFilterInput {
	readonly timeRange: TimeRange
	/** Maximum number of logs to sample for clustering. Defaults to 10000. */
	readonly sampleSize?: number
	/** How many top patterns to return. Defaults to 50. */
	readonly limit?: number
}

export interface MineLogPatternsOutput {
	readonly timeRange: TimeRange
	readonly sampleSize: number
	readonly totalSampled: number
	/** Templates found in the sample, of which `patterns` holds the top ones. */
	readonly patternCount?: number
	readonly patterns: ReadonlyArray<LogPattern>
}

export interface CompareLogPatternsInput extends LogFilterInput {
	readonly before: TimeRange
	readonly after: TimeRange
	/** Recent logs sampled per window. Defaults to 5000. */
	readonly sampleSize?: number
	/** How many changed patterns to return. Defaults to 30. */
	readonly limit?: number
}

export type LogPatternChange = "new" | "gone" | "up" | "down"

export interface LogPatternWindowCount {
	/** Occurrences in the window's sample. */
	readonly sampled: number
	/** The sample share scaled to every log in the window. */
	readonly estimated: number
}

export interface LogPatternDiff {
	readonly template: string
	readonly sample: string
	readonly change: LogPatternChange
	readonly before: LogPatternWindowCount
	readonly after: LogPatternWindowCount
	/** After share over before share; set for `up` and `down` only. */
	readonly ratio?: number
	readonly severityCounts: Record<string, number>
	readonly serviceCounts: Record<string, number>
}

export interface LogPatternWindowSummary {
	readonly timeRange: TimeRange
	readonly totalLogs: number
	readonly sampled: number
	/** The oldest and newest sampled log: the part of the window the sample covers. */
	readonly sampleCoverage?: TimeRange
}

export interface CompareLogPatternsOutput {
	readonly before: LogPatternWindowSummary
	readonly after: LogPatternWindowSummary
	readonly sampleSize: number
	readonly patterns: ReadonlyArray<LogPatternDiff>
	/** Every changed template, before the limit cut `patterns`. */
	readonly changed: number
	/** Templates seen in the samples whose share did not change significantly. */
	readonly unchanged: number
}

export interface ServiceHealthOutput {
	readonly serviceName: string
	readonly timeRange: TimeRange
	readonly health: {
		readonly throughput: number
		readonly errorRate: number
		readonly errorCount: number
		readonly p50Ms: number
		readonly p95Ms: number
		readonly p99Ms: number
		readonly apdex: number
	}
	readonly topErrors: ReadonlyArray<{ fingerprintHash: string; label: string; count: number }>
	readonly recentTraces: ReadonlyArray<{
		traceId: string
		rootSpanName: string
		durationMs: number
		hasError: boolean
		/** Root span start (UTC), for an `inspect_trace` timestamp. */
		startTime?: string
	}>
	readonly recentLogs: ReadonlyArray<LogEntry>
}

export interface ServiceEdge {
	readonly sourceService: string
	readonly targetService: string
	readonly callCount: number
	readonly errorCount: number
	readonly avgDurationMs: number
	/** Slowest call in the window, not a percentile. */
	readonly maxDurationMs: number
}

export interface FindSlowTracesInput {
	readonly timeRange: TimeRange
	readonly service?: string
	readonly environment?: string
	/** The root span's kind and status code, in the stored spelling (`Client`, `Error`). */
	readonly spanKind?: string
	readonly statusCode?: string
	readonly limit?: number
}

export interface FindSlowTracesOutput {
	readonly timeRange: TimeRange
	readonly stats: {
		readonly p50Ms: number
		readonly p95Ms: number
		readonly minMs: number
		readonly maxMs: number
	} | null
	readonly traces: ReadonlyArray<SpanResult>
}

export interface ExploreAttributesInput {
	readonly source: "traces" | "logs" | "metrics" | "services"
	/**
	 * `resource` lists the resource attributes of the source's own rows. Absent or `span`: span
	 * attributes for traces, log record attributes for logs, datapoint attributes for metrics.
	 * Metrics narrowed to one metric name or one service list datapoint attributes whatever the scope.
	 */
	readonly scope?: "span" | "resource"
	readonly key?: string
	readonly service?: string
	readonly timeRange: TimeRange
	readonly limit?: number
	/** `source: "metrics"`: scope to one metric's data-point labels (raw metric table). */
	readonly metricName?: string
	/** Table for `metricName`; resolved from the metric catalog when omitted. */
	readonly metricType?: string
}

export interface AttributeKeyResult {
	readonly key: string
	readonly count: number
	/** `source: "services"` only: environment, namespace, commit_sha or service. */
	readonly facetType?: string
}

export interface AttributeValueResult {
	readonly value: string
	readonly count: number
}

export interface CompareOperationsInput {
	readonly service: string
	readonly before: TimeRange
	readonly after: TimeRange
	readonly environment?: string
	/** How many changed operations to return. Defaults to 30. */
	readonly limit?: number
}

export type OperationFlag =
	| "new"
	| "gone"
	| "volume_up"
	| "volume_down"
	| "errors_up"
	| "errors_down"
	| "slower"
	| "faster"

export interface OperationWindowStats {
	/** Sampling-weighted span count. */
	readonly spans: number
	/** Error spans over spans, 0 to 1. */
	readonly errorRate: number
	readonly p95Ms: number
}

export interface OperationChange {
	readonly operation: string
	readonly flags: ReadonlyArray<OperationFlag>
	readonly before: OperationWindowStats
	readonly after: OperationWindowStats
}

export interface OperationWindowSummary {
	readonly timeRange: TimeRange
	readonly spans: number
	readonly operations: number
}

export interface CompareOperationsOutput {
	readonly before: OperationWindowSummary
	readonly after: OperationWindowSummary
	readonly operations: ReadonlyArray<OperationChange>
	/** Every changed operation, before the limit cut `operations`. */
	readonly changed: number
	/** Operations seen in either window with no significant change. */
	readonly unchanged: number
}
