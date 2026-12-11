import { Schema } from "effect"
import { PlatformSummary } from "../cloud-platform"
import { BoundaryDeploy, OutputPagination, OutputTimeRange } from "./shared"

const StringMap = Schema.Record(Schema.String, Schema.String)
const CountMap = Schema.Record(Schema.String, Schema.Number)

/** One trace (or, for a span-level search, one matching span) in a list. */
export const TraceSummaryRow = Schema.Struct({
	traceId: Schema.String,
	/** The root span (trace rows) or the matching span (span-level rows), when known. */
	spanId: Schema.optionalKey(Schema.String),
	rootSpanName: Schema.String,
	durationMs: Schema.Number,
	/** Spans in the whole trace; absent where the source row does not count them. */
	spanCount: Schema.optionalKey(Schema.Number),
	services: Schema.Array(Schema.String),
	hasError: Schema.Boolean,
	startTime: Schema.optionalKey(Schema.String),
	errorMessage: Schema.optionalKey(Schema.String),
	resourceAttributes: Schema.optionalKey(StringMap),
})

/** One attribute predicate a trace search applied, on the map it was resolved to. */
export const TraceAttributeFilterOutput = Schema.Struct({
	key: Schema.String,
	/** equals, contains, has, exists, gt, gte, lt, lte or in. */
	mode: Schema.String,
	value: Schema.optionalKey(Schema.String),
	values: Schema.optionalKey(Schema.Array(Schema.String)),
	negated: Schema.optionalKey(Schema.Boolean),
	scope: Schema.Literals(["span", "resource"]),
}).annotate({ identifier: "TraceAttributeFilter" })

/** The filters a search_traces call applied, echoed so a next page repeats them. */
export const SearchTracesFilters = Schema.Struct({
	service: Schema.optionalKey(Schema.String),
	hasError: Schema.optionalKey(Schema.Boolean),
	minDurationMs: Schema.optionalKey(Schema.Number),
	maxDurationMs: Schema.optionalKey(Schema.Number),
	httpMethod: Schema.optionalKey(Schema.String),
	spanName: Schema.optionalKey(Schema.String),
	/** How `spanName` matched: the exact name, or a case-insensitive substring after an exact miss. */
	spanNameMatch: Schema.optionalKey(Schema.Literals(["exact", "contains"])),
	traceId: Schema.optionalKey(Schema.String),
	attributeKey: Schema.optionalKey(Schema.String),
	attributeValue: Schema.optionalKey(Schema.String),
	/** The row span's kind and status code, in the stored spelling (`Client`, `Error`). */
	spanKind: Schema.optionalKey(Schema.String),
	statusCode: Schema.optionalKey(Schema.String),
	/** A case-insensitive substring of the row span's status message. */
	statusMessage: Schema.optionalKey(Schema.String),
	/** Predicates on the row's span: the entry span, or the matched span of a span-level search. */
	attributeFilters: Schema.optionalKey(Schema.Array(TraceAttributeFilterOutput)),
	/** Predicates any span of the trace may satisfy, each on its own. */
	anySpanFilters: Schema.optionalKey(Schema.Array(TraceAttributeFilterOutput)),
	environment: Schema.optionalKey(Schema.String),
	rootOnly: Schema.Boolean,
})

export const SearchTracesOutput = Schema.Struct({
	timeRange: OutputTimeRange,
	/** Set when the window before this time did not finish: only from here to the end was read. */
	coveredFrom: Schema.optionalKey(Schema.String),
	pagination: Schema.optionalKey(OutputPagination),
	traces: Schema.Array(TraceSummaryRow),
	filters: SearchTracesFilters,
	/** True when rows are matching spans (span_name without root_only), not traces. */
	spanLevel: Schema.Boolean,
	/** On an empty result: filter values that do not exist in the window, with close matches. */
	emptyHints: Schema.optionalKey(Schema.Array(Schema.String)),
})

export const TraceDurationStats = Schema.Struct({
	p50Ms: Schema.Number,
	p95Ms: Schema.Number,
	minMs: Schema.Number,
	maxMs: Schema.Number,
})

export const FindSlowTracesOutput = Schema.Struct({
	timeRange: OutputTimeRange,
	stats: Schema.optionalKey(TraceDurationStats),
	traces: Schema.Array(TraceSummaryRow),
	service: Schema.optionalKey(Schema.String),
	environment: Schema.optionalKey(Schema.String),
	/** The root span's kind and status code the list and the percentiles were narrowed to. */
	spanKind: Schema.optionalKey(Schema.String),
	statusCode: Schema.optionalKey(Schema.String),
})

/**
 * One span of the overview. Spans are flat and in pre-order (the rendered tree's order), so the
 * output nests the same at any trace depth. A span's parent is the nearest earlier span one
 * `depth` up; roots are depth 0.
 */
export const TraceSpanOutput = Schema.Struct({
	spanId: Schema.String,
	parentSpanId: Schema.String,
	depth: Schema.Number,
	spanName: Schema.String,
	/** The stored SpanName when `spanName` is a rewritten display name; filters match this one. */
	rawSpanName: Schema.optionalKey(Schema.String),
	serviceName: Schema.String,
	spanKind: Schema.optionalKey(Schema.String),
	durationMs: Schema.Number,
	/** When the span started (UTC), to place it inside the trace. */
	startTime: Schema.optionalKey(Schema.String),
	statusCode: Schema.String,
	statusMessage: Schema.String,
	attributes: StringMap,
	resourceAttributes: StringMap,
}).annotate({ identifier: "TraceSpan" })
export type TraceSpanOutput = typeof TraceSpanOutput.Type

/** Children of a parent that the bounded overview left out. `parentSpanId` "" is the root level. */
export const TraceOmittedSpans = Schema.Struct({
	parentSpanId: Schema.String,
	count: Schema.Number,
	totalDurationMs: Schema.Number,
})

export const TraceSpanNameRollup = Schema.Struct({
	spanName: Schema.String,
	serviceName: Schema.String,
	count: Schema.Number,
	totalDurationMs: Schema.Number,
	maxDurationMs: Schema.Number,
	errorCount: Schema.Number,
})

export const InspectTraceOutput = Schema.Struct({
	traceId: Schema.String,
	serviceCount: Schema.Number,
	spanCount: Schema.Number,
	rootDurationMs: Schema.Number,
	/** Spans actually included in `spans` (the bounded overview). */
	renderedSpanCount: Schema.optionalKey(Schema.Number),
	/** Total spans in the trace before the overview cap. */
	totalSpanCount: Schema.optionalKey(Schema.Number),
	/** True when `spans` is a bounded subset of the full trace. */
	truncated: Schema.optionalKey(Schema.Boolean),
	spans: Schema.Array(TraceSpanOutput),
	logs: Schema.Array(
		Schema.Struct({
			timestamp: Schema.String,
			severityText: Schema.String,
			serviceName: Schema.String,
			body: Schema.String,
			spanId: Schema.optionalKey(Schema.String),
			keyAttributes: Schema.optionalKey(StringMap),
		}),
	),
	/** Where the overview collapsed children, per parent. */
	omitted: Schema.Array(TraceOmittedSpans),
	/** True when only error spans, their ancestors and the roots were kept. */
	errorsOnly: Schema.Boolean,
	/** The `timestamp` hint the scan was narrowed around, if one was given. */
	timestamp: Schema.optionalKey(Schema.String),
	/** The window the final read covered, and whether it was widened past the first one. */
	scanned: Schema.optionalKey(
		Schema.Struct({ startTime: Schema.String, endTime: Schema.String, widened: Schema.Boolean }),
	),
	/** Per span name totals over the whole trace, for traces larger than the overview. */
	rollup: Schema.optionalKey(Schema.Array(TraceSpanNameRollup)),
})

/** The decoded view of an AI agent span, or why there is none. */
export const AiSpanDecode = Schema.Union([
	Schema.TaggedStruct("decoded", {
		/** The rendered conversation and tool calls, as markdown. */
		markdown: Schema.String,
		sessionId: Schema.optionalKey(Schema.String),
	}),
	Schema.TaggedStruct("partial", { readSpans: Schema.Number, hasMore: Schema.Boolean }),
	Schema.TaggedStruct("undecoded", { reason: Schema.String }),
])

export const InspectSpanOutput = Schema.Struct({
	traceId: Schema.String,
	spanId: Schema.String,
	found: Schema.Boolean,
	/** The span row's own fields, as `inspect_trace` reports them; absent when not found. */
	spanName: Schema.optionalKey(Schema.String),
	/** The stored SpanName when `spanName` is a rewritten display name. */
	rawSpanName: Schema.optionalKey(Schema.String),
	serviceName: Schema.optionalKey(Schema.String),
	spanKind: Schema.optionalKey(Schema.String),
	durationMs: Schema.optionalKey(Schema.Number),
	startTime: Schema.optionalKey(Schema.String),
	/** OpenTelemetry span status (`Ok`, `Error`, `Unset`), separate from any HTTP status. */
	statusCode: Schema.optionalKey(Schema.String),
	statusMessage: Schema.optionalKey(Schema.String),
	/** The platform the span ran on, read from its span and resource attributes. */
	platform: Schema.optionalKey(PlatformSummary),
	attributes: StringMap,
	resourceAttributes: StringMap,
	/** Present for AI agent spans. */
	ai: Schema.optionalKey(AiSpanDecode),
	/** The `timestamp` hint the scan was narrowed around, if one was given. */
	timestamp: Schema.optionalKey(Schema.String),
	/** True when the window around `timestamp` missed and the lookup ran unbounded. */
	widened: Schema.optionalKey(Schema.Boolean),
})

export const LogEntryRow = Schema.Struct({
	timestamp: Schema.String,
	severityText: Schema.String,
	serviceName: Schema.String,
	body: Schema.String,
	traceId: Schema.optionalKey(Schema.String),
	spanId: Schema.optionalKey(Schema.String),
	/** Cause-bearing log attributes (`log.error`, `error.*`, `exception.*`), when present. */
	keyAttributes: Schema.optionalKey(StringMap),
	/** With `include_attributes`: every non-empty attribute of the log record, and of its resource. */
	attributes: Schema.optionalKey(StringMap),
	resourceAttributes: Schema.optionalKey(StringMap),
})

/** An attribute condition a log read applied, on the map it was matched on. */
export const LogAttributeFilter = Schema.Struct({
	key: Schema.String,
	value: Schema.optionalKey(Schema.String),
	values: Schema.optionalKey(Schema.Array(Schema.String)),
	mode: Schema.String,
	negated: Schema.optionalKey(Schema.Boolean),
	/** `span`: the log record's own attributes. `resource`: the resource that emitted it. */
	scope: Schema.Literals(["span", "resource"]),
})

export const LogSearchFilters = Schema.Struct({
	service: Schema.optionalKey(Schema.String),
	environment: Schema.optionalKey(Schema.String),
	severity: Schema.optionalKey(Schema.String),
	/** The level `min_severity` named: logs at it or above matched. */
	minSeverity: Schema.optionalKey(Schema.String),
	search: Schema.optionalKey(Schema.String),
	traceId: Schema.optionalKey(Schema.String),
	spanId: Schema.optionalKey(Schema.String),
	/** `event_name`: the `event.name` log attribute the logs had to equal. */
	eventName: Schema.optionalKey(Schema.String),
	/** `attribute_filters`, each on the map it was matched on. */
	attributeFilters: Schema.optionalKey(Schema.Array(LogAttributeFilter)),
})

export const SearchLogsOutput = Schema.Struct({
	timeRange: OutputTimeRange,
	totalCount: Schema.Number,
	/** `totalCount` is only what the pages so far show: the exact count did not finish. */
	totalIsLowerBound: Schema.optionalKey(Schema.Boolean),
	pagination: Schema.optionalKey(OutputPagination),
	logs: Schema.Array(LogEntryRow),
	filters: Schema.optionalKey(LogSearchFilters),
	/** How a filter was read when the caller left it open, one line each. */
	decisions: Schema.optionalKey(Schema.Array(Schema.String)),
	/** On an empty result: filter values that do not exist in the window, with close matches. */
	emptyHints: Schema.optionalKey(Schema.Array(Schema.String)),
})

export const LogPatternRow = Schema.Struct({
	template: Schema.String,
	count: Schema.Number,
	sample: Schema.String,
	severityCounts: CountMap,
	serviceCounts: CountMap,
})

export const MineLogPatternsOutput = Schema.Struct({
	timeRange: OutputTimeRange,
	totalSampled: Schema.Number,
	sampleSize: Schema.Number,
	patterns: Schema.Array(LogPatternRow),
	filters: Schema.optionalKey(LogSearchFilters),
})

const LogPatternWindowCount = Schema.Struct({
	/** Occurrences in the window's sample. */
	sampled: Schema.Number,
	/** The sample share scaled to every log in the window. */
	estimated: Schema.Number,
})

export const LogPatternChangeRow = Schema.Struct({
	template: Schema.String,
	sample: Schema.String,
	change: Schema.Literals(["new", "gone", "up", "down"]),
	before: LogPatternWindowCount,
	after: LogPatternWindowCount,
	/** After share over before share; set for `up` and `down`. */
	ratio: Schema.optionalKey(Schema.Number),
	severityCounts: CountMap,
	serviceCounts: CountMap,
})

const LogPatternWindow = Schema.Struct({
	timeRange: OutputTimeRange,
	totalLogs: Schema.Number,
	sampled: Schema.Number,
	/** The oldest and newest sampled log: the part of the period the sample covers. */
	sampleCoverage: Schema.optionalKey(OutputTimeRange),
})

export const CompareLogPatternsOutput = Schema.Struct({
	before: LogPatternWindow,
	after: LogPatternWindow,
	deploy: Schema.optionalKey(BoundaryDeploy),
	sampleSize: Schema.Number,
	patterns: Schema.Array(LogPatternChangeRow),
	/** Every changed template, before the limit cut `patterns`. */
	changed: Schema.Number,
	/** Templates in the samples whose share did not change significantly. */
	unchanged: Schema.Number,
	filters: Schema.optionalKey(LogSearchFilters),
	environment: Schema.optionalKey(Schema.String),
	/** How a period longer than the cap was cut down, one note per period. */
	trimmed: Schema.optionalKey(Schema.Array(Schema.String)),
})
