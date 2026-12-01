import { Effect, Option, Schema, Record as Rec, String as Str, Array as Arr } from "effect"
import {
	MAX_RAW_SQL_CELL_LENGTH,
	MAX_RAW_SQL_RESULT_BYTES,
	MAX_RAW_SQL_RESULT_ROWS,
	RawSqlValidationError,
} from "@maple/domain/http"
import { ORG_FILTER_MACRO_RE, rawSqlIssue, type RawSqlWorkload } from "@maple/domain/raw-sql"
import type { QueryProfileName, WarehouseQuerySettings } from "../profiles"
import { alertQueryLimits } from "../datetime"
import { escapeClickHouseString, splitTerminalClauses } from "@maple-dev/effect-orm/sql"
import type { OrgId } from "@maple/domain"
import { replaceWith } from "@maple/strings"
import { inlineNestedCteReads } from "./raw-sql-ctes"

// User-authored ClickHouse SQL: validation, macro expansion, and execution.
//
// Tenant isolation is enforced by the rawSqlQuery warehouse capability:
// Tinybird uses a per-org datasource-scoped JWT, BYO ClickHouse uses per-org
// credentials, and shared vanilla ClickHouse is limited to single-org mode.
// `$__orgFilter` remains mandatory as defense in depth and because OrgId is the
// leading sorting-key filter on Maple telemetry tables.

/** One extra row is the overflow sentinel for the public 1,000-row cap. */
export const RAW_SQL_FETCH_ROW_LIMIT = MAX_RAW_SQL_RESULT_ROWS + 1

/** The row cap's message, so a caller that knows the row shape can explain it better. */
export const RAW_SQL_ROW_CAP_MESSAGE = `Raw SQL results may contain at most ${MAX_RAW_SQL_RESULT_ROWS} rows`

/** A caller's row cap as a whole number within the hard cap. */
const truncatedRowCap = (rowCap: number | undefined): number =>
	rowCap === undefined || !Number.isFinite(rowCap)
		? MAX_RAW_SQL_RESULT_ROWS
		: Math.min(MAX_RAW_SQL_RESULT_ROWS, Math.max(1, Math.floor(rowCap)))

export type { RawSqlWorkload }

export interface PrepareRawSqlInput {
	readonly sql: string
	readonly orgId: OrgId
	readonly startTime: string
	readonly endTime: string
	readonly granularitySeconds: number
	readonly workload: RawSqlWorkload
	/** `$__timeGroup` keys every row at the range start: one bucket per group. Alert evaluation sets it. */
	readonly wholeRange?: boolean | undefined
	/** Return the first 1,000 rows of a longer result instead of failing on the cap. */
	readonly truncateAtCap?: boolean
	/** With `truncateAtCap`, stop at this many rows (1 to 1,000) instead. */
	readonly rowCap?: number
}

export interface PreparedRawSql {
	readonly sql: string
	readonly granularitySeconds: number
}

export interface ExecuteRawSqlInput extends PrepareRawSqlInput {
	readonly context: string
	/** An alert rule's check interval, which sets its time and memory limits. Alert workload only. */
	readonly alertIntervalMinutes?: number
}

export interface ExecuteRawSqlResult {
	readonly rows: ReadonlyArray<Record<string, unknown>>
	readonly columns: ReadonlyArray<string>
	readonly rowCount: number
	readonly expandedSql: string
	readonly granularitySeconds: number
}

export interface RawSqlWarehouse<TTenant, E> {
	readonly rawSqlQuery: (
		tenant: TTenant,
		sql: string,
		options: {
			readonly profile: QueryProfileName
			readonly context: string
			readonly settings?: WarehouseQuerySettings
		},
	) => Effect.Effect<ReadonlyArray<Record<string, unknown>>, E>
}

/**
 * `$__timeGroup` on a grid of range-wide buckets anchored at the range start, so every
 * row in [start, end) groups at start and a predicate on the macro still reads each
 * row. Arithmetic, not `toStartOfInterval`'s origin argument, which 24.8 lacks.
 */
const rangeAlignedGroup = (column: string, startLiteral: string, endLiteral: string): string => {
	const start = `toInt64(toUnixTimestamp(${startLiteral}))`
	const width = `greatest(toInt64(toUnixTimestamp(${endLiteral})) - ${start}, 1)`
	const offset = `toInt64(floor((toInt64(toUnixTimestamp(${column})) - ${start}) / ${width}))`
	return `toDateTime(${start} + ${offset} * ${width})`
}

const fail = (code: RawSqlValidationError["code"], message: string) =>
	Effect.fail(new RawSqlValidationError({ code, message }))

// Literal splices, never `String.replace` patterns: see the `$` note in `prepareRawSql`.
const replaceAllLiteral = (text: string, search: string, replacement: string): string =>
	Arr.join(Str.split(search)(text), replacement)

const replaceFirstLiteral = (text: string, search: string, replacement: string): string =>
	Option.match(Str.indexOf(search)(text), {
		onNone: () => text,
		onSome: (at) => Str.slice(0, at)(text) + replacement + Str.slice(at + search.length)(text),
	})

/**
 * Take `;` out of string literals and comments. Tinybird's SQL endpoint splits the text
 * on every `;` before parsing, so `'a;b'` reached it as an unclosed string. In a string
 * the `\x3B` escape reads back as `;`; in a comment the character is dropped. Quoted
 * identifiers are left alone: the gate refuses escapes in them. Same lexing rules as
 * `maskLiteralsAndComments`, so every `;` the validator accepted as hidden is handled.
 */
export const escapeHiddenSemicolons = (sql: string): string => {
	if (!Str.includes(";")(sql)) return sql
	let out = ""
	let i = 0
	const at = (index: number) => Option.getOrElse(Str.charAt(sql, index), () => "")
	const copyUntil = (end: number, semicolon: string) => {
		out += replaceAllLiteral(Str.slice(i, end)(sql), ";", semicolon)
		i = end
	}
	while (i < sql.length) {
		const ch = at(i)
		const next = at(i + 1)
		if (ch === "-" && next === "-") {
			const newline = Option.getOrElse(Str.indexOf("\n")(Str.slice(i)(sql)), () => sql.length - i)
			copyUntil(i + newline, " ")
		} else if (ch === "/" && next === "*") {
			const close = Option.getOrElse(Str.indexOf("*/")(Str.slice(i + 2)(sql)), () => sql.length)
			copyUntil(Math.min(i + 2 + close + 2, sql.length), " ")
		} else if (ch === "'" || ch === '"' || ch === "`") {
			out += ch
			i += 1
			while (i < sql.length) {
				const c = at(i)
				if (c === "\\") {
					out += Str.slice(i, i + 2)(sql)
					i += 2
					continue
				}
				out += ch === "'" && c === ";" ? "\\x3B" : c
				i += 1
				if (c === ch) break
			}
		} else {
			out += ch
			i += 1
		}
	}
	return out
}

/**
 * Validate and expand a raw query without accessing the warehouse.
 *
 * Static validation is `rawSqlIssue` in `@maple/domain` — shared with every
 * editor and tool that accepts user SQL. What is left here is what needs the
 * runtime values: macro expansion and the row-cap wrapper.
 */
export const prepareRawSql = Effect.fn("RawSql.prepare")(function* (input: PrepareRawSqlInput) {
	if (!Number.isFinite(input.granularitySeconds) || input.granularitySeconds <= 0) {
		return yield* fail("ResourceLimit", "Raw SQL granularity must be a positive finite number")
	}
	const issue = rawSqlIssue(input.sql, { workload: input.workload })
	if (issue !== null) return yield* fail(issue.code, issue.message)

	let sql = input.sql
	const orgLiteral = `'${escapeClickHouseString(input.orgId)}'`
	const startLiteral = `toDateTime('${escapeClickHouseString(input.startTime)}')`
	const endLiteral = `toDateTime('${escapeClickHouseString(input.endTime)}')`
	const granularity = Math.max(1, Math.round(input.granularitySeconds))

	// Function-form replacements throughout: a `$&`, `` $` `` or `$'` in an
	// interpolated value is a substitution pattern to `String.replace`, and
	// `escapeClickHouseString` escapes quotes and backslashes but not `$`. With a
	// string replacement, `$'` would splice the rest of the statement into the
	// literal — quotes and all.
	// Parenthesised so the predicate is one operand wherever it lands; `rawSqlIssue`
	// already rejected an org filter that sits beside a top-level OR.
	sql = replaceWith(sql, ORG_FILTER_MACRO_RE, (_match, alias: string | undefined) =>
		alias === undefined ? `(OrgId = ${orgLiteral})` : `(${Str.trim(alias)}.OrgId = ${orgLiteral})`,
	)
	sql = replaceAllLiteral(sql, "$__startTime", startLiteral)
	sql = replaceAllLiteral(sql, "$__endTime", endLiteral)
	sql = replaceAllLiteral(sql, "$__interval_s", String(granularity))

	// An alert window is half-open; interactive ranges keep their inclusive end.
	const endOperator = input.wholeRange ? "<" : "<="
	// Materialized before the loop mutates `sql`: the matches are positions in the
	// text as it was when `matchAll` was called.
	const timeFilterMatches = Arr.fromIterable(Str.matchAll(/\$__timeFilter\(([^)]*)\)/g)(sql))
	for (const match of timeFilterMatches) {
		const column = Str.trim(match[1] ?? "")
		sql = replaceFirstLiteral(
			sql,
			match[0],
			`${column} >= ${startLiteral} AND ${column} ${endOperator} ${endLiteral}`,
		)
	}

	// Bucketing macro. An alert query that selects `$__timeGroup(Timestamp) AS bucket`
	// returns one row per evaluation window, so the preview chart renders a real
	// series instead of a single point; without it the whole range collapses into
	// one synthetic bucket, which reduces to exactly the same scalar.
	const timeGroupMatches = Arr.fromIterable(Str.matchAll(/\$__timeGroup\(([^)]*)\)/g)(sql))
	for (const match of timeGroupMatches) {
		const column = Str.trim(match[1] ?? "")
		sql = replaceFirstLiteral(
			sql,
			match[0],
			input.wholeRange
				? rangeAlignedGroup(column, startLiteral, endLiteral)
				: `toStartOfInterval(${column}, INTERVAL ${granularity} SECOND)`,
		)
	}

	// A trailing FORMAT is dropped rather than rejected: the wire format belongs
	// to the driver (the ClickHouse client asks for JSONEachRow, the Tinybird SDK
	// for JSON), so the author's choice was never going to be honoured. Erroring
	// on the most idiomatic way to end a ClickHouse query buys nothing. A
	// `SETTINGS` clause is rejected upstream by `rawSqlIssue`.

	// The wrapper is what caps rows server-side — `max_result_rows` is Tinybird-
	// restricted, so there is no settings-level equivalent. The cost is that
	// modifiers attached to the inner result (`WITH TOTALS`, `LIMIT BY`,
	// `WITH FILL`) are discarded by the outer SELECT.
	return {
		sql: `SELECT * FROM (\n${Str.trim(escapeHiddenSemicolons(inlineNestedCteReads(splitTerminalClauses(sql).body)))}\n) AS maple_raw_sql_limited\nLIMIT ${input.truncateAtCap === true ? truncatedRowCap(input.rowCap) : RAW_SQL_FETCH_ROW_LIMIT}`,
		granularitySeconds: granularity,
	} satisfies PreparedRawSql
})

const encodeJsonOption = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))

const rawSqlResultLimitError = (rows: ReadonlyArray<Record<string, unknown>>): string | null => {
	if (rows.length > MAX_RAW_SQL_RESULT_ROWS) {
		return RAW_SQL_ROW_CAP_MESSAGE
	}

	let totalBytes = 2
	for (const row of rows) {
		for (const value of Rec.values(row)) {
			if (typeof value === "string" && value.length > MAX_RAW_SQL_CELL_LENGTH) {
				return `Raw SQL result cells may contain at most ${MAX_RAW_SQL_CELL_LENGTH} characters`
			}
		}

		// A cyclic value or a BigInt cell fails to encode, and the caller owes
		// the user that as a 400.
		const encoded = encodeJsonOption(row)
		if (Option.isNone(encoded)) return "Raw SQL results must be JSON serializable"
		totalBytes += new TextEncoder().encode(encoded.value).byteLength + 1
		if (totalBytes > MAX_RAW_SQL_RESULT_BYTES) {
			return `Raw SQL results may contain at most ${MAX_RAW_SQL_RESULT_BYTES} encoded bytes`
		}
	}
	return null
}

const alertQuerySettings = (intervalMinutes: number): WarehouseQuerySettings => {
	const limits = alertQueryLimits(intervalMinutes)
	return { maxExecutionTime: limits.timeSeconds, maxMemoryUsage: limits.memoryBytes }
}

/**
 * Build the single prepare/execute workflow shared by HTTP, MCP, and alerts.
 *
 * Rows come back as `Record<string, unknown>` and stay that way. Handwritten SQL
 * has no SELECT the builder can read, so there is nothing to derive a row schema
 * from — and three of the four callers (MCP `run_sql`, dashboard raw widgets,
 * the share API) genuinely have no shape to validate against: whatever the user
 * wrote is the shape. The fourth, alert rules, decodes through
 * `RawSqlAlertRowSchema` at the point it knows what it asked for.
 *
 * An optional `rowSchema` here would give that one caller a parameter the other
 * three have to skip, with no new guarantee — the same "silently validates
 * nothing" default this DSL has spent the rest of its surface closing. Decode
 * where the contract is instead.
 */
export const makeExecuteRawSql = <TTenant, E>(warehouse: RawSqlWarehouse<TTenant, E>) =>
	Effect.fn("RawSql.execute")(function* (tenant: TTenant, input: ExecuteRawSqlInput) {
		const prepared = yield* prepareRawSql(input)
		const rows = yield* warehouse.rawSqlQuery(tenant, prepared.sql, {
			profile: input.workload === "alert" ? "rawAlert" : "rawInteractive",
			context: input.context,
			...(input.workload === "alert" && input.alertIntervalMinutes !== undefined
				? { settings: alertQuerySettings(input.alertIntervalMinutes) }
				: undefined),
		})

		const limitError = rawSqlResultLimitError(rows)
		if (limitError !== null) {
			return yield* new RawSqlValidationError({ code: "ResourceLimit", message: limitError })
		}

		return {
			rows,
			columns: rows[0] === undefined ? [] : Rec.keys(rows[0]),
			rowCount: rows.length,
			expandedSql: prepared.sql,
			granularitySeconds: prepared.granularitySeconds,
		} satisfies ExecuteRawSqlResult
	})
