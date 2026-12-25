import type { SpanNode } from "@maple/ui/lib/types"
import { SpanId, TraceId } from "@maple/domain"
import { Schema, Array as Arr } from "effect"

// The trace the detail page shows, as Model data: `getSpanHierarchy`'s response with the span tree
// kept as a recursive Schema, so every view reads one tree instead of rebuilding it per render.

const Attributes = Schema.Record(Schema.String, Schema.String)

const spanFields = {
	traceId: TraceId,
	spanId: SpanId,
	parentSpanId: Schema.String,
	spanName: Schema.String,
	serviceName: Schema.String,
	spanKind: Schema.String,
	durationMs: Schema.Number,
	startTime: Schema.String,
	statusCode: Schema.String,
	statusMessage: Schema.String,
	spanAttributes: Attributes,
	resourceAttributes: Attributes,
}

export const SpanData = Schema.Struct(spanFields)
export type SpanData = typeof SpanData.Type

/** `SpanNode` (`@maple/ui/lib/types`): a span with its children, depth and skew correction. */
export interface SpanNodeData extends SpanData {
	readonly children: ReadonlyArray<SpanNodeData>
	readonly depth: number
	readonly isMissing?: boolean
	readonly clockSkewMs?: number
}

/** The encoded side: ids are plain strings on the wire. */
interface SpanNodeEncoded extends Omit<typeof SpanData.Encoded, "children"> {
	readonly children: ReadonlyArray<SpanNodeEncoded>
	readonly depth: number
	readonly isMissing?: boolean
	readonly clockSkewMs?: number
}

export const SpanNodeData: Schema.Codec<SpanNodeData, SpanNodeEncoded> = Schema.Struct({
	...spanFields,
	children: Schema.Array(Schema.suspend((): Schema.Codec<SpanNodeData, SpanNodeEncoded> => SpanNodeData)),
	depth: Schema.Number,
	isMissing: Schema.optionalKey(Schema.Boolean),
	clockSkewMs: Schema.optionalKey(Schema.Number),
})

export const TraceData = Schema.Struct({
	traceId: TraceId,
	spans: Schema.Array(SpanData),
	rootSpans: Schema.Array(SpanNodeData),
	totalDurationMs: Schema.Number,
	traceStartTime: Schema.UndefinedOr(Schema.String),
	/**
	 * True when the trace stores more spans than `spans` holds (the 5,000 span cap): `spans` is the
	 * earliest ones, or those around the linked time when the trace runs past the linked window.
	 */
	truncated: Schema.optional(Schema.Boolean),
	/**
	 * Span rows stored in the window read; for a truncated trace that ran past its linked window,
	 * the wider window, not the one `spans` came from. Absent when the count could not be
	 * read; beside `truncated: false`, whether `spans` is the whole trace is unknown.
	 */
	totalSpanCount: Schema.optional(Schema.Number),
})
export type TraceData = typeof TraceData.Type

const TimelineEvent = Schema.Struct({ name: Schema.String, offsetMs: Schema.Number })

/** `SpanEventsBySpanId` as a record, span id to its events (the Map does not survive a Message). */
export const SpanEvents = Schema.Record(Schema.String, Schema.Array(TimelineEvent))
export type SpanEvents = typeof SpanEvents.Type

const spanNodes = new WeakMap<SpanNodeData, SpanNode>()

/**
 * The trace helpers take mutable `SpanNode`s; the Model's tree is readonly. They never mutate
 * what they are given, so each node is copied once into their shape and the copy is shared.
 */
export const toSpanNode = (node: SpanNodeData): SpanNode => {
	const cached = spanNodes.get(node)
	if (cached !== undefined) return cached
	const copy: SpanNode = {
		...node,
		spanAttributes: { ...node.spanAttributes },
		resourceAttributes: { ...node.resourceAttributes },
		children: Arr.map(node.children, toSpanNode),
	}
	spanNodes.set(node, copy)
	return copy
}

const rootNodes = new WeakMap<ReadonlyArray<SpanNodeData>, Array<SpanNode>>()

/** The roots in the helpers' shape, copied once per tree. */
export const toSpanNodes = (rootSpans: ReadonlyArray<SpanNodeData>): Array<SpanNode> => {
	const cached = rootNodes.get(rootSpans)
	if (cached !== undefined) return cached
	const nodes = Arr.map(rootSpans, toSpanNode)
	rootNodes.set(rootSpans, nodes)
	return nodes
}
