// OTLP/JSON serializer for log records. Kept separate from `otlp-json.ts` so
// the eager bundle (which only exports traces) does not ship log serialization;
// the deferred chunk pulls this in alongside the logs pipeline.
import type { ReadableLogRecord } from "./logs"
import { anyValue, attributes, type Json, serializeEnvelope, type Serializer } from "./otlp-json"
import { hrTimeToNanosString } from "./time"

const logRecord = (log: ReadableLogRecord): Json => ({
	timeUnixNano: hrTimeToNanosString(log.hrTime),
	observedTimeUnixNano: hrTimeToNanosString(log.hrTimeObserved),
	severityNumber: log.severityNumber,
	severityText: log.severityText,
	body: anyValue(log.body),
	eventName: log.eventName,
	attributes: attributes(log.attributes),
	droppedAttributesCount: log.droppedAttributesCount,
	flags: log.spanContext?.traceFlags,
	traceId: log.spanContext?.traceId,
	spanId: log.spanContext?.spanId,
})

export const JsonLogsSerializer: Serializer<ReadableLogRecord> = {
	serializeRequest: (logs) =>
		serializeEnvelope(
			"resourceLogs",
			"scopeLogs",
			"logRecords",
			logs,
			(item) => item.instrumentationScope,
			logRecord,
		),
}
