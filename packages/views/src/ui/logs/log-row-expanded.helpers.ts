import { Schema } from "effect"
import type { LogRecord } from "./log-row-view"

// The framework-free part of `./log-row-expanded`: what Effect UI code takes from it.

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
		logAttributes: log.logAttributes,
		resourceAttributes: log.resourceAttributes,
	})
