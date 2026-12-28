import {
	Number as Num,
	Brand,
	Effect,
	Option,
	Schema,
	Record as Rec,
	String as Str,
	Array as Arr,
} from "effect"
import {
	MAX_RAW_SQL_CELL_LENGTH,
	MAX_RAW_SQL_RESULT_BYTES,
	MAX_RAW_SQL_RESULT_ROWS,
	rawSqlIssue,
	type RawSqlWorkload,
} from "@maple/domain/raw-sql"
import { RawSqlValidationError } from "@maple/domain/http/warehouse-errors"
import type { QueryProfileName, WarehouseQuerySettings } from "../profiles"
import { alertQueryLimits } from "../datetime"
import {
	escapeClickHouseString,
	maskLiteralsAndComments,
	splitTerminalClauses,
} from "@maple-dev/effect-orm/sql"
import type { OrgId } from "@maple/domain"
import { pruneRollingQuantileFilter } from "./rolling-quantile-filter"
import { MAX_EXPANDED_RAW_SQL_LENGTH, tryInlineNestedCteReads } from "./raw-sql-ctes"
import { logTimeBounds } from "./raw-sql-log-bounds"

// User-authored ClickHouse SQL: validation, macro expansion, and execution.
//
// Tenant isolation is enforced by the rawSqlQuery warehouse capability:
// Tinybird uses a per-org datasource-scoped JWT, BYO ClickHouse uses per-org
// credentials, and shared vanilla ClickHouse is limited to single-org mode.
// `$__orgFilter` remains mandatory as defense in depth and because OrgId is the
// leading sorting-key filter on Maple telemetry tables.

/** One extra row is the overflow sentinel for the public 1,000-row cap. */
export const RAW_SQL_FETCH_ROW_LIMIT = Num.increment(MAX_RAW_SQL_RESULT_ROWS)

/** The row cap's message, so a caller that knows the row shape can explain it better. */
export const RAW_SQL_ROW_CAP_MESSAGE = `Raw SQL results may contain at most ${MAX_RAW_SQL_RESULT_ROWS} rows`

/** A caller's row cap as a whole number within the hard cap. */
const truncatedRowCap = (rowCap: number | undefined): number =>
	rowCap === undefined || !Number.isFinite(rowCap)
		? MAX_RAW_SQL_RESULT_ROWS
		: Num.ReducerMin.combine(MAX_RAW_SQL_RESULT_ROWS, Num.ReducerMax.combine(1, Math.floor(rowCap)))

export type { RawSqlWorkload }

/**
 * Validated, macro-expanded, row-capped SQL produced by `prepareRawSql`.
 * Nominally branded so callers cannot pass raw unvalidated strings to `rawSqlQuery`.
 */
export type PreparedRawSqlSql = string & Brand.Brand<"PreparedRawSql">

const makePreparedRawSqlSql = Brand.nominal<PreparedRawSqlSql>()

const UTF8_ENCODER = new TextEncoder()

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
	readonly sql: PreparedRawSqlSql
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
		sql: PreparedRawSqlSql,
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

/** Matches every Maple raw-SQL macro in a single left-to-right pass over masked SQL. */
const RAW_SQL_MACRO_RE =
	/\$__orgFilter(?:\(([^)]*)\))?|\$__timeFilter\(([^)]*)\)|\$__timeGroup\(([^)]*)\)|\$__startTime\b|\$__endTime\b|\$__interval_s\b/g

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
		out = `${out}${replaceAllLiteral(Str.slice(i, end)(sql), ";", semicolon)}`
		i = end
	}
	while (i < sql.length) {
		const ch = at(i)
		const next = at(Num.increment(i))
		if (ch === "-" && next === "-") {
			const newline = Option.getOrElse(Str.indexOf("\n")(Str.slice(i)(sql)), () =>
				Num.subtract(sql.length, i),
			)
			copyUntil(Num.sum(i, newline), " ")
		} else if (ch === "/" && next === "*") {
			const close = Option.getOrElse(Str.indexOf("*/")(Str.slice(Num.sum(i, 2))(sql)), () => sql.length)
			copyUntil(Num.ReducerMin.combine(Num.sum(Num.sum(Num.sum(i, 2), close), 2), sql.length), " ")
		} else if (ch === "'" || ch === '"' || ch === "`") {
			out = `${out}${ch}`
			i = Num.increment(i)
			while (i < sql.length) {
				const c = at(i)
				if (c === "\\") {
					out = `${out}${Str.slice(i, Num.sum(i, 2))(sql)}`
					i = Num.sum(i, 2)
					continue
				}
				out = `${out}${ch === "'" && c === ";" ? "\\x3B" : c}`
				i = Num.increment(i)
				if (c === ch) break
			}
		} else {
			out = `${out}${ch}`
			i = Num.increment(i)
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

	const orgLiteral = `'${escapeClickHouseString(input.orgId)}'`
	const startLiteral = `toDateTime('${escapeClickHouseString(input.startTime)}')`
	const endLiteral = `toDateTime('${escapeClickHouseString(input.endTime)}')`
	const granularity = Num.ReducerMax.combine(1, Num.round(input.granularitySeconds, 0))
	// An alert window is half-open; interactive ranges keep their inclusive end.
	const endOperator = input.wholeRange ? "<" : "<="

	// Single-pass literal splice against the offset-preserving masked text:
	// 1. Macros inside string literals or comments are never expanded.
	// 2. Direct slicing never triggers `String.replace` `$'`/`$&` substitution
	//    patterns and never re-expands an already-interpolated value (e.g. an
	//    orgId containing `$__endTime`).
	// 3. Both `$__orgFilter` and `$__timeFilter(col)` are parenthesised so each
	//    predicates as a single operand regardless of surrounding boolean ops.
	const source =
		input.workload === "alert" && input.wholeRange
			? pruneRollingQuantileFilter(input.sql, granularity)
			: input.sql
	const masked = maskLiteralsAndComments(source)
	const parts: Array<string> = []
	/** Indices in `parts` that only make a log scan cheaper, so the query means the same without them. */
	const pruningParts = new Set<number>()
	let last = 0
	for (const match of Str.matchAll(RAW_SQL_MACRO_RE)(masked)) {
		const index = match.index ?? 0
		const token = match[0]
		parts.push(Str.slice(last, index)(source))
		if (Str.startsWith("$__orgFilter")(token)) {
			const alias = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(match[1]), Str.trim))
			parts.push(alias === undefined ? `(OrgId = ${orgLiteral})` : `(${alias}.OrgId = ${orgLiteral})`)
		} else if (Str.startsWith("$__timeFilter(")(token)) {
			const column = Str.trim(match[2] ?? "")
			const pruning = logTimeBounds(source, masked, index, column, startLiteral, endLiteral)
			parts.push(`(${column} >= ${startLiteral} AND ${column} ${endOperator} ${endLiteral}`)
			if (pruning !== "") pruningParts.add(parts.length)
			parts.push(pruning, ")")
		} else if (Str.startsWith("$__timeGroup(")(token)) {
			// Bucketing macro. An alert query that selects `$__timeGroup(Timestamp) AS bucket`
			// returns one row per evaluation window, so the preview chart renders a real
			// series instead of a single point; without it the whole range collapses into
			// one synthetic bucket, which reduces to exactly the same scalar.
			const column = Str.trim(match[3] ?? "")
			parts.push(
				input.wholeRange
					? rangeAlignedGroup(column, startLiteral, endLiteral)
					: `toStartOfInterval(${column}, INTERVAL ${granularity} SECOND)`,
			)
		} else if (token === "$__startTime") {
			parts.push(startLiteral)
		} else if (token === "$__endTime") {
			parts.push(endLiteral)
		} else if (token === "$__interval_s") {
			parts.push(String(granularity))
		} else {
			parts.push(token)
		}
		last = Num.sum(index, token.length)
	}
	parts.push(Str.slice(last)(source))
	const inline = (pieces: ReadonlyArray<string>) =>
		tryInlineNestedCteReads(splitTerminalClauses(Arr.join(pieces, "")).body)

	// Inlining copies a CTE per read, so the pruning bounds alone can pass the limit.
	const inlined =
		inline(parts) ??
		(pruningParts.size === 0 ? null : inline(Arr.filter(parts, (_, index) => !pruningParts.has(index))))
	if (inlined === null) {
		return yield* fail(
			"ResourceLimit",
			`Expanded raw SQL exceeds the ${MAX_EXPANDED_RAW_SQL_LENGTH}-character limit (reduce nested CTE reuse)`,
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
		sql: makePreparedRawSqlSql(
			`SELECT * FROM (\n${Str.trim(escapeHiddenSemicolons(inlined))}\n) AS maple_raw_sql_limited\nLIMIT ${input.truncateAtCap === true ? truncatedRowCap(input.rowCap) : RAW_SQL_FETCH_ROW_LIMIT}`,
		),
		granularitySeconds: granularity,
	} satisfies PreparedRawSql
})

/** One evaluation window of an alert, and the moment that names it in the result. */
export interface RawSqlCheckWindow {
	readonly atSeconds: number
	readonly startTime: string
	readonly endTime: string
}

/** Stand in for the window's times, so the query is prepared once and not per window. */
const CHECK_START = "maple_check_start"
const CHECK_END = "maple_check_end"
/** Windows one statement answers. A statement costs about the same for one as for all of these. */
const CHECKS_PER_STATEMENT = 100
/** What a branch adds around the query, rounded up. */
const CHECK_BRANCH_LENGTH = 100

/**
 * Evaluates an alert query over up to `perStatement` windows in one statement, each row naming its
 * window in `maple_check`. Every branch is the statement the scheduler would run for that window.
 */
export const prepareRawSqlChecks = Effect.fn("RawSql.prepareChecks")(function* (
	input: Pick<PrepareRawSqlInput, "sql" | "orgId" | "granularitySeconds">,
) {
	const { sql } = yield* prepareRawSql({
		...input,
		startTime: CHECK_START,
		endTime: CHECK_END,
		workload: "alert",
		wholeRange: true,
	})
	const branchLength = Num.sum(sql.length, CHECK_BRANCH_LENGTH)
	const perStatement = Num.clamp(Math.floor(Num.divideUnsafe(MAX_EXPANDED_RAW_SQL_LENGTH, branchLength)), {
		minimum: 1,
		maximum: CHECKS_PER_STATEMENT,
	})
	const statementOver = (windows: ReadonlyArray<RawSqlCheckWindow>) =>
		makePreparedRawSqlSql(
			Arr.join(
				Arr.map(windows, ({ atSeconds, startTime, endTime }) => {
					const statement = replaceAllLiteral(
						replaceAllLiteral(sql, CHECK_START, startTime),
						CHECK_END,
						endTime,
					)
					return `SELECT ${atSeconds} AS maple_check, * FROM (\n${statement}\n)`
				}),
				"\nUNION ALL\n",
			),
		)
	return { perStatement, statementOver }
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
		totalBytes = Num.sum(totalBytes, Num.increment(UTF8_ENCODER.encode(encoded.value).byteLength))
		if (totalBytes > MAX_RAW_SQL_RESULT_BYTES) {
			return `Raw SQL results may contain at most ${MAX_RAW_SQL_RESULT_BYTES} encoded bytes`
		}
	}
	return null
}

export const alertQuerySettings = (intervalMinutes: number): WarehouseQuerySettings => {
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
