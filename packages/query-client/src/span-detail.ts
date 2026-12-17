// Span detail: one `spanDetailQuery` row as typed events, links, scope and sampling.
// Driver-free so the API, the agent read and Maple Local decode one shape.

import { Array as Arr, Option, String as Str } from "effect"
import {
	parseJsonAttributeMap,
	parseJsonAttributeMaps,
	parseJsonStrings,
	parseSpanEvents,
	type RawSpanEvents,
	type SpanEvent,
} from "./span-events"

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
	/**
	 * The span's OTLP `flags`: W3C trace flags in the low byte, bit 8 "the parent's remoteness
	 * is known" and bit 9 "the parent is remote". `null` when the read did not ask for it or
	 * the row predates the column.
	 */
	readonly flags: number | null
	/** Attributes, events and links the SDK dropped at its limits. `null` as for `flags`; 0 is "none". */
	readonly droppedAttributesCount: number | null
	readonly droppedEventsCount: number | null
	readonly droppedLinksCount: number | null
}

/** W3C trace flags, the low byte of the OTLP span flags. */
const FLAG_SAMPLED = 0x01
/** OTLP span flags: bit 8 says bit 9 is meaningful, bit 9 says the parent is remote. */
const FLAG_HAS_IS_REMOTE = 0x100
const FLAG_IS_REMOTE = 0x200

const hasFlag = (flags: number, mask: number): boolean => (flags & mask) !== 0

/** What a span's OTLP `flags` say. None where the value does not say. */
export interface SpanFlagBits {
	/** The W3C sampled flag. None for 0, which is an SDK that reports no flags, and for unknown. */
	readonly sampled: Option.Option<boolean>
	/** Whether the parent span ran in another process. None unless the SDK set the "known" bit. */
	readonly parentIsRemote: Option.Option<boolean>
}

export const spanFlagBits = (flags: number | null | undefined): SpanFlagBits =>
	flags === null || flags === undefined || flags === 0
		? { sampled: Option.none(), parentIsRemote: Option.none() }
		: {
				sampled: Option.some(hasFlag(flags, FLAG_SAMPLED)),
				parentIsRemote: hasFlag(flags, FLAG_HAS_IS_REMOTE)
					? Option.some(hasFlag(flags, FLAG_IS_REMOTE))
					: Option.none(),
			}

/**
 * The span's flags and what its SDK dropped at its limits. A field the row does not carry is
 * left out: an unknown count must never read as 0.
 */
export const spanFidelity = (result: {
	readonly flags?: number | null | undefined
	readonly droppedAttributesCount?: number | null | undefined
	readonly droppedEventsCount?: number | null | undefined
	readonly droppedLinksCount?: number | null | undefined
}) => {
	const bits = spanFlagBits(result.flags)
	return {
		...Option.match(Option.fromNullishOr(result.flags), {
			onNone: () => undefined,
			onSome: (flags) => ({ flags }),
		}),
		...Option.match(bits.sampled, {
			onNone: () => undefined,
			onSome: (sampledFlag) => ({ sampledFlag }),
		}),
		...Option.match(bits.parentIsRemote, {
			onNone: () => undefined,
			onSome: (parentIsRemote) => ({ parentIsRemote }),
		}),
		...Option.match(Option.fromNullishOr(result.droppedAttributesCount), {
			onNone: () => undefined,
			onSome: (droppedAttributesCount) => ({ droppedAttributesCount }),
		}),
		...Option.match(Option.fromNullishOr(result.droppedEventsCount), {
			onNone: () => undefined,
			onSome: (droppedEventsCount) => ({ droppedEventsCount }),
		}),
		...Option.match(Option.fromNullishOr(result.droppedLinksCount), {
			onNone: () => undefined,
			onSome: (droppedLinksCount) => ({ droppedLinksCount }),
		}),
	}
}

/** The flags as the wire spells them: `0x301`. */
export const spanFlagsHex = (flags: number): string => `0x${Str.padStart(2, "0")(flags.toString(16))}`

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
	/** Absent on rows read before these were selected (cached rows, older fixtures): read as unknown. */
	readonly flags?: number | null
	readonly droppedAttributesCount?: number | null
	readonly droppedEventsCount?: number | null
	readonly droppedLinksCount?: number | null
}

/**
 * Zip the parallel link arrays, in stored order. Undecodable input yields no links rather
 * than an error: links are supplementary to the span detail.
 */
export const parseSpanLinks = (raw: RawSpanLinks): ReadonlyArray<SpanLink> => {
	const spanIds = parseJsonStrings(raw.linksSpanId)
	const traceStates = parseJsonStrings(raw.linksTraceState)
	const attributes = parseJsonAttributeMaps(raw.linksAttributes)
	return Arr.map(parseJsonStrings(raw.linksTraceId), (traceId, index) => ({
		traceId,
		spanId: spanIds[index] ?? "",
		traceState: traceStates[index] ?? "",
		attributes: attributes[index] ?? {},
	}))
}

export const parseSpanDetailFields = (raw: RawSpanDetailFields): SpanDetailFields => ({
	events: parseSpanEvents(raw),
	links: parseSpanLinks(raw),
	scope: {
		name: raw.scopeName,
		version: raw.scopeVersion,
		schemaUrl: raw.scopeSchemaUrl,
		attributes: parseJsonAttributeMap(raw.scopeAttributes),
	},
	traceState: raw.traceState,
	sampleRate: raw.sampleRate,
	resourceSchemaUrl: raw.resourceSchemaUrl,
	flags: raw.flags ?? null,
	droppedAttributesCount: raw.droppedAttributesCount ?? null,
	droppedEventsCount: raw.droppedEventsCount ?? null,
	droppedLinksCount: raw.droppedLinksCount ?? null,
})
