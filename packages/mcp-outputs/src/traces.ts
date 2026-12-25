import { Schema } from "effect"
import { PlatformSummary } from "@maple/domain/cloud-platform"
import { BoundaryDeploy, OutputPagination, OutputTimeRange } from "./shared"

const StringMap = Schema.Record(Schema.String, Schema.String)
const CountMap = Schema.Record(Schema.String, Schema.Number)

/** Models, tokens and cost of one trace's GenAI spans, as the GenAI span index holds them. */
export const TraceGenAiSummary = Schema.Struct({
	/** Models the trace ran on, in no order; at most 20. */
	models: Schema.Array(Schema.String),
	llmCalls: Schema.Number,
	/** Uncached prompt tokens. */
	inputTokens: Schema.Number,
	/** Visible completion tokens. */
	outputTokens: Schema.Number,
	/** Every bucket: input, output, cache read, cache write and reasoning. */
	totalTokens: Schema.Number,
	/** USD as the instrumentation priced the calls; 0 when none reported a cost. */
	cost: Schema.Number,
}).annotate({ identifier: "TraceGenAiSummary" })

/** One trace (or, for a span-level search, one matching span) in a list. */
export const TraceSummaryRow = Schema.Struct({
	traceId: Schema.String,
	/** The root span (trace rows) or the matching span (span-level rows), when known. */
	spanId: Schema.optionalKey(Schema.String),
	rootSpanName: Schema.String,
	durationMs: Schema.Number,
	/**
	 * Spans the trace index holds for the trace within an hour of the searched window: short for
	 * a trace that reaches further out. Absent when the index holds no count for it, except on the
	 * rows of a span count or root search, which are counted from the spans read in that reach.
	 */
	spanCount: Schema.optionalKey(Schema.Number),
	/**
	 * True when no root span is among those spans: never received, or further out than that. The row
	 * is then the earliest of them (a span count or root search), else the matching entry span.
	 */
	rootless: Schema.optionalKey(Schema.Boolean),
	/**
	 * What the trace's GenAI spans add up to, a call observed at several levels counted once.
	 * Absent on a trace with no GenAI span and on span-level rows.
	 */
	genAi: Schema.optionalKey(TraceGenAiSummary),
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
	environments: Schema.optionalKey(Schema.Array(Schema.String)),
	/** Bounds on the trace's span count, read from the trace index. */
	minSpanCount: Schema.optionalKey(Schema.Number),
	maxSpanCount: Schema.optionalKey(Schema.Number),
	/** `missing`: only traces with no root span stored within an hour of the window. `any`: those and the rest. */
	root: Schema.optionalKey(Schema.Literals(["missing", "any"])),
	/** `span_count`: largest traces first, in place of newest first. */
	sort: Schema.optionalKey(Schema.Literals(["start_time", "span_count"])),
	rootOnly: Schema.Boolean,
})

export const SearchTracesOutput = Schema.Struct({
	timeRange: OutputTimeRange,
	/** Set when the window before this time did not finish: only from here to the end was read. */
	coveredFrom: Schema.optionalKey(Schema.String),
	pagination: Schema.optionalKey(OutputPagination),
	traces: Schema.Array(TraceSummaryRow),
	filters: SearchTracesFilters,
	/** True when rows are matching spans (span_name or span_level without root_only), not traces. */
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

/** The span events one span recorded, summarised; `inspect_span` lists them with attributes. */
export const TraceSpanEvents = Schema.Struct({
	/** Every event the span stores. */
	count: Schema.Number,
	/** The first few event names, in stored order; `count` can be larger. */
	names: Schema.Array(Schema.String),
	exceptionCount: Schema.Number,
	/** Type and message of the first exception event, clipped. */
	exception: Schema.optionalKey(Schema.Struct({ type: Schema.String, message: Schema.String })),
})

/**
 * One span of the overview. Spans are flat and in pre-order (the rendered tree's order), so the
 * output nests the same at any trace depth. A span's parent is the nearest earlier span one
 * `depth` up; roots are depth 0.
 */
export const TraceSpanOutput = Schema.Struct({
	spanId: Schema.String,
	parentSpanId: Schema.String,
	/** True when `parentSpanId` names a span that was not read: the span is listed as a root. */
	orphan: Schema.optionalKey(Schema.Boolean),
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
	/** Present when the span recorded span events. */
	events: Schema.optionalKey(TraceSpanEvents),
	/** Spans this stored span stands for, when it was sampled (above 1). */
	sampleRate: Schema.optionalKey(Schema.Number),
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
	/** Spans read before the overview budget cut them; never more than the read cap (see `spanCap`). */
	totalSpanCount: Schema.optionalKey(Schema.Number),
	/** True when `spans` is a bounded subset of the spans read. */
	truncated: Schema.optionalKey(Schema.Boolean),
	/** Set when the trace stores more spans than one read carries: `spanCount` is not its size. */
	spanCap: Schema.optionalKey(
		Schema.Struct({
			readSpanCount: Schema.Number,
			/** Which spans were read: the earliest in the window read, or those around `timestamp`. */
			kept: Schema.Literals(["earliest", "hinted_window"]),
			/** The most spans one read carries. */
			maxSpans: Schema.Number,
			/** Spans the trace stores in the window read; absent when the count did not finish. */
			storedSpanCount: Schema.optionalKey(Schema.Number),
		}),
	),
	/** Set when spans read were sampled: a span with rate N stands for N spans. Rates are 1 in N. */
	sampling: Schema.optionalKey(
		Schema.Struct({
			sampledSpanCount: Schema.Number,
			minSampleRate: Schema.Number,
			maxSampleRate: Schema.Number,
		}),
	),
	/** Span events over every span read, not only the spans in `spans`. Absent when there are none. */
	events: Schema.optionalKey(
		Schema.Struct({
			spanCount: Schema.Number,
			eventCount: Schema.Number,
			exceptionCount: Schema.Number,
		}),
	),
	/** False when event counts and sample rates could not be read: their absence then means unknown. */
	signalsRead: Schema.optionalKey(Schema.Boolean),
	/** Roots shown whose stored parent is not among the spans read. */
	orphanSpanCount: Schema.optionalKey(Schema.Number),
	/** True when no span read is a trace root: every root shown is an orphan and `rootDurationMs` is the first one's. */
	rootMissing: Schema.optionalKey(Schema.Boolean),
	/** True when a read around `timestamp` could not confirm the trace fits it: spans outside `scanned` may be stored. */
	boundsUnchecked: Schema.optionalKey(Schema.Boolean),
	spans: Schema.Array(TraceSpanOutput),
	/** True when the trace has more logs than `logs`, which then holds the newest. */
	logsTruncated: Schema.optionalKey(Schema.Boolean),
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

/** One span event, with its attribute text clipped. */
export const SpanEventOutput = Schema.Struct({
	name: Schema.String,
	/** ISO-8601 UTC. */
	timestamp: Schema.String,
	/** Event time minus the span's start, in ms. */
	offsetMs: Schema.Number,
	attributes: StringMap,
	/** Attributes of this event left out of `attributes`. */
	omittedAttributes: Schema.optionalKey(Schema.Number),
})

/** One span link: the span context it points at. */
export const SpanLinkOutput = Schema.Struct({
	traceId: Schema.String,
	spanId: Schema.String,
	attributes: StringMap,
	omittedAttributes: Schema.optionalKey(Schema.Number),
})

/** A span, in another trace or the same one, whose link names the inspected span. */
export const SpanLinkedFromOutput = Schema.Struct({
	traceId: Schema.String,
	spanId: Schema.String,
	serviceName: Schema.String,
	spanName: Schema.String,
	spanKind: Schema.String,
	/** When the linking span started; pass it as `timestamp` to inspect it. */
	startTime: Schema.String,
})

/** An infrastructure entity the span's resource names, as `inspect_infra` arguments. */
export const SpanInfraTarget = Schema.Struct({
	kind: Schema.Literals(["pod", "container", "node", "host"]),
	name: Schema.String,
	namespace: Schema.optionalKey(Schema.String),
	cluster: Schema.optionalKey(Schema.String),
})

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
	/** The span's events in time order, exceptions kept first when capped; absent when not found. */
	events: Schema.optionalKey(Schema.Array(SpanEventOutput)),
	/** Every event the span stores; more than `events` holds when the cap cut them. */
	eventCount: Schema.optionalKey(Schema.Number),
	/** The span's links, in stored order. */
	links: Schema.optionalKey(Schema.Array(SpanLinkOutput)),
	/** Every link the span stores. */
	linkCount: Schema.optionalKey(Schema.Number),
	/**
	 * The spans that link to this one, newest first: the reverse of `links`. Empty when none do;
	 * absent when the span was not found or the reverse lookup could not be read.
	 */
	linkedFrom: Schema.optionalKey(Schema.Array(SpanLinkedFromOutput)),
	/** True when more spans link here than `linkedFrom` lists. */
	linkedFromTruncated: Schema.optionalKey(Schema.Boolean),
	/** The instrumentation scope (library) that produced the span, when it named one. */
	scope: Schema.optionalKey(Schema.Struct({ name: Schema.String, version: Schema.String })),
	/** Spans this stored span stands for, when it was sampled (above 1). */
	sampleRate: Schema.optionalKey(Schema.Number),
	/**
	 * The span's OTLP flags as stored: W3C trace flags in the low byte, the parent's remoteness
	 * in bits 8 and 9. Absent on a span stored before flags were recorded: unknown, not 0.
	 */
	flags: Schema.optionalKey(Schema.Number),
	/** The W3C sampled flag. Absent when `flags` is absent or 0 (an SDK that reports no flags). */
	sampledFlag: Schema.optionalKey(Schema.Boolean),
	/** Whether the parent span ran in another process. Absent unless the SDK recorded it. */
	parentIsRemote: Schema.optionalKey(Schema.Boolean),
	/**
	 * Attributes, events and links the SDK dropped at its limits. 0 is none dropped; each is
	 * absent on a span stored before the counts were recorded, which is unknown.
	 */
	droppedAttributesCount: Schema.optionalKey(Schema.Number),
	droppedEventsCount: Schema.optionalKey(Schema.Number),
	droppedLinksCount: Schema.optionalKey(Schema.Number),
	/** Where the span ran, when its resource names a pod, container, node or host. */
	infra: Schema.optionalKey(Schema.Array(SpanInfraTarget)),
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
	/** The record's OTel event name, when it is an event; absent on an ordinary log. */
	eventName: Schema.optionalKey(Schema.String),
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
	/** Templates found in the sample; `patterns` holds the most frequent of them. */
	patternCount: Schema.optionalKey(Schema.Number),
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
