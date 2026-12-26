// OTLP/HTTP JSON building blocks for telemetry Maple writes itself (CI runs, AWS builds and
// deployments), sent with `makeIngestSender`.
import { createHash } from "node:crypto"
import { Array as Arr, Record as Rec, String as Str } from "effect"

export const SPAN_KIND_INTERNAL = 1
export const SPAN_KIND_SERVER = 2
export const STATUS_UNSET = 0
export const STATUS_OK = 1
export const STATUS_ERROR = 2

export const SEVERITY_DEBUG = { severityNumber: 5, severityText: "DEBUG" }
export const SEVERITY_INFO = { severityNumber: 9, severityText: "INFO" }
export const SEVERITY_WARN = { severityNumber: 13, severityText: "WARN" }
export const SEVERITY_ERROR = { severityNumber: 17, severityText: "ERROR" }

type OtlpValue = { readonly stringValue: string } | { readonly intValue: string }

export interface OtlpKeyValue {
	readonly key: string
	readonly value: OtlpValue
}

export interface OtlpEvent {
	readonly name: string
	readonly timeUnixNano: string
	readonly attributes: ReadonlyArray<OtlpKeyValue>
}

export interface OtlpSpan {
	readonly traceId: string
	readonly spanId: string
	readonly parentSpanId: string
	readonly name: string
	readonly kind: number
	readonly startTimeUnixNano: string
	readonly endTimeUnixNano: string
	readonly attributes: ReadonlyArray<OtlpKeyValue>
	readonly status: { readonly code: number; readonly message: string }
	readonly events?: ReadonlyArray<OtlpEvent>
	readonly links?: ReadonlyArray<{ readonly traceId: string; readonly spanId: string }>
}

export interface OtlpTracesPayload {
	readonly resourceSpans: ReadonlyArray<{
		readonly resource: { readonly attributes: ReadonlyArray<OtlpKeyValue> }
		readonly scopeSpans: ReadonlyArray<{
			readonly scope: { readonly name: string }
			readonly spans: ReadonlyArray<OtlpSpan>
		}>
	}>
}

export interface OtlpLogRecord {
	readonly timeUnixNano: string
	readonly severityNumber: number
	readonly severityText: string
	readonly body: { readonly stringValue: string }
	readonly attributes: ReadonlyArray<OtlpKeyValue>
	/** Absent on a record that belongs to no trace. */
	readonly traceId?: string
	readonly spanId?: string
}

export interface OtlpLogsPayload {
	readonly resourceLogs: ReadonlyArray<{
		readonly resource: { readonly attributes: ReadonlyArray<OtlpKeyValue> }
		readonly scopeLogs: ReadonlyArray<{
			readonly scope: { readonly name: string }
			readonly logRecords: ReadonlyArray<OtlpLogRecord>
		}>
	}>
}

/** Ids derived from the provider's own ids, so a redelivered event lands on the same spans. */
export const hashHex = (input: string, length: number) =>
	Str.slice(0, length)(createHash("sha256").update(input).digest("hex"))

/** ms → unix-nanosecond string; six zeros keep it exact past 2^53. */
export const unixNano = (ms: number) => `${Math.trunc(ms)}000000`

/** Attributes without the entries that are missing or empty. */
export const attrs = (entries: Record<string, string | number | null | undefined>): OtlpKeyValue[] =>
	Arr.flatMap(Rec.toEntries(entries), ([key, value]) => {
		if (value === null || value === undefined || value === "") return []
		return [
			{
				key,
				value:
					typeof value === "number"
						? { intValue: String(Math.trunc(value)) }
						: { stringValue: value },
			},
		]
	})

export const truncate = (value: string, length: number) =>
	value.length > length ? `${Str.slice(0, length)(value)}...` : value

const MAX_LINE_CHARS = 8_000
// oxlint-disable-next-line no-control-regex -- ANSI color codes are control characters by definition.
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[A-Za-z]/g

/** A line of a build's log as kept: no ANSI colors, no trailing space. */
export const plainLogLine = (line: string) => Str.trimEnd(Str.replace(ANSI_ESCAPE, "")(line))
export const clipLogLine = (line: string) => truncate(line, MAX_LINE_CHARS)
