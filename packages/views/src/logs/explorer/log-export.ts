import { Array as Arr, HashSet, Option, Order, Record as Rec, Schema, String as Str } from "effect"
import type { LogRecord } from "../../kit/logs/log-row-view"
import { encodePrettyJson, logPayload } from "../log-sheet/derive"

// The stream's export: the rows already loaded, as a file. No read of its own, so it holds
// what the reader sees and nothing past the last loaded page.

export const LogExportFormat = Schema.Literals(["csv", "json"])
export type LogExportFormat = typeof LogExportFormat.Type

export const decodeLogExportFormat = Schema.decodeUnknownOption(LogExportFormat)

const FIXED_COLUMNS = [
	"timestamp",
	"severity",
	"severity_number",
	"service",
	"scope_name",
	"scope_version",
	"trace_id",
	"span_id",
	"body",
]

/**
 * A cell a spreadsheet would run as a formula (`=`, `+`, `-`, `@` first) gets a leading quote:
 * log bodies and attributes are written by whoever sends the logs. The JSON export stays verbatim.
 */
const inert = (value: string): string => (/^[=+\-@\t\r]/.test(value) ? `'${value}` : value)

const csvCell = (value: string): string => {
	const safe = inert(value)
	return /[",\r\n]/.test(safe) ? `"${Str.replaceAll('"', '""')(safe)}"` : safe
}

// A set, not a pairwise dedupe: rows that share no key would cost a comparison per pair of keys.
const keysOf = (logs: ReadonlyArray<LogRecord>, map: "logAttributes" | "resourceAttributes") =>
	Arr.sort(HashSet.fromIterable(Arr.flatMap(logs, (log) => Rec.keys(log[map]))), Order.String)

const csvLine = (cells: ReadonlyArray<string>): string => Arr.join(Arr.map(cells, csvCell), ",")

// An own-property read: a key such as `constructor` must not find the object prototype's.
const ownValue = (attributes: Readonly<Record<string, string>>, key: string): string =>
	Option.getOrElse(Rec.get(attributes, key), () => "")

/** One row per log: the fixed columns, then a column per attribute key any loaded row carries. */
export const logsToCsv = (logs: ReadonlyArray<LogRecord>): string => {
	const attributeKeys = keysOf(logs, "logAttributes")
	const resourceKeys = keysOf(logs, "resourceAttributes")
	const header = [
		...FIXED_COLUMNS,
		...Arr.map(attributeKeys, (key) => `attr.${key}`),
		...Arr.map(resourceKeys, (key) => `resource.${key}`),
	]
	// Each log becomes its line at once: holding every cell of every row first costs rows x keys
	// strings, which rows that share few keys make far larger than the file.
	const lines = Arr.map(logs, (log) =>
		csvLine([
			log.exactTimestamp,
			log.severityText,
			String(log.severityNumber),
			log.serviceName,
			log.scopeName ?? "",
			log.scopeVersion ?? "",
			log.traceId ?? "",
			log.spanId ?? "",
			log.body,
			...Arr.map(attributeKeys, (key) => ownValue(log.logAttributes, key)),
			...Arr.map(resourceKeys, (key) => ownValue(log.resourceAttributes, key)),
		]),
	)
	return `${Arr.join([csvLine(header), ...lines], "\r\n")}\r\n`
}

/** The logs as the sheet's Raw tab writes each one, in one array. */
export const logsToJson = (logs: ReadonlyArray<LogRecord>): string =>
	encodePrettyJson(Arr.map(logs, logPayload))

const FILES = {
	csv: { type: "text/csv", contents: logsToCsv },
	json: { type: "application/json", contents: logsToJson },
} as const

/** The file a pick saves; `stamp` (an ISO instant) names it. */
export const logExportFile = (format: LogExportFormat, logs: ReadonlyArray<LogRecord>, stamp: string) => ({
	name: `maple-logs-${Str.replaceAll(":", "-")(stamp)}.${format}`,
	contents: FILES[format].contents(logs),
	type: FILES[format].type,
})
