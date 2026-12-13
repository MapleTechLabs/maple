// Span events: zip the warehouse's parallel Events arrays into records.
//
// `traces` stores OTel span events as three parallel columns (EventsTimestamp,
// EventsName, EventsAttributes). `spanDetailQuery` returns each as a JSON array
// string; this turns them into one record per event with its offset from the
// span start. Driver-free so the API, MCP and web can share it.

import { Number as Num, Option, Schema, Array as Arr, String as Str } from "effect"
import { parseWarehouseDateTime, warehouseDateTimeToIso } from "./datetime"

export interface SpanEvent {
	readonly name: string
	/** ISO-8601 UTC, millisecond precision. */
	readonly timestamp: string
	/** Event time minus span start, in ms with sub-millisecond precision. */
	readonly offsetMs: number
	readonly attributes: Readonly<Record<string, string>>
}

export interface RawSpanEvents {
	readonly spanStart: string
	readonly eventsTimestamp: string
	readonly eventsName: string
	/** Absent when only times and names were read (timeline markers). */
	readonly eventsAttributes?: string
}

const decodeStrings = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))
const decodeAttributes = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Array(Schema.Record(Schema.String, Schema.String))),
)

/** A JSON array column of strings; undecodable input reads as empty. */
export const parseJsonStrings = (raw: string | undefined): ReadonlyArray<string> =>
	Option.getOrElse(decodeStrings(raw), () => [])

const decodeAttributeMap = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
)

/** A JSON map column, empty values kept as stored; undecodable input reads as an empty map. */
export const parseJsonAttributeMap = (raw: string | undefined): Readonly<Record<string, string>> =>
	Option.getOrElse(decodeAttributeMap(raw), () => ({}))

/** A JSON array column of attribute maps; undecodable input reads as empty. */
export const parseJsonAttributeMaps = (
	raw: string | undefined,
): ReadonlyArray<Readonly<Record<string, string>>> => Option.getOrElse(decodeAttributes(raw), () => [])

const DATETIME64_PATTERN = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?/

/**
 * A DateTime64(9) string as whole epoch ms plus the nanoseconds past that ms.
 * `Date.parse` alone would drop everything below a millisecond.
 */
const parseNanos = (value: string): Option.Option<{ readonly ms: number; readonly subMsNanos: number }> => {
	const match = DATETIME64_PATTERN.exec(Str.trim(value))
	if (!match) return Option.none()
	const [, date, time, fraction = ""] = match
	const seconds = parseWarehouseDateTime(`${date} ${time}`)
	if (Number.isNaN(seconds)) return Option.none()
	const nanos = Number(Str.padEnd(9, "0")(fraction))
	return Option.some({
		ms: Num.sum(seconds, Math.floor(Num.divideUnsafe(nanos, 1e6))),
		subMsNanos: Num.remainder(nanos, 1e6),
	})
}

/**
 * Zip the parallel arrays into events sorted by time. Undecodable input yields
 * no events rather than an error: events are supplementary to the span detail.
 */
export const parseSpanEvents = (raw: RawSpanEvents): ReadonlyArray<SpanEvent> => {
	const timestamps = parseJsonStrings(raw.eventsTimestamp)
	const names = parseJsonStrings(raw.eventsName)
	const attributes = parseJsonAttributeMaps(raw.eventsAttributes)
	const start = parseNanos(raw.spanStart)

	return Arr.flatMap(timestamps, (value, index) =>
		Option.match(parseNanos(value), {
			onNone: () => [],
			onSome: (at) => [
				{
					name: names[index] ?? "",
					timestamp: warehouseDateTimeToIso(value),
					offsetMs: Option.match(start, {
						onNone: () => 0,
						onSome: (s) =>
							Num.sum(
								Num.subtract(at.ms, s.ms),
								Num.divideUnsafe(Num.subtract(at.subMsNanos, s.subMsNanos), 1e6),
							),
					}),
					attributes: attributes[index] ?? {},
				},
			],
		}),
	).sort((a, b) => Num.subtract(a.offsetMs, b.offsetMs))
}
