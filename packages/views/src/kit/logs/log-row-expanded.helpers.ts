import { Schema } from "effect"
import type { LogRecord } from "./log-row-view"

// Framework-free state, ids and helpers the Effect UI kit reads.

const encodePrettyJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

// An expanded log row: the full body on a
// severity-coloured edge, Details and JSON actions, then every attribute.

/** The log as the Raw panel and the JSON copy show it. */
export const buildLogJsonPayload = (log: LogRecord): string =>
	encodePrettyJson({
		timestamp: log.timestamp,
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
