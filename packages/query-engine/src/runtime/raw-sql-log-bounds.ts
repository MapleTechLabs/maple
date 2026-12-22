import { Number as Num, Option, String as Str } from "effect"

// `logs` is partitioned by `TimestampTime` and sorted by `(OrgId, 5-minute bucket, ServiceName,
// Timestamp)`. A filter on `Timestamp` alone prunes neither: ClickHouse binds it to the last key
// column, so a 5-minute alert window reads the org's logs for every retained day.

/** Each macro rescans the query, so a huge generated one keeps its plain filter. */
const MAX_REWRITE_SQL_LENGTH = 8_000

// Tested on the unmasked SQL, since masking blanks quoted names. Any hit skips the rewrite, so a
// match inside a literal or comment only costs the pruning.
const QUOTED_NAME_RE = /["`](?:Timestamp|TimestampTime|logs)["`]/i
/** `Timestamp` as an alias, which a filter on the column would then read. */
const TIME_ALIAS_RE =
	/(?:[)\]}'"`]\s*|\*\/\s*|\b(?!(?:SELECT|DISTINCT|AND|OR|NOT|BY|WHERE|PREWHERE|HAVING|WHEN|THEN|ELSE|CASE|BETWEEN|IN|LIKE|ILIKE)\b)\w+\s+)(?:Timestamp|TimestampTime)\b/i
const LOGS_CTE_RE = /\blogs\s+AS\s*\(/i
const QUERY_START_RE = /^\(\s*(?:SELECT|WITH)\b/i
/** What may stand before a parenthesis that only groups conditions. Anything else is a call or a list. */
const GROUPING_RE = /(?:\b(?:AND|OR|NOT|WHERE|PREWHERE)|\()$/i
const LOGS_CONDITION_RE = /\bFROM\s+logs\s+(?:PREWHERE|WHERE)\b/i
const LATER_CLAUSE_RE = /\b(?:SELECT|GROUP|HAVING|WINDOW|QUALIFY|ORDER|LIMIT|OFFSET|SETTINGS)\b/i
const OTHER_SOURCE_RE = /\b(?:JOIN|UNION|INTERSECT|EXCEPT)\b/i

/**
 * Where the query level holding `index` starts, or undefined when `index` is inside a call or a
 * list on the way there: a lambda body, `countIf(…)`, or a subquery spelled in a way not known here.
 */
const levelStart = (masked: string, index: number): number | undefined => {
	let depth = 0
	for (let i = Num.decrement(index); i >= 0; i = Num.decrement(i)) {
		const c = masked[i]
		if (c === ")") depth = Num.increment(depth)
		else if (c === "(" && depth > 0) depth = Num.decrement(depth)
		else if (c === "(") {
			if (QUERY_START_RE.test(Str.slice(i)(masked))) return Num.increment(i)
			if (!GROUPING_RE.test(Str.slice(-9)(Str.trimEnd(Str.slice(0, i)(masked))))) return undefined
		}
	}
	return 0
}

/** The query level from `start`, position for position, with nested parentheses blanked. */
const levelFrom = (masked: string, start: number): string => {
	let level = ""
	let depth = 0
	for (let i = start; i < masked.length; i = Num.increment(i)) {
		const c = masked[i] ?? ""
		if (c === ")" && depth === 0) break
		if (c === ")") depth = Num.decrement(depth)
		level = `${level}${depth === 0 ? c : " "}`
		if (c === "(") depth = Num.increment(depth)
	}
	return level
}

/** Whether the macro at `index` is a condition in the WHERE or PREWHERE of a query over `logs` alone. */
const filtersLogs = (masked: string, index: number): boolean => {
	const start = levelStart(masked, index)
	if (start === undefined) return false
	const level = levelFrom(masked, start)
	const before = Str.slice(0, Num.subtract(index, start))(level)
	return Option.exists(
		Str.match(LOGS_CONDITION_RE)(before),
		(found) =>
			!LATER_CLAUSE_RE.test(Str.slice(Num.sum(found.index ?? 0, found[0].length))(before)) &&
			!OTHER_SOURCE_RE.test(level),
	)
}

/**
 * Conditions that `Timestamp` in `[start, end]` already implies, spelled so ClickHouse prunes days
 * and 5-minute buckets. Empty unless the macro at `index` filters a query that reads only `logs`.
 */
export const logTimeBounds = (
	source: string,
	masked: string,
	index: number,
	column: string,
	startLiteral: string,
	endLiteral: string,
): string => {
	if (source.length > MAX_REWRITE_SQL_LENGTH) return ""
	if (column !== "Timestamp" || LOGS_CTE_RE.test(masked) || QUOTED_NAME_RE.test(source)) return ""
	if (TIME_ALIAS_RE.test(source) || TIME_ALIAS_RE.test(masked)) return ""
	if (!filtersLogs(masked, index)) return ""
	const bucket = (value: string) => `toStartOfFiveMinutes(${value})`
	return (
		` AND TimestampTime >= ${startLiteral} AND TimestampTime <= ${endLiteral}` +
		` AND ${bucket(column)} >= ${bucket(startLiteral)} AND ${bucket(column)} <= ${bucket(endLiteral)}`
	)
}
