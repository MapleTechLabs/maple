// Span detail: the OTel fields of one span beyond its attribute maps.
//
// `spanDetailQuery` returns the span's events and links as parallel JSON arrays and its
// scope as plain columns; this turns the row into typed records. Driver-free so the API,
// the agent read and Maple Local decode one shape.

import { Option, Schema, Array as Arr } from "effect"
import { parseProjectedAttributes } from "./row-text"
import { parseSpanEvents, type RawSpanEvents, type SpanEvent } from "./span-events"

/** One OTel span link: the span context it points at, and the link's own attributes. */
export interface SpanLink {
	readonly traceId: string
	readonly spanId: string
	/** W3C `tracestate` of the linked context; empty when it had none. */
	readonly traceState: string
	readonly attributes: Readonly<Record<string, string>>
}

/** The instrumentation scope (library) that produced the span. Fields are empty when unset. */
export interface SpanScope {
	readonly name: string
	readonly version: string
	readonly schemaUrl: string
	readonly attributes: Readonly<Record<string, string>>
}

export interface SpanDetailFields {
	readonly events: ReadonlyArray<SpanEvent>
	readonly links: ReadonlyArray<SpanLink>
	readonly scope: SpanScope
	/** W3C `tracestate` of the span's own context. */
	readonly traceState: string
	/** How many population spans the stored row stands for; 1 when unsampled. */
	readonly sampleRate: number
	readonly resourceSchemaUrl: string
}

export interface RawSpanLinks {
	readonly linksTraceId: string
	readonly linksSpanId: string
	readonly linksTraceState: string
	readonly linksAttributes: string
}

/** The columns of a `spanDetailQuery` row that {@link parseSpanDetailFields} reads. */
export interface RawSpanDetailFields extends RawSpanEvents, RawSpanLinks {
	readonly traceState: string
	readonly sampleRate: number
	readonly resourceSchemaUrl: string
	readonly scopeSchemaUrl: string
	readonly scopeName: string
	readonly scopeVersion: string
	readonly scopeAttributes: string
}

const decodeStrings = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))
const decodeAttributes = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Array(Schema.Record(Schema.String, Schema.String))),
)

/**
 * Zip the parallel link arrays, in stored order. Undecodable input yields no links rather
 * than an error: links are supplementary to the span detail.
 */
export const parseSpanLinks = (raw: RawSpanLinks): ReadonlyArray<SpanLink> => {
	const spanIds = Option.getOrElse(decodeStrings(raw.linksSpanId), () => [])
	const traceStates = Option.getOrElse(decodeStrings(raw.linksTraceState), () => [])
	const attributes = Option.getOrElse(decodeAttributes(raw.linksAttributes), () => [])
	return Arr.map(
		Option.getOrElse(decodeStrings(raw.linksTraceId), () => []),
		(traceId, index) => ({
			traceId,
			spanId: spanIds[index] ?? "",
			traceState: traceStates[index] ?? "",
			attributes: attributes[index] ?? {},
		}),
	)
}

export const parseSpanDetailFields = (raw: RawSpanDetailFields): SpanDetailFields => ({
	events: parseSpanEvents(raw),
	links: parseSpanLinks(raw),
	scope: {
		name: raw.scopeName,
		version: raw.scopeVersion,
		schemaUrl: raw.scopeSchemaUrl,
		attributes: parseProjectedAttributes(raw.scopeAttributes),
	},
	traceState: raw.traceState,
	sampleRate: raw.sampleRate,
	resourceSchemaUrl: raw.resourceSchemaUrl,
})
