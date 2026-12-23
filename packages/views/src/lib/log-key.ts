// Log key — opaque, URL-safe identifier for a single log row.
//
// The ClickHouse `logs` table has no primary id. A row is identified by the
// composite of Timestamp (DateTime64, sub-second), ServiceName, TraceId and
// SpanId, plus the record's hash where the row carries one: logs with no trace
// written in the same millisecond share the rest. `encodeLogKey` packs these
// into a base64url token usable as the `$logId` path segment of
// `/logs/$logId`; `decodeLogKey` reverses it and never throws: malformed input
// yields `null` so the page can render its "invalid link" state.

import { Option, Schema, String as Str } from "effect"
import { codeUnitAt } from "@maple/strings"

export interface LogKey {
	/** Raw Log.timestamp — ClickHouse DateTime64 string. */
	timestamp: string
	serviceName: string
	/** Empty string when the log has no trace context. */
	traceId: string
	/** Empty string when the log has no span context. */
	spanId: string
	/** The record's hash; absent from links made before it was part of the key. */
	recordIdentity?: string | undefined
}

interface EncodableLog {
	/** The row's `exactTimestamp`: the stored DateTime64 literal, nanoseconds kept. */
	exactTimestamp: string
	serviceName: string
	traceId: string | undefined
	spanId: string | undefined
	recordIdentity?: string | undefined
}

function toBase64Url(str: string): string {
	const bytes = new TextEncoder().encode(str)
	let binary = ""
	for (const byte of bytes) binary = `${binary}${String.fromCharCode(byte)}`
	return Str.replace(/=+$/, "")(Str.replace(/\//g, "_")(Str.replace(/\+/g, "-")(btoa(binary))))
}

function fromBase64Url(token: string): string {
	const padded = Str.replace(/_/g, "/")(Str.replace(/-/g, "+")(token))
	const binary = atob(padded)
	const bytes = Uint8Array.from(binary, (char) => codeUnitAt(char, 0))
	return new TextDecoder().decode(bytes)
}

/** Encode a log's composite identity into a URL-safe token. */
export function encodeLogKey(log: EncodableLog): string {
	// Tuple form keeps the token compact; order is [ts, svc, traceId, spanId, recordIdentity?].
	const payload: typeof LogKeyTuple.Type = [
		log.exactTimestamp,
		log.serviceName,
		log.traceId ?? "",
		log.spanId ?? "",
		...(log.recordIdentity === undefined ? ([] as const) : ([log.recordIdentity] as const)),
	]
	return toBase64Url(encodeTuple(payload))
}

const LogKeyTuple = Schema.fromJsonString(
	Schema.Tuple([
		Schema.NonEmptyString,
		Schema.NonEmptyString,
		Schema.String,
		Schema.String,
		Schema.optionalKey(Schema.String),
	]),
)
const decodeTuple = Schema.decodeUnknownOption(LogKeyTuple)
const encodeTuple = Schema.encodeSync(LogKeyTuple)
const decodeBase64Url = Option.liftThrowable(fromBase64Url)

/** Decode a `$logId` token back into a LogKey, or `null` if it is malformed. */
export function decodeLogKey(token: string): LogKey | null {
	return Option.getOrNull(
		Option.map(
			Option.flatMap(decodeBase64Url(token), decodeTuple),
			([timestamp, serviceName, traceId, spanId, recordIdentity]): LogKey => ({
				timestamp,
				serviceName,
				traceId,
				spanId,
				recordIdentity,
			}),
		),
	)
}
