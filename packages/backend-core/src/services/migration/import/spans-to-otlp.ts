import type { MigrationSpanRecord } from "@maple/domain/migration/spec"
import { Array as Arr, BigInt as Big } from "effect"
import {
	byResource,
	type GatewayRequest,
	type ImportOrigin,
	keyValues,
	nanosFromMillis,
	nanosOf,
	SCOPE,
	toJson,
} from "./otlp"

const KINDS = {
	internal: 1,
	server: 2,
	client: 3,
	producer: 4,
	consumer: 5,
} as const satisfies Record<NonNullable<MigrationSpanRecord["kind"]>, number>

const STATUS_CODES = { unset: 0, ok: 1, error: 2 } as const

/** The error the span ended with, as OpenTelemetry records it: an event on the span. */
const exceptionEvent = (exception: NonNullable<MigrationSpanRecord["exception"]>, endNanos: string) => ({
	timeUnixNano: endNanos,
	name: "exception",
	attributes: keyValues({
		"exception.type": exception.type,
		"exception.message": exception.message,
		"exception.stacktrace": exception.stack,
	}),
})

const toSpan = (record: MigrationSpanRecord) => {
	const start = nanosOf(record.time)
	const end = String(Big.sum(start, nanosFromMillis(record.duration_ms)))
	// A span that ended with an error failed, also when the old tool kept no status.
	const status = record.status ?? (record.exception === undefined ? "unset" : "error")
	const message = record.status_message ?? (status === "error" ? record.exception?.message : undefined)
	return {
		traceId: record.trace_id,
		spanId: record.span_id,
		parentSpanId: record.parent_span_id,
		name: record.name,
		kind: KINDS[record.kind ?? "internal"],
		startTimeUnixNano: String(start),
		endTimeUnixNano: end,
		attributes: keyValues(record.attributes ?? {}),
		events: Arr.map(Arr.fromNullishOr(record.exception), (exception) => exceptionEvent(exception, end)),
		status: { code: STATUS_CODES[status], message },
	}
}

export const spansToOtlp = (
	records: ReadonlyArray<MigrationSpanRecord>,
	origin: ImportOrigin,
): GatewayRequest => ({
	path: "/v1/traces",
	contentType: "application/json",
	records: records.length,
	body: toJson({
		resourceSpans: Arr.map(byResource(records, origin), (group) => ({
			resource: group.resource,
			scopeSpans: [{ scope: SCOPE, spans: Arr.map(group.records, toSpan) }],
		})),
	}),
})
