import { Schema } from "effect"
import type { LogRecord } from "../../kit/logs/log-row-view"

export const encodePrettyJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

// Pure readings of a log for the sheet: its JSON payload and its tabs.

/** A log as its JSON reads, in the Raw tab and in an export. */
export const logPayload = (log: LogRecord) => ({
	// The stored value, nanoseconds kept.
	timestamp: log.exactTimestamp,
	severityText: log.severityText,
	severityNumber: log.severityNumber,
	serviceName: log.serviceName,
	body: log.body,
	traceId: log.traceId || undefined,
	spanId: log.spanId || undefined,
	scopeName: log.scopeName || undefined,
	scopeVersion: log.scopeVersion || undefined,
	logAttributes: log.logAttributes,
	resourceAttributes: log.resourceAttributes,
})

const encodePayload = (log: LogRecord): string => encodePrettyJson(logPayload(log))

const payloads = new WeakMap<LogRecord, string>()

// The log as the Raw tab's JSON, encoded once per log record: the sheet reads it on every render.
export const buildLogJsonPayload = (log: LogRecord): string => {
	const kept = payloads.get(log)
	if (kept !== undefined) return kept
	const payload = encodePayload(log)
	payloads.set(log, payload)
	return payload
}

/** The tabs a log gets, in order: Trace needs a trace, Infrastructure an app that can back it. */
export const tabValues = (log: LogRecord, hasInfra: boolean): ReadonlyArray<string> => [
	"attributes",
	...(log.traceId ? ["trace"] : []),
	"context",
	"raw",
	...(hasInfra ? ["infrastructure"] : []),
]

export const TAB_LABELS = new Map([
	["attributes", "Attributes"],
	["trace", "Trace"],
	["context", "Context"],
	["raw", "Raw"],
	["infrastructure", "Infrastructure"],
])
