// Warehouse rows -> the observability view models.
//
// The `Number(...)` / `String(...)` wrappers that used to be on every field
// here were a second, untyped parse layer: rows now decode through the compiled
// query's row schema, which is where a quoted `UInt64` becomes a number and a
// missing column becomes an error. Coercing again downstream only hid which
// layer was responsible.

import { Number as Num, Option, Schema, String as Str } from "effect"
import { SpanId, TraceId } from "@maple/primitives"
import type { ListLogsRow, ListTracesRow, ErrorsByTypeRow } from "../ch/pipe-rows"
import type { SpanResult, LogEntry, ErrorSummary } from "./types"
import { warehouseDateTimeToIso } from "../datetime"
import { parseProjectedAttributes } from "@maple/query-client"

const decodeTraceId = Schema.decodeUnknownOption(TraceId)
const decodeSpanId = Schema.decodeUnknownOption(SpanId)

/**
 * A `list_traces` row as a span result. The status is the stored one (Title
 * case `Ok`/`Error`/`Unset`), matching the span-level, slow-trace and
 * inspect-trace paths. Resource attributes are not read on this path.
 * Returns `None` when `traceId` is empty or malformed rather than throwing a
 * synchronous defect.
 */
export const toSpanResult = (t: ListTracesRow): Option.Option<SpanResult> =>
	Option.map(decodeTraceId(Str.trim(t.traceId)), (traceId): SpanResult => ({
		traceId,
		spanId: Option.getOrNull(decodeSpanId(Str.trim(t.rootSpanId))),
		spanName: t.rootSpanName,
		serviceName: t.services[0] ?? "",
		durationMs: Num.divideUnsafe(t.durationMicros, 1000),
		statusCode: t.rootSpanStatusCode || (t.hasError !== 0 ? "Error" : "Unset"),
		statusMessage: t.rootSpanStatusMessage,
		attributes: parseProjectedAttributes(t.rootSpanAttributes),
		resourceAttributes: {
			...(t.rootDeploymentEnv ? { "deployment.environment": t.rootDeploymentEnv } : undefined),
			...(t.rootServiceVersion ? { "service.version": t.rootServiceVersion } : undefined),
		},
		timestamp: t.startTime,
	}))

export const toLogEntry = (l: ListLogsRow): LogEntry => ({
	timestamp: l.timestamp,
	severityText: l.severityText || "INFO",
	serviceName: l.serviceName,
	body: l.body,
	traceId: l.traceId,
	spanId: l.spanId,
})

export const toErrorSummary = (e: ErrorsByTypeRow): ErrorSummary => ({
	fingerprintHash: e.fingerprintHash,
	label: e.errorLabel,
	sampleMessage: e.sampleMessage ?? "",
	count: e.count,
	affectedServicesCount: e.affectedServicesCount,
	lastSeen: warehouseDateTimeToIso(e.lastSeen),
})
