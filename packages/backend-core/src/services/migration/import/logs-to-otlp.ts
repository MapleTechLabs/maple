import type { MigrationLogRecord } from "@maple/domain/migration/spec"
import { Array as Arr, Option, String as Str } from "effect"
import {
	byResource,
	type GatewayRequest,
	type ImportOrigin,
	keyValues,
	nanosOf,
	SCOPE,
	SOURCE_ID_ATTRIBUTE,
	toJson,
} from "./otlp"

const SEVERITY_NUMBERS = {
	trace: 1,
	debug: 5,
	info: 9,
	warn: 13,
	error: 17,
	fatal: 21,
} as const satisfies Record<NonNullable<MigrationLogRecord["severity"]>, number>

const toLogRecord = (record: MigrationLogRecord) => {
	const time = String(nanosOf(record.time))
	return {
		timeUnixNano: time,
		observedTimeUnixNano: time,
		...Option.match(Option.fromUndefinedOr(record.severity), {
			onNone: () => undefined,
			onSome: (severity) => ({
				severityNumber: SEVERITY_NUMBERS[severity],
				severityText: Str.toUpperCase(severity),
			}),
		}),
		body: { stringValue: record.body },
		attributes: keyValues({
			...record.attributes,
			[SOURCE_ID_ATTRIBUTE]: record.source_id,
		}),
		traceId: record.trace_id,
		spanId: record.span_id,
	}
}

export const logsToOtlp = (
	records: ReadonlyArray<MigrationLogRecord>,
	origin: ImportOrigin,
): GatewayRequest => ({
	path: "/v1/logs",
	contentType: "application/json",
	records: records.length,
	body: toJson({
		resourceLogs: Arr.map(byResource(records, origin), (group) => ({
			resource: group.resource,
			scopeLogs: [{ scope: SCOPE, logRecords: Arr.map(group.records, toLogRecord) }],
		})),
	}),
})
