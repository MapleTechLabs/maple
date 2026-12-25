// The migration spec, version 1: the neutral records any tool's history and issues are written in
// before Maple imports them. Maple's own adapters and an adapter an agent writes for a tool we don't
// know use the same records and pass the same checks. Published as JSON Schema on maple.dev.
//
// A file is gzipped JSON lines: one record per line, one signal, one UTC day. Records are wire types
// only (strings, numbers, booleans), so the published schema and this decoder never disagree.

import { Array as Arr, DateTime, Number as Num, Option, Record as Rec, Schema, String as Str } from "effect"
import {
	MIGRATION_DAY_MS,
	MIGRATION_ISSUES_MAX,
	MIGRATION_OLDEST_DAY,
	type MigrationFileSignal,
} from "./model"

export const MIGRATION_SPEC_VERSION = 1

/** Per uploaded file. The runner splits a day into as many parts as it needs. */
export const MIGRATION_FILE_LIMITS = {
	compressedBytes: Num.multiply(Num.multiply(8, 1024), 1024),
	decompressedBytes: Num.multiply(Num.multiply(64, 1024), 1024),
	records: 50_000,
	/** One record as JSON, without its newline. */
	lineBytes: Num.multiply(1024, 1024),
	/** Keys of one record, with the ones inside `attributes`, `resource` and `properties`. */
	recordKeys: 1000,
	partsPerDay: 10_000,
} as const

/** Bad lines named in one answer. Enough to see the pattern, short enough to read. */
export const MIGRATION_FILE_ERRORS_MAX = 20

const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))
// Patterns carry the `u` flag: without it they are left out of the published schema.
const ISO_TIME =
	/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,9})?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/u
/** February 30 would become March 2. */
const isDay = (day: string) =>
	Option.exists(DateTime.make(day), (at) => DateTime.formatIsoDateUtc(at) === day)
const Time = Schema.String.check(
	// Silent about text the pattern below refuses, so a line gets one answer.
	Schema.makeFilter((value: string) => !ISO_TIME.test(value) || isDay(Str.slice(0, 10)(value)), {
		expected: "a day that exists",
	}),
	Schema.isPattern(ISO_TIME, {
		expected: "an ISO 8601 time with a time zone, like 2026-12-22T14:03:07.123Z",
	}),
).annotate({
	description: "ISO 8601 with a time zone, up to nanoseconds.",
	examples: ["2026-12-22T14:03:07.123Z"],
})
const Service = Name.annotate({
	description:
		"The `service.name` this service sends to Maple under. Use the new name when it differs from the old tool's.",
	examples: ["checkout-api"],
})
const Environment = Schema.optionalKey(
	Name.annotate({ description: "The deployment environment.", examples: ["production"] }),
)
const AttributeValue = Schema.Union([
	Schema.String,
	Schema.Finite,
	Schema.Boolean,
	Schema.Array(Schema.String),
])
const Attributes = Schema.optionalKey(
	Schema.Record(Schema.String, AttributeValue).annotate({
		description:
			"Everything else worth keeping, by OpenTelemetry name where there is one (`http.route`, `user.id`).",
	}),
)
const Resource = Schema.optionalKey(
	Schema.Record(Schema.String, AttributeValue).annotate({
		description: "What describes the process rather than this record: `host.name`, `service.version`.",
	}),
)
const TraceIdHex = Schema.String.check(
	Schema.isPattern(/^[0-9a-f]{32}$/u, { expected: "32 lowercase hex characters" }),
).annotate({
	description: "32 lowercase hex characters. Pad shorter ids with zeros on the left.",
})
const SpanIdHex = Schema.String.check(
	Schema.isPattern(/^[0-9a-f]{16}$/u, { expected: "16 lowercase hex characters" }),
).annotate({
	description: "16 lowercase hex characters.",
})
const SourceId = Schema.optionalKey(
	Name.annotate({ description: "The record's id in the old tool, to find it there again." }),
)

export const MigrationLogRecord = Schema.Struct({
	type: Schema.Literal("log"),
	time: Time,
	service: Service,
	environment: Environment,
	severity: Schema.optionalKey(Schema.Literals(["trace", "debug", "info", "warn", "error", "fatal"])),
	body: Schema.String.check(Schema.isMaxLength(256_000)),
	trace_id: Schema.optionalKey(TraceIdHex),
	span_id: Schema.optionalKey(SpanIdHex),
	attributes: Attributes,
	resource: Resource,
	source_id: SourceId,
}).annotate({ identifier: "MigrationLogRecord", description: "One log line." })
export type MigrationLogRecord = typeof MigrationLogRecord.Type

export const MigrationSpanRecord = Schema.Struct({
	type: Schema.Literal("span"),
	trace_id: TraceIdHex,
	span_id: SpanIdHex,
	parent_span_id: Schema.optionalKey(SpanIdHex),
	name: Name,
	kind: Schema.optionalKey(Schema.Literals(["internal", "server", "client", "producer", "consumer"])),
	service: Service,
	environment: Environment,
	time: Time.annotate({ description: "When the span started." }),
	duration_ms: Schema.Finite.check(
		Schema.isGreaterThanOrEqualTo(0),
		Schema.isLessThanOrEqualTo(Num.multiply(MIGRATION_OLDEST_DAY, MIGRATION_DAY_MS)),
	).annotate({ description: `In milliseconds, at most ${MIGRATION_OLDEST_DAY} days.` }),
	status: Schema.optionalKey(Schema.Literals(["ok", "error"])),
	status_message: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(10_000))),
	attributes: Attributes,
	resource: Resource,
	exception: Schema.optionalKey(
		Schema.Struct({
			type: Name,
			message: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(10_000))),
			stack: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64_000))),
		}).annotate({ description: "The error the span ended with." }),
	),
}).annotate({ identifier: "MigrationSpanRecord", description: "One span of a trace." })
export type MigrationSpanRecord = typeof MigrationSpanRecord.Type

export const MigrationMetricRecord = Schema.Struct({
	type: Schema.Literal("metric"),
	time: Time,
	service: Service,
	environment: Environment,
	name: Name,
	kind: Schema.Literals(["gauge", "counter"]).annotate({
		description:
			"`gauge`: the value at that time. `counter`: how much was added since the previous point. Write a percentile as a gauge with its own name (`http.server.duration.p95`).",
	}),
	value: Schema.Finite,
	unit: Schema.optionalKey(Name.annotate({ description: "A UCUM unit.", examples: ["ms", "By", "1"] })),
	attributes: Attributes,
	resource: Resource,
}).annotate({ identifier: "MigrationMetricRecord", description: "One point of one metric series." })
export type MigrationMetricRecord = typeof MigrationMetricRecord.Type

export const MigrationEventRecord = Schema.Struct({
	type: Schema.Literal("event"),
	time: Time,
	name: Name.annotate({
		description:
			"The event's name. A page view is `$pageview` with `url` set and becomes a page view in Maple. A mobile screen view is `$screen`. `$identify` and `$groupidentify` are taken too. Any other name starting with `$` is not imported: rename the event to keep it. Maple takes events of the last 30 days.",
	}),
	user_id: Schema.optionalKey(Name),
	anonymous_id: Schema.optionalKey(Name),
	session_id: Schema.optionalKey(Name),
	service: Schema.optionalKey(Service),
	environment: Environment,
	url: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
	properties: Schema.optionalKey(Schema.Record(Schema.String, AttributeValue)),
	source_id: SourceId,
}).annotate({ identifier: "MigrationEventRecord", description: "One product event." })
export type MigrationEventRecord = typeof MigrationEventRecord.Type

export const MigrationIssueRecord = Schema.Struct({
	type: Schema.Literal("issue"),
	source_id: Name.annotate({ description: "The issue's id in the old tool. Sending it again updates it." }),
	url: Schema.optionalKey(
		Schema.String.check(
			Schema.isPattern(/^https?:\/\//u, { expected: "an http or https URL" }),
			Schema.isMaxLength(2000),
		),
	),
	title: Name,
	service: Service,
	environment: Environment,
	status: Schema.Literals(["open", "resolved", "ignored"]),
	resolved_at: Schema.optionalKey(Time),
	ignored_until: Schema.optionalKey(Time),
	level: Schema.optionalKey(Schema.Literals(["fatal", "error", "warning", "info"])),
	assignee_email: Schema.optionalKey(
		Schema.String.check(Schema.isMaxLength(320)).annotate({
			description: "Matched to a member of the Maple organization.",
		}),
	),
	first_seen: Time,
	last_seen: Time,
	count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	exception: Schema.Struct({
		type: Name,
		message: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(10_000))),
		stack: Schema.optionalKey(
			Schema.String.check(Schema.isMaxLength(64_000)).annotate({
				description:
					"The stack trace as the language prints it, so new errors find this issue instead of opening a second one.",
			}),
		),
	}),
	comments: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				time: Time,
				author: Schema.optionalKey(Name),
				body: Schema.String.check(Schema.isMaxLength(10_000)),
			}),
		).check(Schema.isMaxLength(200)),
	),
}).annotate({ identifier: "MigrationIssueRecord", description: "One error issue with its state." })
export type MigrationIssueRecord = typeof MigrationIssueRecord.Type

/** The one record each kind of file holds. */
export const MIGRATION_RECORDS = {
	logs: MigrationLogRecord,
	traces: MigrationSpanRecord,
	metrics: MigrationMetricRecord,
	events: MigrationEventRecord,
	issues: MigrationIssueRecord,
} as const satisfies Record<MigrationFileSignal, Schema.Top>

const toDocument = (signal: string, schema: Schema.Top) => {
	const document = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" })
	return {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		$id: `urn:maple:migration:${signal}:v${MIGRATION_SPEC_VERSION}`,
		...document.schema,
		...(Arr.length(Rec.keys(document.definitions)) > 0 ? { $defs: document.definitions } : undefined),
	}
}

/** What maple.dev publishes for scripts to check themselves against. */
export const migrationSpecDocument = () => ({
	version: MIGRATION_SPEC_VERSION,
	file: {
		format: "gzipped JSON lines, one record per line, one signal and one UTC day per file",
		max_compressed_bytes: MIGRATION_FILE_LIMITS.compressedBytes,
		max_decompressed_bytes: MIGRATION_FILE_LIMITS.decompressedBytes,
		max_records: MIGRATION_FILE_LIMITS.records,
		max_line_bytes: MIGRATION_FILE_LIMITS.lineBytes,
		max_record_keys: MIGRATION_FILE_LIMITS.recordKeys,
	},
	migration: {
		/** The ones seen last are the ones to send. */
		max_issues: MIGRATION_ISSUES_MAX,
		max_days_back: MIGRATION_OLDEST_DAY,
	},
	records: Rec.map(MIGRATION_RECORDS, (schema: Schema.Top, signal) => toDocument(signal, schema)),
})
