import { Array as Arr, Number as Num, Option, String as Str } from "effect"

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
const TIME_NAME_RE = /\b(?:Timestamp|TimestampTime)\b/i
/** What stands before a lambda's arrow: `(a, b)` or a single name. */
const LAMBDA_PARAMETERS_RE = /(?:\([^()]*\)|\b\w+)$/
const LOGS_CTE_RE = /\blogs\s+AS\s*\(/i
const QUERY_START_RE = /^\(\s*(?:SELECT|WITH)\b/i
const LOGS_ONLY_RE = /\bFROM\s+logs\s+(?:PREWHERE|WHERE)\b/i
const OTHER_SOURCE_RE = /\b(?:JOIN|UNION|INTERSECT|EXCEPT)\b/i

/** Whether a lambda names a parameter `Timestamp`. Takes masked SQL, where comments are blank. */
const lambdaTakesTime = (masked: string): boolean =>
	Arr.some(Arr.dropRight(Str.split("->")(masked), 1), (before) =>
		Option.exists(Str.match(LAMBDA_PARAMETERS_RE)(Str.trimEnd(before)), ([parameters]) =>
			TIME_NAME_RE.test(parameters),
		),
	)

/** The clauses of the query level holding `index`, with everything in nested parentheses blanked. */
const enclosingLevel = (masked: string, index: number): string => {
	let start = 0
	let depth = 0
	for (let i = Num.decrement(index); i >= 0; i = Num.decrement(i)) {
		const c = masked[i]
		if (c === ")") depth = Num.increment(depth)
		else if (c === "(" && depth > 0) depth = Num.decrement(depth)
		else if (c === "(" && QUERY_START_RE.test(Str.slice(i)(masked))) {
			start = Num.increment(i)
			break
		}
	}
	let level = ""
	depth = 0
	for (let i = start; i < masked.length; i = Num.increment(i)) {
		const c = masked[i] ?? ""
		if (c === ")" && depth === 0) break
		if (c === ")") depth = Num.decrement(depth)
		level = `${level}${depth === 0 ? c : " "}`
		if (c === "(") depth = Num.increment(depth)
	}
	return level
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
	if (column !== "Timestamp" || !LOGS_ONLY_RE.test(masked) || LOGS_CTE_RE.test(masked)) return ""
	if (QUOTED_NAME_RE.test(source) || lambdaTakesTime(masked)) return ""
	if (TIME_ALIAS_RE.test(source) || TIME_ALIAS_RE.test(masked)) return ""
	const level = enclosingLevel(masked, index)
	if (!LOGS_ONLY_RE.test(level) || OTHER_SOURCE_RE.test(level)) return ""
	const bucket = (value: string) => `toStartOfFiveMinutes(${value})`
	return (
		` AND TimestampTime >= ${startLiteral} AND TimestampTime <= ${endLiteral}` +
		` AND ${bucket(column)} >= ${bucket(startLiteral)} AND ${bucket(column)} <= ${bucket(endLiteral)}`
	)
}
