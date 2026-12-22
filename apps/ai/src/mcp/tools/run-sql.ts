import { McpInvalidInputError, McpQueryBudgetError, McpQueryError, type McpToolRegistrar } from "./types"
import { Number as Num, Effect, Schema, Array as Arr, Record as Rec, String as Str, Option } from "effect"
import { RawSqlValidationError } from "@maple/domain/http"
import { WarehouseInvalidSqlError } from "@maple/domain/http/warehouse-errors"
import { CurrentMcpTenant } from "../tenant"
import { runRawSql } from "../lib/run-raw-sql"
import { truncate } from "../lib/format"
import { toMcpQueryError } from "../lib/map-warehouse-error"
import { stringifyJson } from "../lib/json"
import * as P from "../lib/params"
import { MAX_RAW_SQL_RESULT_ROWS, maskLiteralsAndComments } from "@maple/domain/raw-sql"
import { rawSqlErrorText } from "../lib/raw-sql-error-text"
import { withTraceIndexSeek } from "../lib/trace-seek"
import { doc, type NextCall } from "../lib/tool-doc"
import { listWarehouseTables, suggestWarehouseTables } from "@maple/backend-core/warehouse/warehouse-catalog"
import {
	identifierText,
	type IdentifierRewrite,
	referencedTableNames,
	referencedTables,
	unknownIdentifierName,
} from "../lib/sql-identifiers"
import { INGEST_PINNED_TABLES } from "@maple/query-engine/execution"
import {
	addMissingOrgFilter,
	fixFromError,
	fixMacroTypos,
	fixOrgFilterOr,
	guardSelectStar,
	orgFilterHint,
	rewritePrewhere,
} from "../lib/sql-fixes"
import { attributeScanOf, checkAttributeScanBudget, withLowerBound } from "../lib/run-sql-span-budget"

/** Ingest-pinned tables the SQL reads: a BYO ClickHouse org's run_sql sees them empty. */
const managedOnlyTablesOf = (sql: string): { readonly managedOnlyTables: Array<string> } | undefined => {
	const pinned = Arr.filter(referencedTableNames(sql), (name) => Arr.contains(INGEST_PINNED_TABLES, name))
	return pinned.length === 0 ? undefined : { managedOnlyTables: pinned }
}

const isQueryError = Schema.is(McpQueryError)
const isBudgetError = Schema.is(McpQueryBudgetError)
const isInvalidSql = Schema.is(WarehouseInvalidSqlError)
const isRawSqlRefusal = Schema.is(RawSqlValidationError)

// Rows returned to the model are capped so a wide/long result doesn't blow the
// context. The full count is always reported via meta.rowCount.
const MAX_RENDERED_ROWS = 100

/**
 * Matches how each backend words a missing relation: ClickHouse says "Unknown
 * table"/"doesn't exist", the Tinybird gateway says "Resource '<name>' not found".
 */
const UNKNOWN_TABLE = /unknown table|table .* does(?:n't| not) exist|Resource '[^']*' not found/i

const MISSING_TABLE_NAME_RES = [
	/Resource '([^']+)' not found/i,
	/Unknown table expression identifier [`']([^`']+)[`']/i,
	/Unknown table [`']?([\w.]+)/i,
	/Table [`']?([\w.]+?)[`']? does(?:n't| not) exist/i,
]

/** Names the error or the query's FROM/JOIN clauses use that are neither catalog tables nor CTEs. */
const unknownTableNames = (message: string, sql: string): ReadonlyArray<string> => {
	const known = new Set(Arr.map(listWarehouseTables(), (t) => t.name))
	const ctes = new Set(
		Arr.flatMap([...sql.matchAll(/\b([A-Za-z_]\w*)\s+AS\s*\(/gi)], (m) =>
			m[1] === undefined ? [] : [m[1]],
		),
	)
	const named = [
		...Arr.flatMap(MISSING_TABLE_NAME_RES, (re) => {
			const name = message.match(re)?.[1]
			return name === undefined ? [] : [name]
		}),
		...Arr.flatMap([...sql.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_][\w.]*)/gi)], (m) =>
			m[1] === undefined ? [] : [m[1]],
		),
	]
	return Arr.filter(
		[...new Set(named)],
		(name) => !known.has(Str.split(".")(name).at(-1) ?? name) && !ctes.has(name),
	)
}

export const withTableListOnUnknownTable = (
	error: McpQueryError | McpQueryBudgetError,
	sql = "",
): McpQueryError | McpQueryBudgetError => {
	if (!isQueryError(error) || !UNKNOWN_TABLE.test(error.message)) return error
	const names = Arr.join(
		Arr.map(listWarehouseTables(), (t) => t.name),
		", ",
	)
	const guesses = Arr.flatMap(unknownTableNames(error.message, sql), (name) => {
		const suggested = suggestWarehouseTables(name)
		return suggested.length === 0
			? []
			: [
					`\`${name}\` is not a Maple table; did you mean ${Arr.join(
						Arr.map(suggested, (t) => `\`${t}\``),
						" or ",
					)}?`,
				]
	})
	return new McpQueryError({
		message: `${error.message}\n\n${Arr.join(
			Arr.map(guesses, (g) => `${g}\n`),
			"",
		)}Available tables: ${names}.\nCall describe_warehouse_tables with a table name for its columns.`,
		pipeName: error.pipeName,
		cause: error.cause,
	})
}

/**
 * Matches how each backend words a column that isn't on the referenced table.
 * ClickHouse's analyzer says "Unknown expression or function identifier '<x>' in
 * scope <query>"; the older paths say "Unknown identifier" / "Missing columns" /
 * "There's no column".
 */
const UNKNOWN_COLUMN =
	/unknown (?:expression (?:or function )?)?identifier|missing columns|there(?:'s| is) no column|no such column/i

const NO_FROM_MESSAGE =
	"Raw SQL must read from a Maple table: `$__orgFilter` filters a table's `OrgId`, and this query has no FROM. " +
	"Select constants from a table instead: `SELECT now() FROM traces WHERE $__orgFilter LIMIT 1`."

/** Cap on how many tables one enrichment describes. */
const MAX_DESCRIBED_TABLES = 3

/**
 * The column counterpart of `withTableListOnUnknownTable`, and it exists for the
 * same reason: the warehouse names the column the agent invented but never the
 * ones that exist, so a wrong guess on a rollup table (`Count`/`Timestamp`/
 * `ServiceName` against `attribute_keys_hourly`, whose columns are `Hour` and
 * `UsageCount` and which has no per-service dimension at all) fails every retry.
 * Put the real columns in the error rather than pointing at a tool agents skip.
 */
export const withColumnListOnUnknownColumn =
	(sql: string) =>
	(error: McpQueryError | McpQueryBudgetError): McpQueryError | McpQueryBudgetError => {
		if (!isQueryError(error) || !UNKNOWN_COLUMN.test(error.message)) return error

		const written = unknownIdentifierName(error.message)
		const column = written?.split(".").at(-1)
		// A table-less SELECT fails on the org filter itself; say that, not "unknown OrgId".
		if (column === "OrgId" && !/\bFROM\b/i.test(sql)) {
			return new McpQueryError({
				message: NO_FROM_MESSAGE,
				pipeName: error.pipeName,
				cause: error.cause,
			})
		}

		// Only the tables the query names; a schema dump of all 38 would bury the
		// message it is attached to.
		const described = referencedTables(sql).slice(0, MAX_DESCRIBED_TABLES)
		if (described.length === 0) return error

		// A column Maple's schema has but the warehouse lacks only happens on a cluster
		// whose schema is behind (BYO ClickHouse); a plain typo gets the real columns.
		const expectedOn = described.find((info) => Arr.some(info.columns, (c) => c.name === column))
		if (written !== undefined && column !== undefined && column !== written && expectedOn !== undefined) {
			const alias = Str.slice(0, Num.decrement(Num.subtract(written.length, column.length)))(written)
			return new McpQueryError({
				message:
					`${error.message}\n\n\`${column}\` exists on \`${expectedOn.name}\`, so \`${alias}\` is not an alias in scope here. ` +
					`Define it (\`FROM ${expectedOn.name} AS ${alias}\`) or drop the qualifier; for joins use \`$__orgFilter(${alias})\`.`,
				pipeName: error.pipeName,
				cause: error.cause,
			})
		}
		if (column !== undefined && expectedOn !== undefined) {
			return new McpQueryError({
				message:
					`${error.message}\n\n\`${column}\` is part of Maple's schema for \`${expectedOn.name}\`. ` +
					"If it is spelled and qualified correctly and this org uses its own ClickHouse cluster, that cluster's " +
					"schema is behind: run schema apply from the org's ClickHouse settings.",
				pipeName: error.pipeName,
				cause: error.cause,
			})
		}

		const listing = Arr.map(
			described,
			(info) =>
				`\`${info.name}\`: ${Arr.join(
					Arr.map(info.columns, (c) => c.name),
					", ",
				)}`,
		)
		return new McpQueryError({
			message: `${error.message}\n\nColumns available:\n${Arr.join(listing, "\n")}`,
			pipeName: error.pipeName,
			cause: error.cause,
		})
	}

const WINDOW = P.timeWindow({ defaultHours: 6 })

const RUN_SQL_EXAMPLE = "SELECT count() AS c FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)"

const DEFAULT_CELL_CHARS = 120
const MAX_CELL_CHARS = 2_000

const runSqlSchema = Schema.Struct({
	sql: P.text(
		"The SELECT. It MUST contain `$__orgFilter` (expands to `(OrgId = '<your-org>')`) as a top-level AND condition; " +
			"a query without it, or with it OR-ed against another condition, is rejected. In joins use `$__orgFilter(alias)` " +
			"(`(alias.OrgId = '<your-org>')`) once per joined table. " +
			"Other macros: `$__timeFilter(Column)` (`Column >= <start> AND Column <= <end>`), `$__startTime`, `$__endTime`, " +
			"`$__interval_s` (bucket width for toStartOfInterval). Only one statement; DDL/DML, SETTINGS and system tables are rejected.",
	),
	...WINDOW.fields,
	limit: P.optionalNumber(
		`Return at most this many rows (1 to ${MAX_RAW_SQL_RESULT_ROWS}). Without it up to ${MAX_RAW_SQL_RESULT_ROWS} are fetched. Either way at most ${MAX_RENDERED_ROWS} are shown.`,
	),
	granularity_seconds: P.optionalNumber(
		"Value of `$__interval_s`. Auto-computed from the window when omitted.",
	),
	max_cell_chars: P.optionalNumber(
		`Clip each rendered cell to this many characters (default ${DEFAULT_CELL_CHARS}, max ${MAX_CELL_CHARS}). Raise it to read long values such as log bodies or stack traces.`,
	),
	show_sql: P.optionalFlag("Also return the macro-expanded SQL that ran (default false)."),
	reason: P.optionalText(
		"Why you are running this query, in a sentence. Optional; does not change the query.",
	),
})

const runSqlDescription =
	"Run one read-only ClickHouse SELECT against Maple's own telemetry warehouse (this org's traces, logs, metrics, profiles) and return its rows: " +
	`at most ${MAX_RAW_SQL_RESULT_ROWS} are fetched and the first ${MAX_RENDERED_ROWS} rendered, with the count reported. ` +
	"The general way to ask the warehouse a question: aggregates over several attributes, conditional counts, text matching, joins, row listings, and testing SQL for a raw_sql widget. " +
	"query_data answers a plain timeseries or top-N without SQL. " +
	"The SQL must AND in `$__orgFilter`; macros are listed on `sql`. " +
	"Spans are in `traces` (no otel_spans/spans table; span events and links are arrays on it, read with ARRAY JOIN), log lines in `logs`; " +
	"metric points in metrics_sum/metrics_gauge/metrics_histogram/metrics_exponential_histogram (metric_catalog lists the metrics), " +
	"continuous profiling stacks in `profiles`; also error_events, session_replays, product_events and *_hourly/*_minutely rollups. " +
	"Select 64-bit IDs and hashes as toString(col). Attribute columns are Map(String, String): SpanAttributes['http.route'], never JSON* functions. " +
	"In traces the name is SpanName, StatusCode is 'Ok'/'Error' and Duration is nanoseconds. " +
	"trace_list_mv is one root span per trace with HttpRoute/HttpMethod/HttpStatusCode (a String) columns and no attribute maps or ParentSpanId. " +
	"Rollups (*_hourly/*_minutely) keep time in Hour/Minute and counts in SpanCount; merge their AggregateFunction columns. " +
	"Compare timestamps to 'YYYY-MM-DD HH:MM:SS', not ISO T/Z strings; bucket with toStartOfInterval. " +
	"Call describe_warehouse_tables for a table's columns, units and enum casing before guessing names. " +
	"Freshly ingested telemetry takes ~30s to appear in SQL queries. " +
	"It cannot reach databases or APIs the org connected as data sources: query_data_source does, for an org that has them."

/** Twelve significant digits: hides binary float noise (8282.599999999999) without losing real precision. */
const roundFloat = (value: number): number =>
	Number.isInteger(value) ? value : Number(value.toPrecision(12))

/** A warehouse cell as JSON: 64-bit ints can arrive as bigint, and nothing else is JSON-unsafe. */
export const toJson = (value: unknown): Schema.Json => {
	if (value === null || value === undefined) return null
	if (typeof value === "string" || typeof value === "boolean") return value
	if (typeof value === "number") return Number.isFinite(value) ? roundFloat(value) : String(value)
	if (typeof value === "bigint") return value.toString()
	if (Arr.isArray(value)) return Arr.map(value, toJson)
	if (typeof value === "object")
		return Rec.fromEntries(Arr.map(Rec.toEntries(value), ([k, v]) => [k, toJson(v)]))
	// A function or symbol has no JSON form; no warehouse driver returns one.
	return null
}

/** Whether a time macro put the window into the statement; otherwise the SQL picks its own range. */
const usesWindow = (expandedSql: string, start: string, end: string) =>
	Str.includes(`toDateTime('${start}')`)(expandedSql) || Str.includes(`toDateTime('${end}')`)(expandedSql)

/** Raw cell text with control characters made visible, so a row stays one table line. */
export function cellToString(value: Schema.Json | undefined, maxChars = DEFAULT_CELL_CHARS): string {
	const text =
		value === null || value === undefined
			? "null"
			: typeof value === "object"
				? (stringifyJson(value) ?? "[unserializable value]")
				: String(value)
	return truncate(Str.replace(/\t/g, "\\t")(Str.replace(/\r?\n/g, "\\n")(text)), maxChars)
}

/** An integer past 2^53 has already lost digits in the warehouse's JSON; say so rather than show it as exact. */
const hasUnsafeInteger = (rows: ReadonlyArray<Record<string, Schema.Json>>): boolean =>
	Arr.some(rows, (row) =>
		Arr.some(
			Rec.values(row),
			(v) => typeof v === "number" && !Number.isSafeInteger(v) && Number.isInteger(v),
		),
	)

const BUDGET_ROLLUP_HINT =
	"Pre-aggregated tables answer most per-service questions without scanning raw spans: service_overview_minutely / " +
	"service_overview_hourly (requests, errors, latency per service), service_operations_minutely / service_operations_hourly " +
	"(per span name), service_endpoint_details_hourly (per HTTP route and status), ai_trace_index (agent spans), " +
	"traces_aggregates_hourly, logs_aggregates_hourly, error_events_by_time, trace_list_mv (one row per trace). " +
	"Otherwise narrow start_time/end_time or filter on ServiceName with a Timestamp window."

/** Point a query that ran out of time or memory at the rollups that answer it cheaply. */
export const withRollupHintOnBudget = (
	error: McpQueryError | McpQueryBudgetError,
): McpQueryError | McpQueryBudgetError =>
	isBudgetError(error) && error.setting !== "max_threads"
		? new McpQueryBudgetError({
				message: `${error.message} ${BUDGET_ROLLUP_HINT}`,
				pipeName: error.pipeName,
				setting: error.setting,
			})
		: error

const CORRELATED_SUBQUERY_HINT =
	"A subquery cannot use the outer query's columns. If it only names its own table, that table also has an alias " +
	"in this statement, and the alias replaces the table's name everywhere: give the inner read an alias of its own " +
	"(`FROM traces AS inner_traces`) and write its columns as `inner_traces.TraceId`."

/** The warehouse reports a clash of table name and alias as a correlated subquery the SQL does not show. */
const withAliasHintOnCorrelated = (
	error: McpQueryError | McpQueryBudgetError,
): McpQueryError | McpQueryBudgetError =>
	isQueryError(error) && /correlated subquer/i.test(error.message)
		? new McpQueryError({
				message: `${error.message}\n\n${CORRELATED_SUBQUERY_HINT}`,
				pipeName: error.pipeName,
				cause: error.cause,
			})
		: error

/**
 * SQL the database rejected as written (a typo, `StatusCode = 2` on a String column) is the
 * caller's to fix: an expected 400, not a query failure that opens an error issue.
 */
export const callerSqlAsInvalidInput = (
	cause: unknown,
	error: McpQueryError | McpQueryBudgetError,
): McpQueryError | McpQueryBudgetError | McpInvalidInputError =>
	isInvalidSql(cause) && isQueryError(error)
		? new McpInvalidInputError({ message: error.message, parameter: "sql" })
		: error

/** Reruns with corrected SQL (passes, not rewrites) before the error goes back to the agent. */
const MAX_IDENTIFIER_FIXES = 3

/** The gate's refusal of an org filter OR-ed with another condition. */
const ORG_FILTER_OR = /\$__orgFilter is combined with OR/

/** The query reads run_sql's window through a time macro rather than bounds of its own. */
const WINDOW_MACRO = /\$__(?:timeFilter\(|startTime\b|endTime\b)/

/** The fix for a gate refusal: an org filter OR-ed away, missing, or a misspelt macro. */
const refusalFix = (sql: string, error: RawSqlValidationError) => {
	switch (error.code) {
		case "MissingOrgFilter":
			return fixMacroTypos(sql) ?? addMissingOrgFilter(sql)
		case "InvalidMacro":
			return ORG_FILTER_OR.test(error.message) ? fixOrgFilterOr(sql) : fixMacroTypos(sql)
		case "UnresolvedMacro":
			return fixMacroTypos(sql)
		default:
			return undefined
	}
}

const NARROWED_WHY = "the same query over a window that fits the time limit"

/** The refused call rerun over the window that fits: new start/end, or the SQL's own lower bound moved. */
const narrowedRunSql = (
	params: { readonly sql: string; readonly limit?: number | undefined },
	literalWindow: boolean,
	window: { readonly startTime: string; readonly endTime: string } | undefined,
): NextCall | undefined => {
	if (window === undefined) return undefined
	if (!literalWindow)
		return doc.next(
			"run_sql",
			{ sql: params.sql, start_time: window.startTime, end_time: window.endTime, limit: params.limit },
			NARROWED_WHY,
		)
	const sql = withLowerBound(params.sql, window.startTime)
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(sql), (sql) =>
			doc.next("run_sql", { sql, limit: params.limit }, NARROWED_WHY),
		),
	)
}

/** Says which query a failure belongs to when the server already rewrote the agent's SQL. */
const withRewriteNote = (message: string, rewrites: ReadonlyArray<IdentifierRewrite>): string =>
	rewrites.length === 0
		? message
		: `${message}\n\nThis error is for the query rerun with ${Arr.join(
				Arr.map(rewrites, (r) => `\`${r.to}\` for \`${r.from}\``),
				", ",
			)}.`

/** The warehouse message in the caller's terms: no gateway database names or row-cap wrapper. */
const withCallerErrorText =
	(rewrites: ReadonlyArray<IdentifierRewrite>) =>
	(error: McpQueryError | McpQueryBudgetError): McpQueryError | McpQueryBudgetError =>
		isQueryError(error)
			? new McpQueryError({
					message: withRewriteNote(rawSqlErrorText(error.message), rewrites),
					pipeName: error.pipeName,
					cause: error.cause,
				})
			: error

// The cap leaves no overflow row, so only a statement's own LIMIT within the cap proves it whole.
const OWN_LIMIT = /\bLIMIT\s+(\d+)(?:\s*,\s*(\d+)|\s+OFFSET\s+\d+)?\s*;?\s*$/i

/** The statement ends in its own LIMIT of at most the cap, so a full page is its answer, not ours. */
const limitedWithinCap = (sql: string): boolean => {
	const own = OWN_LIMIT.exec(Str.trimEnd(maskLiteralsAndComments(sql)))
	// `LIMIT offset, count` puts the count second.
	return own !== null && Number(own[2] ?? own[1]) <= MAX_RAW_SQL_RESULT_ROWS
}

type RawSqlRun = ReturnType<typeof runRawSql>

interface FixFailure {
	readonly error: Effect.Error<RawSqlRun>
	/** The statement that failed, after any rewrites. */
	readonly sql: string
	readonly rewrites: ReadonlyArray<IdentifierRewrite>
}

export function registerRunSqlTool(server: McpToolRegistrar) {
	server.define({
		name: "run_sql",
		title: "Run SQL",
		description: runSqlDescription,
		parameters: runSqlSchema,
		// Agents pass `query` for the SQL and `max_rows` for the row limit.
		aliases: { query: "sql", max_rows: "limit" },
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "query:sql",
		phrases: ["Running a query", "Running SQL", "Querying the warehouse"],
		handler: Effect.fn("McpTool.runSql")(function* (params) {
			// Only that one was given: the text comes from the conversation and can name people.
			yield* Effect.annotateCurrentSpan("maple.mcp.run_sql.has_reason", params.reason !== undefined)
			const tenant = yield* CurrentMcpTenant
			const { st, et } = yield* WINDOW.resolve(params, "run_sql")
			const limit =
				params.limit === undefined || !Number.isFinite(params.limit)
					? undefined
					: Num.ReducerMin.combine(
							MAX_RAW_SQL_RESULT_ROWS,
							Num.ReducerMax.combine(1, Math.floor(params.limit)),
						)

			const execute = (sql: string) =>
				runRawSql({
					tenant,
					sql,
					startTime: st,
					endTime: et,
					granularitySeconds: params.granularity_seconds,
					truncateAtCap: true,
					rowCap: limit,
				})

			// A mistake with exactly one right answer (a misspelt column, a keyword alias, a String
			// compared to a number, an OR beside the org filter) is fixed and rerun rather than
			// costing the agent a round trip; each pass fixes what the warehouse or gate reported.
			const runFixing = (
				sql: string,
				rewrites: ReadonlyArray<IdentifierRewrite>,
				passes = 0,
			): Effect.Effect<
				Effect.Success<RawSqlRun> & { readonly rewrites: ReadonlyArray<IdentifierRewrite> },
				FixFailure,
				Effect.Services<RawSqlRun>
			> =>
				execute(sql).pipe(
					Effect.map((result) => ({ ...result, rewrites })),
					Effect.catch((error) => {
						const fix =
							passes >= MAX_IDENTIFIER_FIXES
								? undefined
								: isRawSqlRefusal(error)
									? refusalFix(sql, error)
									: (fixMacroTypos(sql) ?? fixFromError(sql, error.message))
						return fix === undefined
							? Effect.fail({ error, sql, rewrites })
							: runFixing(fix.sql, [...rewrites, ...fix.rewrites], Num.increment(passes))
					}),
				)

			// Aggregate states are bytes no client can read; leave them out before the first run.
			// Managed warehouse tables are wrapped in org-scoped subqueries where PREWHERE is illegal.
			const guarded = guardSelectStar(params.sql)
			const prewhereFixed = rewritePrewhere(guarded?.sql ?? params.sql)
			const sql = prewhereFixed?.sql ?? guarded?.sql ?? params.sql
			const initial = [...(guarded?.rewrites ?? []), ...(prewhereFixed?.rewrites ?? [])]

			// A raw attribute scan too large for the time limit fails now, naming a window that fits.
			const scan = attributeScanOf(sql, {
				startTime: st,
				endTime: et,
				applied: WINDOW_MACRO.test(identifierText(sql)),
			})
			const budget = scan === undefined ? undefined : yield* checkAttributeScanBudget(scan)
			if (scan !== undefined && budget?.refusal !== undefined) {
				const { message, window } = budget.refusal
				const next = narrowedRunSql(params, scan.literalWindow, window)
				return yield* new McpInvalidInputError({
					message,
					parameter: scan.literalWindow ? "sql" : "start_time",
					...Option.match(Option.fromUndefinedOr(next), {
						onNone: () => undefined,
						onSome: (next) => ({ next: [next] }),
					}),
				})
			}

			// An unbounded trace-id lookup reads through `trace_index`. If the warehouse cannot
			// analyse that form (the predicate sits where `ServiceName` is not in scope), the
			// query runs as written; any other failure is the seek's to report.
			const seeked = withTraceIndexSeek(sql)
			const run =
				seeked === undefined
					? runFixing(sql, initial)
					: runFixing(seeked, initial).pipe(
							Effect.catchIf(
								(failure) => isInvalidSql(failure.error),
								() => runFixing(sql, initial),
							),
						)

			const { rows, columns, rowCount, expandedSql, rewrites } = yield* run.pipe(
				Effect.mapError(({ error, sql, rewrites }) =>
					// Macro/safety failures (a missing `$__orgFilter` above all) are caller-fixable.
					isRawSqlRefusal(error)
						? new McpInvalidInputError({
								message: withRewriteNote(
									`SQL rejected (${error.code}): ${error.message}${
										error.code === "MissingOrgFilter" ? `\n\n${orgFilterHint(sql)}` : ""
									}`,
									rewrites,
								),
								parameter: "sql",
								example: RUN_SQL_EXAMPLE,
							})
						: callerSqlAsInvalidInput(
								error,
								// Execution failures surface the warehouse message so the agent can fix the SQL,
								// plus the real table (or column) names when the one it named does not exist:
								// the warehouse message never says what they are.
								withAliasHintOnCorrelated(
									withRollupHintOnBudget(
										withColumnListOnUnknownColumn(sql)(
											withTableListOnUnknownTable(
												withCallerErrorText(rewrites)(
													toMcpQueryError("run_sql")(error),
												),
												sql,
											),
										),
									),
								),
							),
				),
			)

			// `limit` only lowers the fetch; the render cap keeps a wide result out of the context.
			const rendered = rows.slice(
				0,
				Num.ReducerMin.combine(limit ?? MAX_RENDERED_ROWS, MAX_RENDERED_ROWS),
			)
			const maxCellChars = Num.ReducerMin.combine(
				MAX_CELL_CHARS,
				Num.ReducerMax.combine(10, Num.round(params.max_cell_chars ?? DEFAULT_CELL_CHARS, 0)),
			)
			return {
				rowCount,
				columns: [...columns],
				rows: Arr.map(rendered, (row) =>
					Rec.fromEntries(Arr.map(Rec.toEntries(row), ([k, v]) => [k, toJson(v)])),
				),
				truncated: rowCount > rendered.length,
				timeRange: { start: st, end: et },
				maxCellChars,
				windowApplied: usesWindow(expandedSql, st, et),
				...(rowCount >= MAX_RAW_SQL_RESULT_ROWS &&
				limit === undefined &&
				!limitedWithinCap(params.sql)
					? { atRowCap: true }
					: undefined),
				...Option.match(Option.fromUndefinedOr(limit), {
					onNone: () => undefined,
					onSome: (limit) => ({ limit }),
				}),
				...(rewrites.length === 0 ? undefined : { rewrites: [...rewrites] }),
				...(params.show_sql === true ? { expandedSql } : undefined),
				...(rowCount === 0 ? managedOnlyTablesOf(sql) : undefined),
			}
		}),
		render: (output) => {
			const notices = [
				...(output.limit !== undefined && output.rowCount >= output.limit
					? [`Stopped at limit=${output.limit}, so more rows may exist.`]
					: []),
				...(output.atRowCap === true
					? [
							`Stopped at the ${MAX_RAW_SQL_RESULT_ROWS}-row cap, so more rows may exist; aggregate or add a LIMIT to see all of them.`,
						]
					: []),
				...Arr.map(output.rewrites ?? [], (r) =>
					r.reason === undefined
						? `Ran with \`${r.to}\` for \`${r.from}\`, which is not a column here; use \`${r.to}\` directly.`
						: `Ran with \`${r.to}\` for \`${r.from}\`: ${r.reason}.`,
				),
				...(hasUnsafeInteger(output.rows)
					? [
							"Some integers exceed 2^53 and lost their last digits in transit; select them as toString(col) for exact values.",
						]
					: []),
			]
			return {
				title: "SQL result",
				scope: [
					[
						"Time range",
						output.windowApplied !== false
							? `${output.timeRange.start} to ${output.timeRange.end}`
							: "set by the SQL (no $__timeFilter/$__startTime/$__endTime macro)",
					],
					["Rows", String(output.rowCount)],
					["Columns", String(output.columns.length)],
				],
				...(output.rowCount === 0
					? {
							empty: {
								message: "No rows returned.",
								...Option.match(Option.fromUndefinedOr(output.managedOnlyTables), {
									onNone: () => undefined,
									onSome: (managedOnlyTables) => ({
										hints: [
											`${Arr.join(managedOnlyTables, ", ")} is filled only in Maple's managed warehouse; if this org runs its own ClickHouse, run_sql reads that cluster, where it stays empty.${
												Arr.contains(managedOnlyTables, "search_console_daily")
													? " search_console_queries and search_console_pages read it on any setup."
													: ""
											}`,
										],
									}),
								}),
							},
						}
					: undefined),
				blocks: [
					...(output.rowCount === 0
						? []
						: [
								doc.table(
									[...output.columns],
									Arr.map(output.rows, (row) =>
										Arr.map(output.columns, (col) =>
											cellToString(row[col], output.maxCellChars),
										),
									),
								),
							]),
					...(output.expandedSql === undefined ? [] : [doc.code("sql", output.expandedSql)]),
				],
				...(notices.length === 0 ? undefined : { notices }),
				...(output.truncated
					? {
							truncation: {
								shown: output.rows.length,
								total: output.rowCount,
								noun: "rows (refine with LIMIT or filters)",
							},
						}
					: undefined),
			}
		},
	})
}
