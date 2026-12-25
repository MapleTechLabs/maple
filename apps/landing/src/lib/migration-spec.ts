/**
 * `/migrate/spec.md`: the written page (`skills/maple-migrate/spec.md`) with the parts that follow from
 * the code filled in: one table and one example per record, and the limits.
 */
import {
	type MigrationEventRecord,
	type MigrationIssueRecord,
	type MigrationLogRecord,
	type MigrationMetricRecord,
	type MigrationSpanRecord,
	migrationSpecDocument,
} from "@maple/domain/migration/spec"
import type { MigrationFileSignal } from "@maple/domain/migration/model"
import { Array as Arr, Number as Num, Option, Record as Rec, Schema, String as Str } from "effect"
import page from "../../../../skills/maple-migrate/spec.md?raw"
import { blocks, table } from "./page-markdown"

/** One record of each kind, as an adapter hands it out. */
export const MIGRATION_EXAMPLES = {
	logs: {
		type: "log",
		time: "2026-12-01T14:03:07.123Z",
		service: "checkout-api",
		environment: "production",
		severity: "error",
		body: "Card declined for order 8231",
		trace_id: "da6caabcd90e45fdb81f6655824a5f88",
		span_id: "83db1ad17e67dfe7",
		attributes: { "order.id": 8231, "payment.provider": "stripe" },
		resource: { "service.version": "1.4.0", "host.name": "ip-10-0-3-7" },
		source_id: "AZDx81",
	} satisfies MigrationLogRecord,
	traces: {
		type: "span",
		trace_id: "da6caabcd90e45fdb81f6655824a5f88",
		span_id: "83db1ad17e67dfe7",
		parent_span_id: "0f1e2d3c4b5a6978",
		name: "POST /orders",
		kind: "server",
		service: "checkout-api",
		environment: "production",
		time: "2026-12-01T14:03:06.901Z",
		duration_ms: 231.4,
		status: "error",
		attributes: {
			"http.request.method": "POST",
			"http.route": "/orders",
			"http.response.status_code": 500,
		},
		exception: {
			type: "TypeError",
			message: "Cannot read properties of undefined (reading 'id')",
			stack: "TypeError: Cannot read properties of undefined (reading 'id')\n    at createOrder (/app/orders.js:42:18)",
		},
	} satisfies MigrationSpanRecord,
	metrics: {
		type: "metric",
		time: "2026-12-01T14:03:00Z",
		service: "checkout-api",
		environment: "production",
		name: "http.server.duration.p95",
		kind: "gauge",
		value: 182.5,
		unit: "ms",
		attributes: { "http.route": "/orders" },
	} satisfies MigrationMetricRecord,
	events: {
		type: "event",
		time: "2026-12-01T14:03:07.123Z",
		name: "order_placed",
		user_id: "user_550747",
		anonymous_id: "0190b2c4-6a1e-7d02",
		session_id: "0190b2c4-77f0-7a11",
		environment: "production",
		url: "https://shop.example/checkout",
		properties: { total: 49.9, currency: "EUR", is_first_order: true },
		source_id: "0190b2c4-7a3d",
	} satisfies MigrationEventRecord,
	issues: {
		type: "issue",
		source_id: "4512",
		url: "https://errors.example/issues/4512",
		title: "TypeError: Cannot read properties of undefined (reading 'id')",
		service: "checkout-api",
		environment: "production",
		status: "open",
		level: "error",
		assignee_email: "jane@shop.example",
		first_seen: "2026-11-06T21:19:55Z",
		last_seen: "2026-12-06T21:19:55Z",
		count: 150,
		exception: {
			type: "TypeError",
			message: "Cannot read properties of undefined (reading 'id')",
			stack: "TypeError: Cannot read properties of undefined (reading 'id')\n    at createOrder (/app/orders.js:42:18)",
		},
		comments: [{ time: "2026-12-05T10:00:00Z", author: "Jane Doe", body: "Only happens for guests." }],
	} satisfies MigrationIssueRecord,
} as const satisfies Record<MigrationFileSignal, unknown>

const TITLES = {
	logs: "One log line",
	traces: "One span",
	metrics: "One point of one series",
	events: "One product event",
	issues: "One error issue with its state",
} as const satisfies Record<MigrationFileSignal, string>

/** The part of JSON Schema the records use. */
interface Field {
	readonly type?: string
	readonly enum?: ReadonlyArray<string>
	readonly description?: string
	readonly maxLength?: number
	readonly maxItems?: number
	readonly properties?: { readonly [name: string]: Field }
	readonly required?: ReadonlyArray<string>
	readonly items?: Field
}
const Field = Schema.Struct({
	type: Schema.optionalKey(Schema.String),
	enum: Schema.optionalKey(Schema.Array(Schema.String)),
	description: Schema.optionalKey(Schema.String),
	maxLength: Schema.optionalKey(Schema.Number),
	maxItems: Schema.optionalKey(Schema.Number),
	properties: Schema.optionalKey(
		Schema.Record(
			Schema.String,
			Schema.suspend((): Schema.Codec<Field> => Field),
		),
	),
	required: Schema.optionalKey(Schema.Array(Schema.String)),
	items: Schema.optionalKey(Schema.suspend((): Schema.Codec<Field> => Field)),
})
const Definitions = Schema.Struct({ $defs: Schema.Record(Schema.String, Field) })

const typeOf = (field: Field): string => {
	if (field.enum !== undefined) {
		return Arr.join(
			Arr.map(field.enum, (value) => `\`"${value}"\``),
			", ",
		)
	}
	if (field.items !== undefined) {
		const most = field.maxItems === undefined ? "" : `up to ${field.maxItems}: `
		return `list of ${most}${typeOf(field.items)}`
	}
	if (field.properties !== undefined) {
		const names = Arr.map(Rec.toEntries(field.properties), ([name, inner]) => {
			const needed = Arr.contains(field.required ?? [], name) ? "" : "optional, "
			return `\`${name}\` (${needed}${typeOf(inner)})`
		})
		return `object with ${Arr.join(names, ", ")}`
	}
	if (field.type === "object") return "flat object: string, number, boolean or list of strings"
	return field.maxLength === undefined
		? (field.type ?? "")
		: `${field.type}, up to ${field.maxLength} characters`
}

const recordTable = (record: Field): string =>
	table(
		["Field", "Needed", "Value", "Notes"],
		Arr.map(Rec.toEntries(record.properties ?? {}), ([name, field]) => [
			`\`${name}\``,
			Arr.contains(record.required ?? [], name) ? "yes" : "",
			typeOf(field),
			field.description ?? "",
		]),
	)

const encodePretty = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

const records = (): string => {
	const spec = migrationSpecDocument()
	return blocks(
		...Arr.map(Rec.keys(MIGRATION_EXAMPLES), (signal) =>
			blocks(
				`### \`${signal}\`: ${TITLES[signal]}`,
				...Arr.map(
					Rec.values(Schema.decodeUnknownSync(Definitions)(spec.records[signal]).$defs),
					recordTable,
				),
				`\`\`\`json\n${encodePretty(MIGRATION_EXAMPLES[signal])}\n\`\`\``,
			),
		),
	)
}

const mebibytes = (bytes: number) => `${Num.divideUnsafe(Num.divideUnsafe(bytes, 1024), 1024)} MiB`
const { file, migration } = migrationSpecDocument()
const limits = `A file holds at most ${file.max_records} records, ${mebibytes(file.max_decompressed_bytes)}, ${mebibytes(file.max_compressed_bytes)} packed, of one signal and one UTC day. One record has at most ${mebibytes(file.max_line_bytes)} as JSON and ${file.max_record_keys} keys. A day is at most ${migration.max_days_back} days old.`

export const migrationSpecMarkdown = (): string =>
	Arr.reduce(
		Rec.toEntries({ records: records(), limits, issues: `${migration.max_issues} issues` }),
		page,
		(text, [name, part]) => {
			const marker = `{{${name}}}`
			return Option.match(Str.indexOf(marker)(text), {
				onNone: () => text,
				onSome: () => Arr.join(Str.split(text, marker), part),
			})
		},
	)
