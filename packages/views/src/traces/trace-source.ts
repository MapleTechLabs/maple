import { SpanId, TraceId } from "@maple/domain"
import { Number as Num, Context, type Effect, type Option, Schema } from "effect"
import type { LoadFailure } from "../data/load-failure"

// Where a trace view's reads come from: the dashboard answers them from the API, Maple Local
// from `/local/query`. Views ask through this service and never fetch on their own.

const Attributes = Schema.Record(Schema.String, Schema.String)

/** `SpanEvent` (`@maple/query-engine`): one OTel event with its attributes. */
export const SpanEventData = Schema.Struct({
	name: Schema.String,
	timestamp: Schema.String,
	offsetMs: Schema.Number,
	attributes: Attributes,
})
export type SpanEventData = typeof SpanEventData.Type

/** `SpanLink` (`@maple/query-engine`): the span context a link points at, and its attributes. */
export const SpanLinkData = Schema.Struct({
	traceId: Schema.String,
	spanId: Schema.String,
	traceState: Schema.String,
	attributes: Attributes,
})
export type SpanLinkData = typeof SpanLinkData.Type

/** `SpanScope` (`@maple/query-engine`): the instrumentation library; fields are empty when unset. */
export const SpanScopeData = Schema.Struct({
	name: Schema.String,
	version: Schema.String,
	schemaUrl: Schema.String,
	attributes: Attributes,
})
export type SpanScopeData = typeof SpanScopeData.Type

/**
 * The full attribute maps and events of one span (the trace tree carries trimmed maps), with
 * its links, scope and sampling where the source reads them.
 */
export const SpanDetail = Schema.Struct({
	spanAttributes: Attributes,
	resourceAttributes: Attributes,
	events: Schema.Array(SpanEventData),
	links: Schema.optional(Schema.Array(SpanLinkData)),
	scope: Schema.optional(SpanScopeData),
	/** W3C `tracestate` of the span's own context. */
	traceState: Schema.optional(Schema.String),
	/** How many population spans the stored row stands for; 1 when unsampled. */
	sampleRate: Schema.optional(Schema.Number),
	resourceSchemaUrl: Schema.optional(Schema.String),
	/** OTLP span `flags`; `null` or absent where the row predates the column or the source does not read it. */
	flags: Schema.optional(Schema.NullOr(Schema.Number)),
	/** What the SDK left off the span at its limits. `null` or absent is unknown, 0 is nothing. */
	droppedAttributesCount: Schema.optional(Schema.NullOr(Schema.Number)),
	droppedEventsCount: Schema.optional(Schema.NullOr(Schema.Number)),
	droppedLinksCount: Schema.optional(Schema.NullOr(Schema.Number)),
})
export type SpanDetail = typeof SpanDetail.Type

/** A span, in this trace or another, whose link names the span the panel shows. */
export const LinkingSpanData = Schema.Struct({
	traceId: Schema.String,
	spanId: Schema.String,
	serviceName: Schema.String,
	spanName: Schema.String,
	spanKind: Schema.String,
	/** When the linking span started. */
	startTime: Schema.String,
})
export type LinkingSpanData = typeof LinkingSpanData.Type

/** The spans that link to one span, newest first, and whether the source holds more. */
export const SpanLinkedFrom = Schema.Struct({
	spans: Schema.Array(LinkingSpanData),
	truncated: Schema.Boolean,
})
export type SpanLinkedFrom = typeof SpanLinkedFrom.Type

/** One log carrying a span's context; `key` names the row when the reader opens it. */
export const LogEntry = Schema.Struct({
	key: Schema.String,
	timestamp: Schema.String,
	severityText: Schema.String,
	body: Schema.String,
})
export type LogEntry = typeof LogEntry.Type

export const SpanDetailRequest = Schema.Struct({
	traceId: TraceId,
	spanId: SpanId,
	/** The span's start: narrows the scan to its partition. */
	timestamp: Schema.String,
})
export type SpanDetailRequest = typeof SpanDetailRequest.Type

export const SpanLinkedFromRequest = Schema.Struct({
	traceId: TraceId,
	spanId: SpanId,
	/** The linked span's start: the spans that link to it start around or after it. */
	timestamp: Schema.String,
})
export type SpanLinkedFromRequest = typeof SpanLinkedFromRequest.Type

export const SpanLogsRequest = Schema.Struct({
	traceId: TraceId,
	spanId: SpanId,
	startTime: Schema.String,
	durationMs: Schema.Number,
	limit: Schema.Number,
})
export type SpanLogsRequest = typeof SpanLogsRequest.Type

const SPAN_LOGS_PAD_MS = Num.multiply(Num.multiply(60, 60), 1000)

/** The window a span's logs are read in: its own run, padded an hour each side (epoch ms). */
export const spanLogsWindowMs = (startMs: number, durationMs: number) => ({
	startMs: Num.subtract(startMs, SPAN_LOGS_PAD_MS),
	endMs: Num.sum(Num.sum(startMs, Num.ReducerMax.combine(0, durationMs)), SPAN_LOGS_PAD_MS),
})

/** The CPU a span and its descendants used, as the stacks sampled while they ran. */
export const SpanProfile = Schema.Struct({
	sampleType: Schema.String,
	sampleUnit: Schema.String,
	totalValue: Schema.Number,
	stacks: Schema.Array(
		Schema.Struct({
			frames: Schema.Array(Schema.String),
			files: Schema.Array(Schema.String),
			lines: Schema.Array(Schema.Number),
			value: Schema.Number,
		}),
	),
})
export type SpanProfile = typeof SpanProfile.Type

export const SpanProfileRequest = Schema.Struct({
	traceId: TraceId,
	/** The span and every span under it. */
	spanIds: Schema.Array(Schema.String),
	startTime: Schema.String,
	durationMs: Schema.Number,
})
export type SpanProfileRequest = typeof SpanProfileRequest.Type

export type Cached<A> = Readonly<{ data: A; isFresh: boolean }>

export class TraceSource extends Context.Service<
	TraceSource,
	{
		/** None: the source has no row for the span (the trace's trimmed maps stand in). */
		readonly spanDetail: (
			request: SpanDetailRequest,
		) => Effect.Effect<Option.Option<SpanDetail>, LoadFailure>
		/** At most `request.limit` logs, newest first. */
		readonly spanLogs: (request: SpanLogsRequest) => Effect.Effect<ReadonlyArray<LogEntry>, LoadFailure>
		/** A source with a result cache: its answer is shown first, then revalidated unless fresh. */
		readonly cachedSpanDetail?: (
			request: SpanDetailRequest,
		) => Effect.Effect<Option.Option<Cached<SpanDetail>>>
		/**
		 * None: no profile sample is linked to these spans. A source without profiles leaves this
		 * out, and the panel then has no Profile tab.
		 */
		readonly spanProfile?: (
			request: SpanProfileRequest,
		) => Effect.Effect<Option.Option<SpanProfile>, LoadFailure>
		/**
		 * The spans whose links name this span (a producer's consumers, a batch's members). A
		 * source that cannot look links up backwards leaves this out, and the panel shows none.
		 */
		readonly spanLinkedFrom?: (
			request: SpanLinkedFromRequest,
		) => Effect.Effect<SpanLinkedFrom, LoadFailure>
		readonly cachedSpanLogs?: (
			request: SpanLogsRequest,
		) => Effect.Effect<Option.Option<Cached<ReadonlyArray<LogEntry>>>>
	}
>()("@maple/views/traces/TraceSource") {}
