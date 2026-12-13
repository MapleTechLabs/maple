import { imul } from "@maple/math"
import { splitTerminalClauses } from "@maple-dev/effect-orm/sql"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { codeUnitAt, indexOfFrom } from "@maple/strings"

/**
 * Cap traced SQL at 16 KB. OTel's default attribute size limit is 32 KB, and
 * 16 KB covers the overwhelming majority of compiled DSL queries while leaving
 * headroom for other span attributes. Logs use a tighter cap.
 */
export const SQL_TRACE_MAX = 16_384
export const SQL_LOG_MAX = 1_000

export const truncateSql = (s: string, maxLen: number) =>
	s.length > maxLen ? Str.slice(0, maxLen)(s) + "...[truncated]" : s

/** A heredoc tag is short; the scan never looks further ahead for one. */
const MAX_TAG = 130

const isDigit = (c: number): boolean => c >= 48 && c <= 57
/** `[A-Za-z0-9_]` */
const isIdentStart = (c: number): boolean =>
	(c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95
/** The server reads `$` inside a bare identifier as part of it, so `a$t$` never opens a heredoc. */
const isIdentPart = (c: number): boolean => isIdentStart(c) || c === 36
/** `[A-Za-z0-9_.]` */
const isNumberChar = (c: number): boolean => isIdentStart(c) || c === 46

/** Past a quoted run opened at `i`: `\` escapes and a doubled quote stay inside; unclosed runs to the end. */
const quotedEnd = (sql: string, i: number, quoteCode: number): number => {
	const len = sql.length
	let j = Num.increment(i)
	while (j < len) {
		const c = codeUnitAt(sql, j)
		if (c === 92 /* \ */) j = Num.sum(j, 2)
		else if (c === quoteCode && codeUnitAt(sql, Num.increment(j)) === quoteCode) j = Num.sum(j, 2)
		else if (c === quoteCode) return Num.increment(j)
		else j = Num.increment(j)
	}
	return len
}

/** Past a block comment opened at `i`, nested as the server nests them; unclosed runs to the end. */
const blockCommentEnd = (sql: string, i: number): number => {
	const len = sql.length
	let depth = 1
	let j = Num.sum(i, 2)
	while (j < len && depth > 0) {
		const c = codeUnitAt(sql, j)
		const next = codeUnitAt(sql, Num.increment(j))
		if (c === 47 /* / */ && next === 42 /* * */) {
			depth = Num.increment(depth)
			j = Num.sum(j, 2)
		} else if (c === 42 /* * */ && next === 47 /* / */) {
			depth = Num.decrement(depth)
			j = Num.sum(j, 2)
		} else j = Num.increment(j)
	}
	return depth > 0 ? len : j
}

/**
 * SQL with every string and numeric literal replaced by `?`, for traces and logs: the values are
 * customer data (search text, ids, emails). A left-to-right scan of the server's own token forms:
 * comments (`--`, `#`, `//`, nested block comments) are dropped, strings and heredocs become `?`,
 * a number in any notation (`0x`, `0b`, `1_000`, `1.5e3`) becomes `?`, quoted identifiers stay,
 * and anything unclosed runs to the end. A pure lexer, so it uses local indices.
 */
export const redactSqlLiterals = (sql: string): string => {
	const len = sql.length
	const parts: string[] = []
	let chunkStart = 0
	let i = 0

	const replace = (end: number, replacement: string): void => {
		if (i > chunkStart) parts.push(Str.slice(chunkStart, i)(sql))
		parts.push(replacement)
		i = end
		chunkStart = end
	}

	while (i < len) {
		const c = codeUnitAt(sql, i)
		const next = codeUnitAt(sql, Num.increment(i))
		if (c === 45 /* - */ && next === 45 /* - */) {
			const nl = indexOfFrom(sql, "\n", i)
			replace(nl === -1 ? len : nl, "--")
		} else if (c === 47 /* / */ && next === 47 /* / */) {
			const nl = indexOfFrom(sql, "\n", i)
			replace(nl === -1 ? len : nl, "//")
		} else if (c === 35 /* # */) {
			const nl = indexOfFrom(sql, "\n", i)
			replace(nl === -1 ? len : nl, "#")
		} else if (c === 47 /* / */ && next === 42 /* * */) {
			replace(blockCommentEnd(sql, i), "/* */")
		} else if (c === 39 /* ' */) {
			replace(quotedEnd(sql, i, 39), "?")
		} else if (c === 34 /* " */ || c === 96 /* ` */) {
			i = quotedEnd(sql, i, c)
		} else if (c === 36 /* $ */) {
			const tagLimit = Num.ReducerMin.combine(len, Num.sum(i, MAX_TAG))
			let k = Num.increment(i)
			while (k < tagLimit && isIdentStart(codeUnitAt(sql, k))) k = Num.increment(k)
			if (k < tagLimit && codeUnitAt(sql, k) === 36 /* $ */) {
				const tagEnd = Num.increment(k)
				const tag = Str.slice(i, tagEnd)(sql)
				const close = indexOfFrom(sql, tag, tagEnd)
				replace(close === -1 ? len : Num.sum(close, tag.length), "?")
			} else {
				i = Num.increment(i)
			}
		} else if (isDigit(c)) {
			// Hex and binary have no exponent, so their `e` is a digit, never a sign's anchor.
			const radix = c === 48 /* 0 */ && (next === 120 || next === 88 || next === 98 || next === 66)
			let j = Num.increment(i)
			while (j < len) {
				const d = codeUnitAt(sql, j)
				const prev = codeUnitAt(sql, Num.decrement(j))
				const exponentSign =
					!radix &&
					(d === 43 /* + */ || d === 45) /* - */ &&
					(prev === 101 /* e */ || prev === 69) /* E */
				if (isNumberChar(d) || exponentSign) j = Num.increment(j)
				else break
			}
			replace(j, "?")
		} else if (isIdentStart(c)) {
			let j = Num.increment(i)
			while (j < len && isIdentPart(codeUnitAt(sql, j))) j = Num.increment(j)
			i = j
		} else {
			i = Num.increment(i)
		}
	}

	if (parts.length === 0) return sql
	if (chunkStart < len) parts.push(Str.slice(chunkStart, len)(sql))
	return Arr.join(parts, "")
}

/**
 * Stable 32-bit FNV-1a hash over SQL with literals and numbers normalized. Lets
 * the same query with different params group together in trace search.
 */
export const fingerprintSql = (s: string): string => {
	const normalized = Str.replace(/\b\d+\b/g, "?")(Str.replace(/'[^']*'/g, "'?'")(s))
	let h = 0x811c9dc5
	for (let i = 0; i < normalized.length; i = Num.increment(i)) {
		h ^= codeUnitAt(normalized, i)
		h = imul(h, 0x01000193)
	}
	return Str.padStart(8, "0")((h >>> 0).toString(16))
}

/**
 * The SQL verb and primary table of a statement, plus the OTEL
 * `db.query.summary` composed from them.
 */
export interface SqlSummary {
	/** `db.operation.name` — the uppercased leading verb ("SELECT"), or `""`. */
	readonly operation: string
	/** `db.collection.name` — the first table named after from/into/update/join/table, or `""`. */
	readonly collection: string
	/** `db.query.summary` — `"{operation} {collection}"`, either part omitted when empty. */
	readonly summary: string
}

/**
 * Leading verb. Mirrors the RE2 `extract(stmt, '^\\s*(\\w+)')` on the read side —
 * `\w` is `[0-9A-Za-z_]` in both engines. Exported so the parity test can assert
 * this exact pattern still appears in the ClickHouse fragment.
 */
export const SQL_VERB_RE = /^\s*(\w+)/

/**
 * First table named by a from/into/update/join/table clause. The optional `\W`
 * skips one quote/bracket so `from "alert_rules"` yields `alert_rules`. The `i`
 * flag stands in for RE2's inline `(?i)`. Exported for the parity test.
 */
export const SQL_TABLE_RE = /(?:from|into|update|join|table)\s+\W?([\w.]+)/i

/**
 * Derive `db.operation.name` / `db.collection.name` / `db.query.summary` from raw
 * statement text, for instrumentation that only learns the SQL after the fact
 * (the drizzle `logger` fires while the DB span is already open).
 *
 * MUST stay behaviourally identical to `derivedStatementSummarySql` in
 * `@maple/domain/tinybird/db-query-shape-sql` — that fragment is what the
 * warehouse derives a shape label with when `db.query.summary` is ABSENT, and
 * the emitted summary takes precedence over it. If the two disagree, every
 * existing shape in `service_map_db_query_shapes_hourly` forks into a duplicate
 * at the moment we start emitting. `summarize-sql.test.ts` pins the parity.
 */
export const summarizeSql = (sql: string): SqlSummary => {
	if (sql === "") return { operation: "", collection: "", summary: "" }
	const operation = Str.toUpperCase(SQL_VERB_RE.exec(sql)?.[1] ?? "")
	const collection = SQL_TABLE_RE.exec(sql)?.[1] ?? ""
	const summary = Str.trim(`${operation}${collection === "" ? "" : ` ${collection}`}`)
	return { operation, collection, summary }
}

/**
 * Drop a statement's `FORMAT` clause (any format, not just the `FORMAT JSON`
 * the DSL emits) and trailing `;`, keeping any `SETTINGS`.
 *
 * The executor no longer needs this — it settles terminal clauses from the
 * backend dialect before the driver sees the statement. This is for callers
 * that hold compiled SQL as text and hand it straight to a ClickHouse client,
 * which sets the wire format itself and rejects a statement carrying its own.
 */
export const normalizeSqlForClickHouseClient = (sql: string): string => {
	const terminal = splitTerminalClauses(sql)
	return terminal.settings === undefined ? terminal.body : `${terminal.body}\n${terminal.settings}`
}
