// Checks an uploaded file record by record before it is stored. The answers go to an agent that
// fixes its adapter from them, so each names the line, the field and what to do.

import type { MigrationFileSignal } from "@maple/domain/migration/model"
import { utcDayOf } from "@maple/domain/migration/history-range"
import {
	MIGRATION_FILE_ERRORS_MAX,
	MIGRATION_FILE_LIMITS,
	MIGRATION_RECORDS,
	type MigrationEventRecord,
	type MigrationIssueRecord,
	type MigrationLogRecord,
	type MigrationMetricRecord,
	type MigrationSpanRecord,
} from "@maple/domain/migration/spec"
import {
	Array as Arr,
	DateTime,
	Effect,
	Number as Num,
	Predicate,
	Result,
	Record as Rec,
	Schema,
	SchemaIssue,
	Stream,
	String as Str,
} from "effect"
import { migrationFileLines, type MigrationFileLine } from "./file-lines"

export type MigrationRecord =
	| MigrationLogRecord
	| MigrationSpanRecord
	| MigrationMetricRecord
	| MigrationEventRecord
	| MigrationIssueRecord

export interface MigrationFileError {
	readonly line: number
	/** Null when the line as a whole is wrong. */
	readonly field: string | null
	readonly problem: string
}

export interface MigrationFileCheck {
	readonly records: number
	readonly bytes: number
	/** Wrong lines. At `WRONG_LINES_MAX` the rest of the file was not read. */
	readonly errorCount: number
	/** The first ones. */
	readonly errors: ReadonlyArray<MigrationFileError>
}

/** An adapter that gets this many lines wrong gets the rest wrong too: no need to read on. */
export const WRONG_LINES_MAX = 200

const RECORD_WORDS = {
	logs: "a log record",
	traces: "a span record",
	metrics: "a metric record",
	events: "an event record",
	issues: "an issue record",
} as const satisfies Record<MigrationFileSignal, string>

const parseJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))
const decodeOptions = { errors: "all", onExcessProperty: "error" } as const
const decoders = {
	logs: Schema.decodeUnknownResult(MIGRATION_RECORDS.logs, decodeOptions),
	traces: Schema.decodeUnknownResult(MIGRATION_RECORDS.traces, decodeOptions),
	metrics: Schema.decodeUnknownResult(MIGRATION_RECORDS.metrics, decodeOptions),
	events: Schema.decodeUnknownResult(MIGRATION_RECORDS.events, decodeOptions),
	issues: Schema.decodeUnknownResult(MIGRATION_RECORDS.issues, decodeOptions),
} satisfies Record<MigrationFileSignal, unknown>
const issuesOf = SchemaIssue.makeFormatterStandardSchemaV1()

type Problem = Omit<MigrationFileError, "line">

const EXCESS = "Expected no excess property"
const MISSING = "Missing key"

const problemOf = (signal: MigrationFileSignal, field: string | null, message: string): string => {
	if (field === null) return `Not ${RECORD_WORDS[signal]}: a line holds one JSON object.`
	if (Str.startsWith(EXCESS)(message)) {
		const place = signal === "events" ? "properties" : "attributes"
		return signal === "issues"
			? "Not a field of an issue record. Leave it out."
			: `Not a field of ${RECORD_WORDS[signal]}. Put it in \`${place}\`, or leave it out.`
	}
	return Str.startsWith(MISSING)(message) ? "Missing." : `${message}.`
}

/** With the keys one level down: attributes hold no objects. */
const keyCount = (value: unknown): number =>
	Predicate.isObject(value)
		? Num.sum(
				Rec.size(value),
				Num.sumAll(
					Arr.map(Rec.values(value), (inner) => (Predicate.isObject(inner) ? Rec.size(inner) : 0)),
				),
			)
		: 0

/** One line of a file as its record, or what is wrong with it. */
export const decodeMigrationLine = (
	signal: MigrationFileSignal,
	text: string,
): Result.Result<MigrationRecord, ReadonlyArray<Problem>> => {
	const parsed = parseJson(text)
	if (Result.isFailure(parsed)) return Result.fail([{ field: null, problem: "Not valid JSON." }])
	if (keyCount(parsed.success) > MIGRATION_FILE_LIMITS.recordKeys) {
		return Result.fail([
			{
				field: null,
				problem: `More than ${MIGRATION_FILE_LIMITS.recordKeys} keys. Keep the ones somebody looks for.`,
			},
		])
	}
	const decoded: Result.Result<MigrationRecord, Schema.SchemaError> = decoders[signal](parsed.success)
	return Result.mapError(decoded, (error) =>
		Arr.map(issuesOf(error.issue).issues, (issue) => {
			const path = Arr.map(issue.path ?? [], (key) => String(typeof key === "object" ? key.key : key))
			const field = path.length === 0 ? null : Arr.join(path, ".")
			return { field, problem: problemOf(signal, field, issue.message) }
		}),
	)
}

const isWithinDay = (time: string, day: string) =>
	Str.endsWith("Z")(time)
		? Str.startsWith(day)(time)
		: utcDayOf(DateTime.toEpochMillis(DateTime.makeUnsafe(time))) === day

/** What the schema can't say. */
const recordProblems = (record: MigrationRecord, day: string): ReadonlyArray<Problem> => {
	if (record.type === "issue") return []
	const problems: Array<Problem> = isWithinDay(record.time, day)
		? []
		: [{ field: "time", problem: `Not within ${day} UTC.` }]
	if (record.type === "event" && record.name === "$pageview" && record.url === undefined) {
		problems.push({ field: "url", problem: "Missing. A page view needs the page's URL." })
	}
	if (record.type === "metric" && record.kind === "counter" && record.value < 0) {
		problems.push({
			field: "value",
			problem:
				"A counter can't be negative: write how much was added since the previous point, or use a gauge.",
		})
	}
	return problems
}

/** Checks every line, up to the wrong ones it takes to see that the adapter is wrong. Fails only when the file can't be read at all. */
export const checkMigrationFile = Effect.fn("MigrationFiles.check")(function* (
	compressed: Uint8Array,
	file: {
		readonly signal: MigrationFileSignal
		readonly day: string
	},
) {
	const errors: Array<MigrationFileError> = []
	let errorCount = 0
	let records = 0
	let bytes = 0

	const report = (line: number, problems: ReadonlyArray<Problem>) => {
		if (problems.length === 0) return
		errorCount = Num.increment(errorCount)
		const room = Num.subtract(MIGRATION_FILE_ERRORS_MAX, errors.length)
		Arr.forEach(Arr.take(problems, room), (problem) => errors.push({ line, ...problem }))
	}

	const checkLine = ({ line, text }: MigrationFileLine) => {
		records = Num.increment(records)
		if (text === null) {
			return report(line, [
				{
					field: null,
					problem: `Longer than ${Num.divideUnsafe(MIGRATION_FILE_LIMITS.lineBytes, 1_048_576)} MiB, or not UTF-8.`,
				},
			])
		}
		const decoded = decodeMigrationLine(file.signal, text)
		report(line, Result.isFailure(decoded) ? decoded.failure : recordProblems(decoded.success, file.day))
	}

	yield* migrationFileLines(compressed).pipe(
		Stream.takeUntil((chunk) => {
			bytes = chunk.bytes
			return Arr.some(chunk.lines, (line) => {
				checkLine(line)
				return errorCount >= WRONG_LINES_MAX
			})
		}),
		Stream.runDrain,
	)
	if (records === 0) {
		report(1, [
			{
				field: null,
				problem: "The file holds no records. Report a day without data with `parts: 0` instead.",
			},
		])
	}
	yield* Effect.annotateCurrentSpan({
		"maple.migration.signal": file.signal,
		"maple.migration.file.compressed_bytes": compressed.byteLength,
		"maple.migration.file.bytes": bytes,
		"maple.migration.file.records": records,
		"maple.migration.file.error_count": errorCount,
	})
	return {
		records,
		bytes,
		errorCount,
		errors,
	} satisfies MigrationFileCheck
})
