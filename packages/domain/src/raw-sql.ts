import { Number as Num, Option, Schema, Array as Arr, String as Str } from "effect"
import { maskLiteralsAndComments } from "@maple-dev/effect-orm/sql"

/** Blanks literals and comments, keeping positions, so text searches only see SQL. */
export { maskLiteralsAndComments }

// The static half of raw-SQL validation: everything that can be decided from the
// query text alone, without an org, a time window, or a granularity.
//
// It lives here rather than in the query engine because the same rules have to
// be applied by every surface that accepts user SQL — the execute route, the MCP
// widget tools, the dashboard and alert editors — and each one that reimplements
// a subset of them accepts queries the others reject. Macro *expansion* stays in
// `prepareRawSql`, which is the only caller with the runtime values to do it.

export const MAX_RAW_SQL_LENGTH = 32_768
export const MAX_RAW_SQL_RESULT_ROWS = 1_000
export const MAX_RAW_SQL_RESULT_BYTES = 5_000_000
export const MAX_RAW_SQL_CELL_LENGTH = 64_000
export const MAX_RAW_SQL_ALERT_GROUPS = 100
export const MAX_RAW_SQL_GROUP_KEY_LENGTH = 256

/**
 * What a raw query is being validated for. `dashboard` is authoring a widget and
 * `alert` a rule: both rerun unattended, so both must bound their time range.
 * `interactive` is one-off execution (run_sql, and widgets saved before the rule).
 */
export type RawSqlWorkload = "interactive" | "dashboard" | "alert"

export type RawSqlIssueCode =
	| "MissingOrgFilter"
	| "InvalidMacro"
	| "DisallowedStatement"
	| "DisallowedFunction"
	| "MultipleStatements"
	| "UnresolvedMacro"
	| "ResourceLimit"

export interface RawSqlIssue {
	readonly code: RawSqlIssueCode
	readonly message: string
}

/** Macro argument: a column identifier, optionally table-qualified. */
export const COLUMN_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_.]*$/

const DENY_LIST = [
	"INSERT",
	"UPDATE",
	"DELETE",
	"DROP",
	"ALTER",
	"TRUNCATE",
	"RENAME",
	"ATTACH",
	"DETACH",
	"CREATE",
	"GRANT",
	"REVOKE",
	"OPTIMIZE",
	"KILL",
] as const

export const DENY_LIST_RE = new RegExp(`\\b(${Arr.join(DENY_LIST, "|")})\\b`, "i")

/**
 * `INTO OUTFILE` is a SELECT terminal clause, so it slips past the deny list's
 * statement-keyword check while asking the server to write a file.
 */
export const INTO_OUTFILE_RE = /\bINTO\s+OUTFILE\b/i

/**
 * Table functions that read only generated, in-memory data and reach nothing
 * outside the query, so they are the one call form allowed in a table position.
 *
 * Everything else written as `name(...)` after FROM/JOIN reaches outside this
 * warehouse: `url`, `s3`, `remote`, `file`, `mysql`, `loop`, `view`, and the
 * many lake-format and object-store readers ClickHouse keeps adding. On BYO and
 * self-hosted clusters that is a working SSRF/file-read primitive with the
 * response handed back as rows, untouched by per-org credentials or the row cap.
 *
 * An allow list is the only shape that cannot go stale: a new reader family is
 * refused the day it lands, with no regex to keep in step. The check runs over a
 * token stream (comments stripped, strings and quoted identifiers lexed), so a
 * quoted, commented or cased spelling of a blocked name resolves to the same
 * token. That only holds while the lexer and the server agree on what is code,
 * which `unlexableSyntaxIssue` enforces before any of this runs.
 */
const ALLOWED_TABLE_FUNCTIONS = new Set(["numbers", "generateseries"])

// Defense in depth: known readers are refused as a call in ANY position, so a
// table position the walker misses still cannot reach them. Families are
// prefixes (ClickHouse suffixes them: `icebergS3Cluster`); the rest are exact
// because they prefix real scalars (`URLHash`, `hiveHash`, `generateRandomStructure`).
// `file` is also a scalar, and it reads the server's files, so it stays here.
const READER_PREFIXES = [
	"iceberg",
	"deltalake",
	"hudi",
	"paimon",
	"s3",
	"cosn",
	"oss",
	"gcs",
	"azureblobstorage",
	"hdfs",
	"remote",
	"cluster",
	"mysql",
	"postgresql",
	"mongodb",
	"redis",
	"sqlite",
	"odbc",
	"jdbc",
	"executable",
	"arrowflight",
	"ytsaurus",
	"mergetree",
]
const READER_NAMES = new Set([
	"url",
	"urlcluster",
	"file",
	"filecluster",
	"input",
	"dictionary",
	"hive",
	"merge",
	"loop",
	"view",
	"generaterandom",
	"timeseriesdata",
	"timeseriesmetrics",
	"timeseriestags",
	"primes",
	"filesystem",
	"eval",
	"arrowstream",
	"prometheusquery",
	"prometheusqueryrange",
	"timeseriessamples",
	"timeseriesselector",
	"viewexplain",
	"viewifpermitted",
	"fuzzjson",
	"fuzzquery",
])
export const isReaderName = (name: string): boolean =>
	READER_NAMES.has(name) || Arr.some(READER_PREFIXES, (prefix) => Str.startsWith(prefix)(name))

interface SqlToken {
	readonly v: string
	readonly ident: boolean
	/** Written in quotes, so it is a name wherever it stands and never a keyword. */
	readonly quoted?: true
	readonly start: number
	readonly end: number
}

const IDENT_START_RE = /[A-Za-z_]/
const IDENT_PART_RE = /[A-Za-z0-9_]/
// Identifier quotes, including the Unicode double quotes ClickHouse accepts.
const QUOTE_CLOSE = new Map([
	["`", "`"],
	['"', '"'],
	["“", "”"],
])
const SPACE_RE = /\s/
const HEX2_RE = /^[0-9A-Fa-f]{2}$/
// ClickHouse decodes these escapes in a quoted identifier; any other `\c` keeps its backslash.
const IDENT_ESCAPES = new Map([
	["\\", "\\"],
	["'", "'"],
	['"', '"'],
	["`", "`"],
	["/", "/"],
	["=", "="],
	["b", "\b"],
	["f", "\f"],
	["n", "\n"],
	["r", "\r"],
	["t", "\t"],
	["0", "\0"],
	["a", "\x07"],
	["v", "\v"],
	["e", "\x1b"],
])

const charAt = (text: string, index: number): string => Option.getOrElse(Str.charAt(text, index), () => "")

const indexFrom = (text: string, search: string, from: number): number =>
	Option.match(Str.indexOf(search)(Str.slice(from)(text)), {
		onNone: () => -1,
		onSome: (offset) => Num.sum(from, offset),
	})

/**
 * ClickHouse SQL as significant tokens: whitespace, `--`/`#`/`/* *\/` comments and
 * string literals dropped; identifiers (quoted or bare) lowercased; every other
 * character its own single-char token so a `(`'s left neighbour is always known.
 * A pure lexer, so it uses local indices rather than Effect primitives.
 */
const tokenizeSql = (sql: string): ReadonlyArray<SqlToken> => lexSql(sql).tokens

/** What `markStrings` leaves where a string literal stood: no identifier or operator is spelled this way. */
const STRING_TOKEN = "'"

interface LexedSql {
	readonly tokens: ReadonlyArray<SqlToken>
	/** A block comment opens another before it closes; the server nests them, this lexer does not. */
	readonly nestedComment: boolean
	/** A quoted identifier holds a backslash, which the server decodes by rules this lexer only approximates. */
	readonly escapedIdentifier: boolean
}

function lexSql(sql: string, markStrings = false): LexedSql {
	const tokens: Array<SqlToken> = []
	const n = sql.length
	let nestedComment = false
	let escapedIdentifier = false
	let i = 0
	while (i < n) {
		const c = charAt(sql, i)
		if (SPACE_RE.test(c)) {
			i = Num.increment(i)
		} else if ((c === "-" && charAt(sql, Num.increment(i)) === "-") || c === "#") {
			const nl = indexFrom(sql, "\n", i)
			i = nl === -1 ? n : nl
		} else if (c === "/" && charAt(sql, Num.increment(i)) === "*") {
			const end = indexFrom(sql, "*/", Num.sum(i, 2))
			// Through the closing `*`: in `/*/*/` the inner open shares it.
			const close = end === -1 ? n : Num.increment(end)
			if (Str.includes("/*")(Str.slice(Num.sum(i, 2), close)(sql))) nestedComment = true
			i = end === -1 ? n : Num.sum(end, 2)
		} else if (c === "'") {
			const start = i
			i = Num.increment(i)
			while (i < n) {
				const d = charAt(sql, i)
				if (d === "\\") {
					i = Num.sum(i, 2)
				} else if (d === "'" && charAt(sql, Num.increment(i)) === "'") {
					// A doubled quote escapes itself.
					i = Num.sum(i, 2)
				} else if (d === "'") {
					i = Num.increment(i)
					break
				} else {
					i = Num.increment(i)
				}
			}
			if (markStrings) tokens.push({ v: STRING_TOKEN, ident: false, start, end: i })
		} else if (QUOTE_CLOSE.has(c)) {
			const start = i
			const close = QUOTE_CLOSE.get(c) ?? c
			i = Num.increment(i)
			let body = ""
			while (i < n) {
				const d = charAt(sql, i)
				if (d === "\\") {
					escapedIdentifier = true
					// Decoded as the server does, so `\x73ystem` and `sys\Ntem` both read as `system`.
					const e = charAt(sql, Num.increment(i))
					const hex = Str.slice(Num.sum(i, 2), Num.sum(i, 4))(sql)
					if ((e === "x" || e === "X") && HEX2_RE.test(hex)) {
						body = `${body}${String.fromCharCode(Number.parseInt(hex, 16))}`
						i = Num.sum(i, 4)
					} else {
						body = `${body}${e === "N" ? "" : (IDENT_ESCAPES.get(e) ?? `\\${e}`)}`
						i = Num.sum(i, 2)
					}
				} else if (d === close) {
					if (close !== "”" && charAt(sql, Num.increment(i)) === close) {
						body = `${body}${d}`
						i = Num.sum(i, 2)
					} else {
						i = Num.increment(i)
						break
					}
				} else {
					body = `${body}${d}`
					i = Num.increment(i)
				}
			}
			tokens.push({ v: Str.toLowerCase(body), ident: true, quoted: true, start, end: i })
		} else if (IDENT_START_RE.test(c)) {
			let j = Num.increment(i)
			while (j < n && IDENT_PART_RE.test(charAt(sql, j))) j = Num.increment(j)
			tokens.push({ v: Str.toLowerCase(Str.slice(i, j)(sql)), ident: true, start: i, end: j })
			i = j
		} else {
			tokens.push({ v: c, ident: false, start: i, end: Num.increment(i) })
			i = Num.increment(i)
		}
	}
	return { tokens, nestedComment, escapedIdentifier }
}

// Keywords that end the FROM list, so a later comma no longer introduces a table.
// FINAL, SAMPLE, ON and USING qualify one item; a comma after them is a new table.
const CLAUSE_BOUNDARY = new Set([
	"where",
	"prewhere",
	"group",
	"order",
	"having",
	"limit",
	"offset",
	"settings",
	"union",
	"except",
	"intersect",
	"window",
	"qualify",
	"format",
	"into",
	"select",
	"with",
])

/**
 * The first disallowed table function, or null. Any known reader called anywhere
 * is refused. Beyond that, a table source is a token right after FROM/JOIN, a
 * comma in the FROM list, or a `(` in either position; when it is
 * an identifier immediately followed by `(` it is a table function, and only the
 * in-memory generators are allowed. `FROM (SELECT ...)` is a subquery, a bare
 * `FROM traces` a table, and `urlHash(...)` or `EXTRACT(x FROM y)` sit in an
 * expression (inside a call paren), never in a table position.
 */
export const disallowedTableFunction = (sql: string): string | null => {
	const source = disallowedTableSource(tokenizeSql(sql))
	return source === STRING_TOKEN ? null : source
}

/**
 * Whether a string literal stands where a table goes (`FROM 'orders'`, after JOIN or a FROM-list
 * comma). ClickHouse reads it as a table name, or as a file path where it reads files.
 */
export const hasStringTableSource = (sql: string): boolean =>
	disallowedTableSource(lexSql(sql, true).tokens) === STRING_TOKEN

/** The walk behind both: a disallowed table function's name, or `STRING_TOKEN` for a literal as a table. */
const disallowedTableSource = (tokens: ReadonlyArray<SqlToken>): string | null => {
	const parenKind: Array<"call" | "sub" | "group"> = []
	// The enclosing FROM list survives a paren: a subquery closing must not end it.
	const outerFromList: Array<number> = []
	let depth = 0
	let armed = false
	let fromListDepth = -1
	for (let i = 0; i < tokens.length; i = Num.increment(i)) {
		const t = tokens[i]
		if (t === undefined) continue
		if (!t.ident) {
			if (t.v === STRING_TOKEN && armed) return STRING_TOKEN
			if (t.v === "(") {
				const prev = tokens[Num.decrement(i)]
				const next = tokens[Num.increment(i)]
				// FROM-first queries (`(FROM t SELECT ...)`) are subqueries too.
				const sub =
					next?.ident === true && (next.v === "select" || next.v === "with" || next.v === "from")
				const call = prev?.ident === true && prev.v !== "in" && !armed
				parenKind.push(sub ? "sub" : call ? "call" : "group")
				depth = Num.increment(depth)
				outerFromList.push(fromListDepth)
				// A subquery opens its own FROM list; `FROM (x(...))` keeps the table position.
				if (sub) armed = false
			} else if (t.v === ")") {
				parenKind.pop()
				depth = Num.decrement(depth)
				fromListDepth = outerFromList.pop() ?? -1
				armed = false
			} else if (t.v === "[") {
				// An array literal or subscript: its commas separate values, never tables.
				parenKind.push("group")
				depth = Num.increment(depth)
				outerFromList.push(fromListDepth)
				armed = false
			} else if (t.v === "]") {
				parenKind.pop()
				depth = Num.decrement(depth)
				fromListDepth = outerFromList.pop() ?? -1
				armed = false
			} else if (t.v === "," && depth === fromListDepth) {
				armed = true
			} else {
				armed = false
			}
			continue
		}
		const after = tokens[Num.increment(i)]
		if (after !== undefined && !after.ident && after.v === "(" && isReaderName(t.v)) return t.v
		// `WITH FILL FROM expr` and `ARRAY JOIN expr` take an expression, not a table.
		const prevTok = tokens[Num.decrement(i)]
		const prev2Tok = tokens[Num.subtract(i, 2)]
		const prev3Tok = tokens[Num.subtract(i, 3)]
		const prev = prevTok?.v ?? ""
		const isWithFillFrom =
			t.v === "from" &&
			prevTok?.ident === true &&
			prevTok.quoted !== true &&
			prevTok.v === "fill" &&
			prev2Tok?.ident === true &&
			prev2Tok.quoted !== true &&
			prev2Tok.v === "with" &&
			!(prev3Tok?.ident === true && prev3Tok.quoted !== true && prev3Tok.v === "as") &&
			prev3Tok?.v !== "."
		const isArrayJoin =
			t.v === "join" &&
			prevTok?.ident === true &&
			prevTok.quoted !== true &&
			prevTok.v === "array" &&
			!(prev2Tok?.ident === true && prev2Tok.quoted !== true && prev2Tok.v === "as") &&
			prev2Tok?.v !== "."
		// A quoted `from` or `join` is a column or alias, not the keyword.
		if (t.quoted !== true && ((t.v === "from" && !isWithFillFrom) || (t.v === "join" && !isArrayJoin))) {
			if (parenKind[Num.decrement(parenKind.length)] !== "call") {
				armed = true
				fromListDepth = depth
			}
			continue
		}
		// ARRAY JOIN takes array expressions; its commas do not introduce tables.
		if (t.quoted !== true && t.v === "join" && depth === fromListDepth) {
			fromListDepth = -1
			continue
		}
		if (armed) {
			let j = i
			let dotted = false
			while (tokens[Num.increment(j)]?.v === "." && tokens[Num.sum(j, 2)]?.ident === true) {
				j = Num.sum(j, 2)
				dotted = true
			}
			const next = tokens[Num.increment(j)]
			if (
				next !== undefined &&
				!next.ident &&
				next.v === "(" &&
				(dotted || !ALLOWED_TABLE_FUNCTIONS.has(t.v))
			) {
				return dotted
					? Arr.join(
							Arr.map(tokens.slice(i, Num.increment(j)), (x) => x.v),
							"",
						)
					: t.v
			}
			armed = false
			i = j
			continue
		}
		// `AS limit` and `a.limit` name an alias or column; they do not end the FROM list.
		if (CLAUSE_BOUNDARY.has(t.v) && depth === fromListDepth && prev !== "as" && prev !== ".")
			fromListDepth = -1
	}
	return null
}

// Scalars that read dictionaries, other tables, server settings, accounts or the binary.
// Prefixes cover families (`dictGetString`, `getSettingOrDefault`, `joinGetOrNull`).
const SERVER_READER_PREFIXES = [
	"dictget",
	"dicthas",
	"dictis",
	"joinget",
	"getsetting",
	"getserversetting",
	"getmergetreesetting",
	"getmaxtablenamelength",
	"addressto",
]
const SERVER_READER_NAMES = new Set([
	"hascolumnintable",
	"getmacro",
	"getclienthttpheader",
	"getserverport",
	"getoskernelversion",
	"showcertificate",
	"catboostevaluate",
	"naivebayesclassifier",
	"demangle",
	"logtrace",
	"currentuser",
	"current_user",
	"initialuser",
	"initial_user",
	"authenticateduser",
	"authenticated_user",
	"user",
	"session_user",
	"currentroles",
	"enabledroles",
	"defaultroles",
	"currentprofiles",
	"enabledprofiles",
	"defaultprofiles",
	"hostname",
	"fqdn",
	"fullhostname",
	"serveruuid",
	"version",
	"tcpport",
	"uptime",
	"buildid",
	"displayname",
	"sleep",
	"sleepeachrow",
])

/** The first function called anywhere whose lowercased name matches; quoting and comments do not hide it. */
export const calledFunction = (sql: string, matches: (name: string) => boolean): string | null => {
	const tokens = tokenizeSql(sql)
	const hit = Arr.findFirst(tokens, (t, i) => {
		const next = tokens[Num.increment(i)]
		return t.ident && next !== undefined && !next.ident && next.v === "(" && matches(t.v)
	})
	return Option.getOrNull(Option.map(hit, (t) => t.v))
}

/** The first server-reading scalar called anywhere, or null. */
const disallowedServerFunction = (sql: string): string | null =>
	calledFunction(
		sql,
		(name) =>
			SERVER_READER_NAMES.has(name) ||
			Arr.some(SERVER_READER_PREFIXES, (prefix) => Str.startsWith(prefix)(name)),
	)

// Databases whose tables describe the whole server rather than this org's data. `tinybird` and
// `organization` hold the managed warehouse's own service tables (query logs, usage).
const SYSTEM_DATABASES = new Set(["system", "information_schema", "tinybird", "organization"])

/**
 * The first system database used as a `db.` qualifier, or null. Runs on the token
 * stream, so quoted, Unicode-quoted, escaped, cased and commented spellings all match,
 * while a bare `system` column or alias (no qualifier dot) and string literals pass.
 */
const systemDatabaseReference = (sql: string): string | null => {
	const tokens = tokenizeSql(sql)
	const isDot = (t: SqlToken | undefined) => t !== undefined && !t.ident && t.v === "."
	const hit = Arr.findFirst(
		tokens,
		(t, i) =>
			t.ident &&
			SYSTEM_DATABASES.has(t.v) &&
			isDot(tokens[Num.increment(i)]) &&
			!isDot(tokens[Num.decrement(i)]),
	)
	return Option.getOrNull(Option.map(hit, (t) => t.v))
}

const NESTED_COMMENT_MESSAGE =
	"Nested /* */ comments are not supported in raw SQL. Close each comment before opening another."

// ClickHouse syntax the masker does not lex: `#` comments, `$tag$` heredoc strings (the tag may
// be digits) and a nested comment's leftover close. Tested on the masked text.
const UNMASKED_SYNTAX: ReadonlyArray<readonly [RegExp, string]> = [
	[/#/, "'#' comments are not supported in raw SQL. Use -- or /* */ comments."],
	[
		/\$[A-Za-z0-9_]*\$/,
		"Heredoc strings ($$...$$ or $tag$...$tag$) are not supported in raw SQL. Use single-quoted strings.",
	],
	[/\*\//, NESTED_COMMENT_MESSAGE],
]

// The server reads curly quotes as string delimiters and zero-width or other Unicode spaces as
// whitespace; the lexers here read neither that way. ASCII whitespace and a no-break space are
// whitespace to both.
const NON_ASCII_RE = /[^\t\n\v\f\r\x20-\x7E\xA0]/

const nonAsciiIssue = (sql: string, maskedSql: string): string | null =>
	Option.getOrNull(
		Option.map(Str.search(NON_ASCII_RE)(maskedSql), (at) => {
			const before = Str.split("\n")(Str.slice(0, at)(sql))
			const point = Option.getOrElse(Str.codePointAt(at)(sql), () => 0)
			const code = Str.padStart(4, "0")(Str.toUpperCase(point.toString(16)))
			return `Only plain ASCII is supported in raw SQL outside quoted strings, quoted identifiers and comments. Remove the character U+${code} at line ${before.length}, column ${Num.increment(before.at(-1)?.length ?? 0)} (often a curly quote or an invisible space pasted from a document).`
		}),
	)

/** `//` starts a line comment on the server. The second slash is read from the source: the masker blanks a `/*` there. */
const hasSlashComment = (sql: string, maskedSql: string): boolean =>
	Arr.some(
		Arr.fromIterable(Str.matchAll(/\//g)(maskedSql)),
		(match) => charAt(sql, Num.increment(match.index ?? 0)) === "/",
	)

/** Whether every `)` closes an earlier `(` and none is left open, on masked text. */
const parensBalance = (maskedSql: string): boolean => {
	let depth = 0
	for (const c of maskedSql) {
		if (c === "(") depth = Num.increment(depth)
		else if (c === ")" && (depth = Num.decrement(depth)) < 0) return false
	}
	return depth === 0
}

/**
 * The first reason the lexers here and the server could disagree on what is code, or null.
 * Every text check depends on that agreement, so each gate runs this first.
 */
export const unlexableSyntaxIssue = (
	sql: string,
	maskedSql: string = maskLiteralsAndComments(sql),
): string | null => {
	const unmasked = Arr.findFirst(UNMASKED_SYNTAX, ([pattern]) => pattern.test(maskedSql))
	if (Option.isSome(unmasked)) return unmasked.value[1]
	const nonAscii = nonAsciiIssue(sql, maskedSql)
	if (nonAscii !== null) return nonAscii
	if (hasSlashComment(sql, maskedSql)) {
		return "'//' comments are not supported in raw SQL. Use -- or /* */ comments."
	}
	const lexed = lexSql(sql)
	if (lexed.nestedComment) return NESTED_COMMENT_MESSAGE
	if (lexed.escapedIdentifier) {
		return "Backslashes are not supported inside quoted identifiers in raw SQL. Write the name without escapes."
	}
	// An extra `)` would close the row-cap wrapper early and run what follows outside it.
	return parensBalance(maskedSql) ? null : "Unbalanced parentheses in raw SQL."
}

/** Macros the engine expands. Anything else `$__`-shaped is a typo. */
export const RAW_SQL_MACROS = [
	"$__orgFilter",
	"$__timeFilter",
	"$__timeGroup",
	"$__startTime",
	"$__endTime",
	"$__interval_s",
] as const

const SUPPORTED_MACROS_HELP =
	"Supported: $__orgFilter, $__orgFilter(alias), $__timeFilter(col), $__timeGroup(col), $__startTime, $__endTime, $__interval_s."

/** `$__orgFilter` or `$__orgFilter(alias)`; the alias qualifies `OrgId` for joins. */
export const ORG_FILTER_MACRO_RE = /\$__orgFilter(?:\(([^)]*)\))?/g

const TABLE_ALIAS_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

const issue = (code: RawSqlIssueCode, message: string): RawSqlIssue => ({ code, message })

// Clause keywords that bound the boolean expression an org filter sits in.
const CLAUSE_START_RE = /\b(?:SELECT|WHERE|PREWHERE|HAVING|ON|WHEN|THEN|ELSE|QUALIFY|USING)\b|,/gi
const CLAUSE_END_RE =
	/\b(?:GROUP|ORDER|LIMIT|OFFSET|HAVING|UNION|EXCEPT|INTERSECT|WINDOW|QUALIFY|SETTINGS|FORMAT|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|ARRAY|WHERE|PREWHERE|WHEN|THEN|ELSE|END|FROM|SAMPLE)\b|,/gi
const BOOLEAN_KEYWORD_RE = /\b(?:AND|OR|NOT|WHERE|PREWHERE|ON|HAVING|WHEN|THEN|ELSE|SELECT|IN)\s*$/i

/** `text[lo, hi)` with every nested parenthesised group blanked, offsets preserved. */
const flattenGroups = (text: string, lo: number, hi: number): string => {
	let out = ""
	let depth = 0
	for (let i = lo; i < hi; i = Num.increment(i)) {
		const c = charAt(text, i)
		if (c === "(") depth = Num.increment(depth)
		else if (c === ")") depth = Num.decrement(depth)
		out = `${out}${c === "(" || c === ")" || depth > 0 ? " " : c}`
	}
	return out
}

/** Precomputed paren structure for O(1) enclosing-group lookups on balanced SQL. */
interface ParenInfo {
	readonly balanced: boolean
	readonly openBefore: Int32Array
	readonly matchClose: ReadonlyMap<number, number>
}

const buildParenInfo = (text: string): ParenInfo => {
	const openBefore = new Int32Array(text.length)
	const matchClose = new Map<number, number>()
	const stack: Array<number> = []
	let currentOpen = -1
	let balanced = true
	for (let i = 0; i < text.length; i = Num.increment(i)) {
		openBefore[i] = currentOpen
		const c = charAt(text, i)
		if (c === "(") {
			stack.push(currentOpen)
			currentOpen = i
		} else if (c === ")") {
			if (currentOpen >= 0) {
				matchClose.set(currentOpen, i)
				currentOpen = stack.pop() ?? -1
			} else {
				balanced = false
			}
		}
	}
	if (currentOpen !== -1) balanced = false
	return { balanced, openBefore, matchClose }
}

/** The unmatched parens around `[from, to)`: -1 / length when there are none. */
const enclosingGroup = (text: string, from: number, to: number, parenInfo?: ParenInfo) => {
	if (parenInfo !== undefined && parenInfo.balanced && from < text.length) {
		const open = parenInfo.openBefore[from] ?? -1
		const close = open === -1 ? text.length : (parenInfo.matchClose.get(open) ?? text.length)
		return { open, close }
	}
	let depth = 0
	let open = -1
	for (let i = Num.decrement(from); i >= 0; i = Num.decrement(i)) {
		const c = charAt(text, i)
		if (c === ")") depth = Num.increment(depth)
		else if (c === "(") {
			if (depth === 0) {
				open = i
				break
			}
			depth = Num.decrement(depth)
		}
	}
	depth = 0
	let close = text.length
	for (let i = to; i < text.length; i = Num.increment(i)) {
		const c = charAt(text, i)
		if (c === "(") depth = Num.increment(depth)
		else if (c === ")") {
			if (depth === 0) {
				close = i
				break
			}
			depth = Num.decrement(depth)
		}
	}
	return { open, close }
}

const ORG_FILTER_CLAUSES = new Set(["WHERE", "PREWHERE", "ON"])
const ORG_FILTER_BEFORE_KEYWORDS = new Set(["where", "prewhere", "on", "and"])
const ORG_FILTER_AFTER_CLAUSE_KEYWORDS = new Set([
	"group",
	"order",
	"limit",
	"offset",
	"having",
	"window",
	"qualify",
	"union",
	"except",
	"intersect",
	"format",
	"settings",
	"into",
])
const JOIN_MODIFIER_KEYWORDS = new Set([
	"global",
	"any",
	"all",
	"semi",
	"anti",
	"asof",
	"inner",
	"left",
	"right",
	"full",
	"cross",
	"outer",
	"array",
])

const isJoinClauseStart = (tokens: ReadonlyArray<SqlToken>, idx: number): boolean => {
	let k = idx
	while (k < tokens.length) {
		const tok = tokens[k]
		if (tok === undefined || !tok.ident || tok.quoted === true) return false
		if (tok.v === "join") return true
		if (!JOIN_MODIFIER_KEYWORDS.has(tok.v)) return false
		k = Num.increment(k)
	}
	return false
}

/** Whether a keyword token at `[absStart, absEnd)` in `masked` is part of a dot-qualified identifier (`t.offset`, `t . case`). */
const isDotQualifiedToken = (tokens: ReadonlyArray<SqlToken>, absStart: number, absEnd: number): boolean => {
	const prevIdx = tokenIndexBefore(tokens, absStart)
	const prev = prevIdx === -1 ? undefined : tokens[prevIdx]
	if (prev !== undefined && !prev.ident && prev.v === ".") {
		const beforeDot = prevIdx > 0 ? tokens[Num.decrement(prevIdx)] : undefined
		if (beforeDot !== undefined && beforeDot.ident) return true
	}
	const nextIdx = tokenIndexAtOrAfter(tokens, absEnd)
	const next = nextIdx === -1 ? undefined : tokens[nextIdx]
	if (next !== undefined && !next.ident && next.v === ".") {
		const afterDot = Num.increment(nextIdx) < tokens.length ? tokens[Num.increment(nextIdx)] : undefined
		if (afterDot !== undefined && afterDot.ident) return true
	}
	return false
}

interface ClauseMarker {
	readonly index: number
	readonly end: number
	readonly raw: string
}

interface GroupAnalysis {
	readonly length: number
	readonly closedCaseRanges: ReadonlyArray<readonly [number, number]>
	readonly clauseStarts: ReadonlyArray<ClauseMarker>
	readonly clauseEnds: ReadonlyArray<ClauseMarker>
	readonly orIndices: ReadonlyArray<number>
	readonly betweenClosingAndPositions: ReadonlySet<number>
}

/** Find matched `CASE ... WHEN ... THEN ... END` blocks at the current paren depth and blank them. */
const analyzeClosedCaseBlocks = (
	text: string,
	tokens: ReadonlyArray<SqlToken>,
	baseOffset: number,
): { readonly blanked: string; readonly closedCaseRanges: ReadonlyArray<readonly [number, number]> } => {
	const stack: Array<{ readonly start: number; sawWhen: boolean; sawThen: boolean }> = []
	const ranges: Array<readonly [number, number]> = []
	for (const m of Str.matchAll(/\b(CASE|WHEN|THEN|END)\b/gi)(text)) {
		const idx = m.index ?? 0
		const wordEnd = Num.sum(idx, m[0].length)
		if (isDotQualifiedToken(tokens, Num.sum(baseOffset, idx), Num.sum(baseOffset, wordEnd))) continue
		const kw = Str.toUpperCase(m[1] ?? "")
		if (kw === "CASE") {
			stack.push({ start: idx, sawWhen: false, sawThen: false })
		} else if (kw === "WHEN") {
			const top = stack.at(-1)
			if (top !== undefined) top.sawWhen = true
		} else if (kw === "THEN") {
			const top = stack.at(-1)
			if (top !== undefined && top.sawWhen) top.sawThen = true
		} else {
			const frame = stack.pop()
			if (frame !== undefined && frame.sawWhen && frame.sawThen && stack.length === 0) {
				ranges.push([frame.start, wordEnd])
			}
		}
	}
	if (ranges.length === 0) return { blanked: text, closedCaseRanges: ranges }
	let out = ""
	let last = 0
	for (const [start, end] of ranges) {
		out = `${out}${Str.slice(last, start)(text)}${Str.repeat(Num.subtract(end, start))(" ")}`
		last = end
	}
	return { blanked: `${out}${Str.slice(last)(text)}`, closedCaseRanges: ranges }
}

const analyzeGroup = (
	masked: string,
	open: number,
	close: number,
	tokens: ReadonlyArray<SqlToken>,
): GroupAnalysis => {
	const lo = Num.increment(open)
	const flat = flattenGroups(masked, lo, close)
	const { blanked, closedCaseRanges } = analyzeClosedCaseBlocks(flat, tokens, lo)
	const clauseStarts: Array<ClauseMarker> = []
	for (const m of Str.matchAll(CLAUSE_START_RE)(blanked)) {
		const idx = m.index ?? 0
		const end = Num.sum(idx, m[0].length)
		if (m[0] !== "," && isDotQualifiedToken(tokens, Num.sum(lo, idx), Num.sum(lo, end))) continue
		clauseStarts.push({ index: idx, end, raw: m[0] })
	}
	const clauseEnds: Array<ClauseMarker> = []
	for (const m of Str.matchAll(CLAUSE_END_RE)(blanked)) {
		const idx = m.index ?? 0
		const end = Num.sum(idx, m[0].length)
		if (m[0] !== "," && isDotQualifiedToken(tokens, Num.sum(lo, idx), Num.sum(lo, end))) continue
		clauseEnds.push({ index: idx, end, raw: m[0] })
	}
	const orIndices: Array<number> = []
	for (const m of Str.matchAll(/\bOR\b/gi)(blanked)) {
		orIndices.push(m.index ?? 0)
	}
	const betweenClosingAndPositions = new Set<number>()
	let startCursor = 0
	let pendingBetween = 0
	for (const m of Str.matchAll(/\b(BETWEEN|AND)\b/gi)(blanked)) {
		const idx = m.index ?? 0
		if (isDotQualifiedToken(tokens, Num.sum(lo, idx), Num.sum(Num.sum(lo, idx), m[0].length))) continue
		let crossedClauseStart = false
		while (startCursor < clauseStarts.length && (clauseStarts[startCursor]?.end ?? 0) <= idx) {
			crossedClauseStart = true
			startCursor = Num.increment(startCursor)
		}
		if (crossedClauseStart) pendingBetween = 0
		if (Str.toUpperCase(m[1] ?? "") === "BETWEEN") {
			pendingBetween = Num.increment(pendingBetween)
		} else if (pendingBetween > 0) {
			betweenClosingAndPositions.add(idx)
			pendingBetween = Num.decrement(pendingBetween)
		}
	}
	return {
		length: Num.subtract(close, lo),
		closedCaseRanges,
		clauseStarts,
		clauseEnds,
		orIndices,
		betweenClosingAndPositions,
	}
}

const isInsideRange = (
	ranges: ReadonlyArray<readonly [number, number]>,
	relStart: number,
	relEnd: number,
): boolean => {
	let lo = 0
	let hi = Num.decrement(ranges.length)
	while (lo <= hi) {
		const mid = Num.sum(lo, hi) >>> 1
		const range = ranges[mid]
		if (range === undefined) break
		if (relStart < range[0]) {
			hi = Num.decrement(mid)
		} else if (relStart >= range[1]) {
			lo = Num.increment(mid)
		} else {
			return range[0] < relStart && relEnd <= range[1]
		}
	}
	return false
}

const lastMarkerEndingAtOrBefore = (
	markers: ReadonlyArray<ClauseMarker>,
	pos: number,
): ClauseMarker | undefined => {
	let lo = 0
	let hi = Num.decrement(markers.length)
	let result: ClauseMarker | undefined = undefined
	while (lo <= hi) {
		const mid = Num.sum(lo, hi) >>> 1
		const marker = markers[mid]
		if (marker !== undefined && marker.end <= pos) {
			result = marker
			lo = Num.increment(mid)
		} else {
			hi = Num.decrement(mid)
		}
	}
	return result
}

const firstMarkerStartingAtOrAfter = (
	markers: ReadonlyArray<ClauseMarker>,
	pos: number,
): ClauseMarker | undefined => {
	let lo = 0
	let hi = Num.decrement(markers.length)
	let result: ClauseMarker | undefined = undefined
	while (lo <= hi) {
		const mid = Num.sum(lo, hi) >>> 1
		const marker = markers[mid]
		if (marker !== undefined && marker.index >= pos) {
			result = marker
			hi = Num.decrement(mid)
		} else {
			lo = Num.increment(mid)
		}
	}
	return result
}

const hasOrInRange = (orIndices: ReadonlyArray<number>, from: number, to: number): boolean => {
	let lo = 0
	let hi = Num.decrement(orIndices.length)
	let found = -1
	while (lo <= hi) {
		const mid = Num.sum(lo, hi) >>> 1
		const idx = orIndices[mid]
		if (idx !== undefined && idx >= from) {
			found = idx
			hi = Num.decrement(mid)
		} else {
			lo = Num.increment(mid)
		}
	}
	return found !== -1 && Num.sum(found, 2) <= to
}

const tokenIndexBefore = (tokens: ReadonlyArray<SqlToken>, pos: number): number => {
	let lo = 0
	let hi = Num.decrement(tokens.length)
	let result = -1
	while (lo <= hi) {
		const mid = Num.sum(lo, hi) >>> 1
		const tok = tokens[mid]
		if (tok !== undefined && tok.end <= pos) {
			result = mid
			lo = Num.increment(mid)
		} else {
			hi = Num.decrement(mid)
		}
	}
	return result
}

const tokenBefore = (tokens: ReadonlyArray<SqlToken>, pos: number): SqlToken | undefined => {
	const idx = tokenIndexBefore(tokens, pos)
	return idx === -1 ? undefined : tokens[idx]
}

const tokenIndexAtOrAfter = (tokens: ReadonlyArray<SqlToken>, pos: number): number => {
	let lo = 0
	let hi = Num.decrement(tokens.length)
	let result = -1
	while (lo <= hi) {
		const mid = Num.sum(lo, hi) >>> 1
		const tok = tokens[mid]
		if (tok !== undefined && tok.start >= pos) {
			result = mid
			hi = Num.decrement(mid)
		} else {
			lo = Num.increment(mid)
		}
	}
	return result
}

/**
 * Whether the org filter at `[start, end)` of the masked text is NOT a standalone
 * top-level AND condition inside a `WHERE`, `PREWHERE`, or `ON` clause (for example,
 * combined with `OR`, negated with `NOT`, wrapped in a function call, placed in
 * `SELECT`/`HAVING`/`QUALIFY`/`CASE`, bound to an adjacent operator, or used as the
 * upper bound of `BETWEEN`). Climbs through plain parenthesised groups and stops at
 * a clause keyword (a subquery's WHERE is its own scope).
 */
type OrgFilterEscapeResult = "ok" | "escapes" | "budget_exceeded"

const orgFilterEscapes = (
	masked: string,
	start: number,
	end: number,
	tokens: ReadonlyArray<SqlToken>,
	parenInfo: ParenInfo,
	groupCache: Map<string, GroupAnalysis>,
	workBudget: { remaining: number },
): OrgFilterEscapeResult => {
	let atomStart = start
	let atomEnd = end
	for (;;) {
		const { open, close } = enclosingGroup(masked, atomStart, atomEnd, parenInfo)
		const lo = Num.increment(open)
		const key = `${open}:${close}`
		let analysis = groupCache.get(key)
		if (analysis === undefined) {
			const spanLen = Num.subtract(close, lo)
			workBudget.remaining = Num.subtract(workBudget.remaining, spanLen)
			if (workBudget.remaining < 0) return "budget_exceeded"
			analysis = analyzeGroup(masked, open, close, tokens)
			groupCache.set(key, analysis)
		}
		const relStart = Num.subtract(atomStart, lo)
		const relEnd = Num.subtract(atomEnd, lo)
		if (isInsideRange(analysis.closedCaseRanges, relStart, relEnd)) {
			return "escapes"
		}
		const lastStart = lastMarkerEndingAtOrBefore(analysis.clauseStarts, relStart)
		const clauseOffset = lastStart === undefined ? 0 : lastStart.end
		const endMatch = firstMarkerStartingAtOrAfter(analysis.clauseEnds, relEnd)
		const rightEnd = endMatch === undefined ? analysis.length : endMatch.index
		if (
			hasOrInRange(analysis.orIndices, clauseOffset, relStart) ||
			hasOrInRange(analysis.orIndices, relEnd, rightEnd)
		) {
			return "escapes"
		}

		// Positive placement rule 1: immediately before the atom only WHERE, PREWHERE, ON, AND, or `(`.
		const prevTok = tokenBefore(tokens, atomStart)
		if (prevTok === undefined) return "escapes"
		const prevIsOpenParen = !prevTok.ident && prevTok.v === "("
		const prevIsAllowedKw =
			prevTok.ident && prevTok.quoted !== true && ORG_FILTER_BEFORE_KEYWORDS.has(prevTok.v)
		if (!prevIsOpenParen && !prevIsAllowedKw) return "escapes"
		if (prevIsAllowedKw && prevTok.v === "and") {
			if (analysis.betweenClosingAndPositions.has(Num.subtract(prevTok.start, lo))) return "escapes"
		}

		// Positive placement rule 2: immediately after the atom only AND, `)`, `;`, EOF, or a clause boundary.
		const nextIdx = tokenIndexAtOrAfter(tokens, atomEnd)
		const nextTok = nextIdx === -1 ? undefined : tokens[nextIdx]
		const clauseKw = Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(lastStart), (lastStart) => Str.toUpperCase(lastStart.raw)),
		)
		if (nextTok !== undefined) {
			const nextIsBoundaryPunct = !nextTok.ident && (nextTok.v === ")" || nextTok.v === ";")
			const nextIsUnquoted = nextTok.ident && nextTok.quoted !== true
			const nextIsAllowedKw =
				nextIsUnquoted &&
				(nextTok.v === "and" ||
					ORG_FILTER_AFTER_CLAUSE_KEYWORDS.has(nextTok.v) ||
					(nextTok.v === "where" && (clauseKw === "PREWHERE" || clauseKw === "ON")) ||
					(nextTok.v === "prewhere" && clauseKw === "ON") ||
					(clauseKw === "ON" && isJoinClauseStart(tokens, nextIdx)))
			if (!nextIsBoundaryPunct && !nextIsAllowedKw) return "escapes"
		}

		// Any call form (`coalesce(...)`, `if(...)`, `not(...)`) can turn the predicate
		// inert, so only plain grouping parens are climbed. Commas separate its
		// arguments; a clause keyword means a subquery, which is its own scope.
		const keywordBound =
			(lastStart !== undefined && lastStart.raw !== ",") ||
			(endMatch !== undefined && endMatch.raw !== ",")
		const beforeOpen = open >= 0 ? tokenBefore(tokens, open) : undefined
		const isCall =
			open >= 0 &&
			beforeOpen !== undefined &&
			beforeOpen.ident &&
			(beforeOpen.quoted === true || !BOOLEAN_KEYWORD_RE.test(`${beforeOpen.v} `))
		if (!keywordBound && isCall) return "escapes"
		if (lastStart !== undefined || endMatch !== undefined || open < 0) {
			// Positive placement rule 3: nearest clause keyword at this depth must be WHERE, PREWHERE, or ON.
			return clauseKw === undefined || !ORG_FILTER_CLAUSES.has(clauseKw) ? "escapes" : "ok"
		}
		atomStart = open
		atomEnd = Num.increment(close)
	}
}

// SQL keywords that may legitimately immediately precede a `$__<macro>` token.
const MACRO_PRECEDING_KEYWORDS = new Set([
	"and",
	"or",
	"not",
	"where",
	"prewhere",
	"on",
	"having",
	"qualify",
	"when",
	"then",
	"else",
	"case",
	"select",
	"distinct",
	"by",
	"interval",
	"between",
	"in",
	"like",
	"ilike",
	"limit",
	"offset",
	"from",
	"to",
	"step",
	"with",
	"div",
	"mod",
])

/**
 * Reject any `$__<macro>` immediately preceded by an identifier outside the keyword allow-list
 * (glued, spaced, commented, or quoted) or by `)` / `]`, because parenthesised macro expansions
 * like `(OrgId = '...')` would turn `ident $__orgFilter` into a function call `ident(OrgId = '...')`.
 */
const preMacroTokenIssue = (tokens: ReadonlyArray<SqlToken>): RawSqlIssue | null => {
	for (let i = 0; i < tokens.length; i = Num.increment(i)) {
		const t = tokens[i]
		const next = tokens[Num.increment(i)]
		if (
			t === undefined ||
			next === undefined ||
			t.ident ||
			t.v !== "$" ||
			!next.ident ||
			next.quoted === true ||
			!Str.startsWith("__")(next.v) ||
			t.end !== next.start
		) {
			continue
		}
		const prev = tokens[Num.decrement(i)]
		if (prev === undefined) continue
		if (
			(!prev.ident && (prev.v === ")" || prev.v === "]")) ||
			(prev.ident && (prev.quoted === true || !MACRO_PRECEDING_KEYWORDS.has(prev.v)))
		) {
			return issue(
				"InvalidMacro",
				`Macro $${next.v} cannot immediately follow '${prev.v}'. Separate it with a SQL keyword or operator.`,
			)
		}
	}
	return null
}

// Keywords that can legally precede a bare `OrgId` column reference (not an implicit alias).
const ORGID_PRECEDING_KEYWORDS = new Set([
	"select",
	"distinct",
	"all",
	"where",
	"prewhere",
	"on",
	"having",
	"qualify",
	"and",
	"or",
	"not",
	"xor",
	"by",
	"case",
	"when",
	"then",
	"else",
	"in",
	"like",
	"ilike",
	"between",
	"is",
	"global",
	"div",
	"mod",
	"from",
	"join",
	"using",
	"with",
	"to",
	"step",
	"interval",
	"over",
	"window",
	"filter",
	"within",
	"asc",
	"desc",
	"nulls",
	"first",
	"last",
	"collate",
	"escape",
	"both",
	"leading",
	"trailing",
	"limit",
	"offset",
	"union",
	"except",
	"intersect",
	"format",
	"settings",
	"final",
	"sample",
])

const isHarmlessOrgIdSelfAlias = (tokens: ReadonlyArray<SqlToken>, asIndex: number): boolean => {
	const exprEnd = tokens[Num.decrement(asIndex)]
	if (exprEnd === undefined || !exprEnd.ident || exprEnd.v !== "orgid") return false
	let exprStartIdx = Num.decrement(asIndex)
	const dot = tokens[Num.decrement(exprStartIdx)]
	if (
		dot !== undefined &&
		!dot.ident &&
		dot.v === "." &&
		tokens[Num.subtract(exprStartIdx, 2)]?.ident === true
	) {
		exprStartIdx = Num.subtract(exprStartIdx, 2)
	}
	const beforeExpr = tokens[Num.decrement(exprStartIdx)]
	if (beforeExpr === undefined) return true
	if (!beforeExpr.ident && beforeExpr.v === ",") return true
	return (
		beforeExpr.ident &&
		beforeExpr.quoted !== true &&
		(beforeExpr.v === "select" || beforeExpr.v === "distinct" || beforeExpr.v === "all")
	)
}

/**
 * Reject explicit (`AS OrgId`) or implicit aliases named `OrgId` (case-insensitive, quoted or unquoted),
 * which in ClickHouse can shadow the `OrgId` column inside `$__orgFilter`. Exempts `[alias.]OrgId AS OrgId`.
 */
const orgIdAliasIssue = (tokens: ReadonlyArray<SqlToken>): RawSqlIssue | null => {
	for (let i = 0; i < tokens.length; i = Num.increment(i)) {
		const t = tokens[i]
		if (t === undefined || !t.ident || t.v !== "orgid") continue
		const prev = tokens[Num.decrement(i)]
		if (prev === undefined) continue
		if (prev.ident && prev.quoted !== true && prev.v === "as") {
			if (isHarmlessOrgIdSelfAlias(tokens, Num.decrement(i))) continue
			return issue(
				"InvalidMacro",
				"Aliasing an expression or table as 'OrgId' is not allowed because it can shadow $__orgFilter.",
			)
		}
		const afterLiteral =
			!prev.ident &&
			(prev.v === STRING_TOKEN ||
				(prev.v >= "0" && prev.v <= "9") ||
				(prev.v === "." && tokens[Num.subtract(i, 2)]?.ident !== true))
		const afterClosingBracket = !prev.ident && (prev.v === ")" || prev.v === "]")
		const afterNonKeywordIdent =
			prev.ident && (prev.quoted === true || !ORGID_PRECEDING_KEYWORDS.has(prev.v))
		if (afterLiteral || afterClosingBracket || afterNonKeywordIdent) {
			return issue(
				"InvalidMacro",
				"Aliasing an expression or table as 'OrgId' is not allowed because it can shadow $__orgFilter.",
			)
		}
	}
	return null
}

const IDENT = "[A-Za-z_][A-Za-z0-9_]*"
// A clause word after a table is never its alias: `FROM traces JOIN logs l` must still bind `l`.
const NOT_ALIAS =
	"(?!(?:WHERE|PREWHERE|FINAL|SAMPLE|ARRAY|GLOBAL|ANY|ALL|INNER|LEFT|RIGHT|FULL|CROSS|OUTER|SEMI|ANTI|ASOF|JOIN|ON|USING|GROUP|ORDER|LIMIT|UNION|SETTINGS|FORMAT)\\b)"
const escapeRe = (s: string) => Str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")(s)

/**
 * Whether `alias` names a real table read in a FROM/JOIN (`FROM traces t`, `JOIN db.logs AS l`,
 * or the bare table name). A subquery, table function or CTE could be a constant `OrgId`,
 * which would make the tenant predicate true for every row.
 */
const aliasBindsTable = (masked: string, alias: string): boolean => {
	const ctes = new Set(
		Arr.map(
			Arr.fromIterable(
				Str.matchAll(new RegExp(`(?:\\bWITH|,)\\s*(${IDENT})\\s+AS\\s*\\(`, "gi"))(masked),
			),
			(m) => Str.toLowerCase(m[1] ?? ""),
		),
	)
	const a = escapeRe(alias)
	const binding = new RegExp(
		`\\b(?:FROM|JOIN)\\s+(?:${IDENT}\\.)?(${IDENT})(?:\\s+(?:AS\\s+)?${NOT_ALIAS}(${IDENT}))?(?=[\\s,)]|$)`,
		"gi",
	)
	// `FROM a x, b y` binds every comma-separated table; a subquery or table function item ends the run.
	const commaItem = new RegExp(
		`\\s*,\\s*(?:${IDENT}\\.)?(${IDENT})(?:\\s+(?:AS\\s+)?${NOT_ALIAS}(${IDENT}))?(?=[\\s,)]|$)`,
		"iy",
	)
	const bindings = Arr.flatMap(Arr.fromIterable(Str.matchAll(binding)(masked)), (m) => {
		const items: Array<readonly [string, string | undefined]> = [[m[1] ?? "", m[2]]]
		if (!/^FROM/i.test(m[0])) return items
		commaItem.lastIndex = Num.sum(m.index ?? 0, m[0].length)
		for (let item = commaItem.exec(masked); item !== null; item = commaItem.exec(masked)) {
			items.push([item[1] ?? "", item[2]])
		}
		return items
	})
	for (const [table, bound] of bindings) {
		const names = bound === undefined ? [table] : [table, bound]
		if (Arr.some(names, (n) => new RegExp(`^${a}$`, "i").test(n)) && !ctes.has(Str.toLowerCase(table))) {
			return true
		}
	}
	return false
}

const orgFilterIssue = (sql: string, masked: string, tokens: ReadonlyArray<SqlToken>): RawSqlIssue | null => {
	const parenInfo = buildParenInfo(masked)
	const groupCache = new Map<string, GroupAnalysis>()
	const workBudget = { remaining: MAX_BRANCH_VALIDATION_WORK }
	for (const match of Str.matchAll(ORG_FILTER_MACRO_RE)(masked)) {
		const index = match.index ?? 0
		const rawArg =
			match[1] === undefined
				? undefined
				: Str.trim(
						Str.slice(
							Num.sum(index, "$__orgFilter(".length),
							Num.decrement(Num.sum(index, match[0].length)),
						)(sql),
					)
		if (rawArg !== undefined && !TABLE_ALIAS_RE.test(rawArg)) {
			return issue(
				"InvalidMacro",
				`$__orgFilter argument '${rawArg}' must be a table alias (letters, digits, underscores).`,
			)
		}
		if (rawArg !== undefined && !aliasBindsTable(masked, rawArg)) {
			return issue(
				"InvalidMacro",
				`$__orgFilter(${rawArg}) must name a table read in FROM or JOIN (e.g. \`FROM traces t ... $__orgFilter(t)\`), not a subquery, table function or CTE.`,
			)
		}
		const escapeResult = orgFilterEscapes(
			masked,
			index,
			Num.sum(index, match[0].length),
			tokens,
			parenInfo,
			groupCache,
			workBudget,
		)
		if (escapeResult === "budget_exceeded") {
			return branchBudgetIssue("work")
		}
		if (escapeResult === "escapes") {
			return issue(
				"InvalidMacro",
				"$__orgFilter is combined with OR (or not a standalone top-level AND condition in WHERE, PREWHERE, or ON), so rows outside your org could match. " +
					"Keep it a top-level AND condition and parenthesise the rest: `WHERE $__orgFilter AND (a OR b)`.",
			)
		}
	}
	return null
}

const isSqlSpace = (c: string): boolean =>
	c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v" || c === "\u00A0"

const skipWs = (text: string, start: number): number => {
	let i = start
	while (i < text.length && isSqlSpace(charAt(text, i))) i = Num.increment(i)
	return i
}

const isIdentStartChar = (c: string): boolean => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_"

const isIdentPartChar = (c: string): boolean => isIdentStartChar(c) || (c >= "0" && c <= "9")

const matchWordAt = (text: string, pos: number, word: string): boolean => {
	const end = Num.sum(pos, word.length)
	if (end > text.length) return false
	if (pos > 0 && isIdentPartChar(charAt(text, Num.decrement(pos)))) return false
	if (end < text.length && isIdentPartChar(charAt(text, end))) return false
	return Str.toUpperCase(Str.slice(pos, end)(text)) === word
}

/**
 * Whether the text starting at `start` begins the RHS of a compound set operation:
 * optional opening parentheses followed by `SELECT` or `WITH`, or a parenthesized
 * ClickHouse `FROM`-first query. (Bare `FROM` without `(` is excluded so column aliases
 * like `SELECT x AS union FROM logs` are not split as set operations.)
 */
const startsSetOpRhs = (maskedSql: string, start: number): boolean => {
	let pos = skipWs(maskedSql, start)
	let sawParen = false
	while (pos < maskedSql.length && charAt(maskedSql, pos) === "(") {
		sawParen = true
		pos = skipWs(maskedSql, Num.increment(pos))
	}
	return (
		matchWordAt(maskedSql, pos, "SELECT") ||
		matchWordAt(maskedSql, pos, "WITH") ||
		(sawParen && matchWordAt(maskedSql, pos, "FROM"))
	)
}

/**
 * Whether the text right after `(` begins a subquery (`SELECT`, `WITH`, or ClickHouse
 * `FROM`-first) rather than a scalar expression such as `EXTRACT(DAY FROM Timestamp)`.
 */
const startsQueryParen = (maskedSql: string, start: number): boolean => {
	let pos = skipWs(maskedSql, start)
	while (pos < maskedSql.length && charAt(maskedSql, pos) === "(") {
		pos = skipWs(maskedSql, Num.increment(pos))
	}
	return (
		matchWordAt(maskedSql, pos, "SELECT") ||
		matchWordAt(maskedSql, pos, "WITH") ||
		matchWordAt(maskedSql, pos, "FROM")
	)
}

interface Span {
	readonly start: number
	readonly end: number
}

/**
 * Split masked SQL on top-level (paren-depth 0) `UNION`, `INTERSECT`, or `EXCEPT`
 * operators so every branch of a compound query is validated independently for
 * `$__orgFilter` and required time bounds.
 *
 * Only splits when the right-hand side starts a query (`SELECT`, `WITH`, or a
 * parenthesized query), so column aliases (`SELECT count() AS union FROM logs`)
 * and ClickHouse column-exclusion modifiers (`SELECT * EXCEPT (col)`) stay intact.
 */
const splitTopLevelSetBranchSpans = (maskedSql: string): ReadonlyArray<Span> => {
	const spans: Array<Span> = []
	let depth = 0
	let branchStart = 0
	let i = 0
	while (i < maskedSql.length) {
		const c = charAt(maskedSql, i)
		if (c === "(") {
			depth = Num.increment(depth)
			i = Num.increment(i)
			continue
		}
		if (c === ")") {
			depth = Num.decrement(depth)
			i = Num.increment(i)
			continue
		}
		if (depth === 0 && (i === 0 || !isIdentPartChar(charAt(maskedSql, Num.decrement(i))))) {
			const opLen = matchWordAt(maskedSql, i, "UNION")
				? 5
				: matchWordAt(maskedSql, i, "INTERSECT")
					? 9
					: matchWordAt(maskedSql, i, "EXCEPT")
						? 6
						: 0
			if (opLen > 0) {
				let opEnd = Num.sum(i, opLen)
				const afterOp = skipWs(maskedSql, opEnd)
				if (matchWordAt(maskedSql, afterOp, "ALL")) opEnd = Num.sum(afterOp, 3)
				else if (matchWordAt(maskedSql, afterOp, "DISTINCT")) opEnd = Num.sum(afterOp, 8)
				if (startsSetOpRhs(maskedSql, opEnd)) {
					spans.push({ start: branchStart, end: i })
					i = opEnd
					branchStart = i
					continue
				}
			}
		}
		i = Num.increment(i)
	}
	spans.push({ start: branchStart, end: maskedSql.length })
	return spans
}

interface ParsedCte {
	readonly name: string
	readonly bodyStart: number
	readonly bodyEnd: number
}

/**
 * Parse leading top-level `WITH name AS (...)` CTE declarations from raw/masked SQL.
 * Supports unquoted, double-quoted, and backtick-quoted CTE names, and skips
 * ClickHouse scalar `WITH expr AS alias` entries without discarding surrounding CTEs.
 */
const parseLeadingWith = (
	rawSql: string,
	maskedSql: string,
): { readonly ctes: ReadonlyArray<ParsedCte>; readonly mainStart: number } => {
	let pos = skipWsAndComments(rawSql, maskedSql, 0)
	if (!matchWordAt(maskedSql, pos, "WITH")) return { ctes: [], mainStart: 0 }
	pos = skipWsAndComments(rawSql, maskedSql, Num.sum(pos, 4))
	if (matchWordAt(maskedSql, pos, "RECURSIVE")) pos = skipWsAndComments(rawSql, maskedSql, Num.sum(pos, 9))

	const ctes: Array<ParsedCte> = []
	while (pos < maskedSql.length) {
		let parsedCte = false
		const ident = readIdentPart(rawSql, maskedSql, pos)
		if (ident !== null) {
			const afterName = skipWsAndComments(rawSql, maskedSql, ident.end)
			if (matchWordAt(maskedSql, afterName, "AS")) {
				const afterAs = skipWsAndComments(rawSql, maskedSql, Num.sum(afterName, 2))
				if (afterAs < maskedSql.length && charAt(maskedSql, afterAs) === "(") {
					const bodyStart = Num.increment(afterAs)
					let depth = 1
					let i = bodyStart
					while (i < maskedSql.length && depth > 0) {
						const c = charAt(maskedSql, i)
						if (c === "(") depth = Num.increment(depth)
						else if (c === ")") depth = Num.decrement(depth)
						i = Num.increment(i)
					}
					if (depth !== 0) return { ctes: [], mainStart: 0 }
					ctes.push({
						name: ident.name,
						bodyStart,
						bodyEnd: Num.decrement(i),
					})
					pos = skipWsAndComments(rawSql, maskedSql, i)
					parsedCte = true
				}
			}
		}
		if (!parsedCte) {
			// Skip ClickHouse scalar `expr AS alias` entry up to top-level `,` or main `SELECT`.
			let depth = 0
			let i = pos
			while (i < maskedSql.length) {
				const c = charAt(maskedSql, i)
				if (c === "(") depth = Num.increment(depth)
				else if (c === ")" && depth > 0) depth = Num.decrement(depth)
				else if (depth === 0) {
					if (c === ",") break
					if (matchWordAt(maskedSql, i, "SELECT")) break
				}
				i = Num.increment(i)
			}
			pos = skipWsAndComments(rawSql, maskedSql, i)
		}
		if (pos < maskedSql.length && charAt(maskedSql, pos) === ",") {
			pos = skipWsAndComments(rawSql, maskedSql, Num.increment(pos))
			continue
		}
		break
	}
	return ctes.length === 0 ? { ctes: [], mainStart: 0 } : { ctes, mainStart: pos }
}

/** Skip SQL whitespace and SQL comments in `raw` (using `masked` to avoid scanning inside strings). */
const skipWsAndComments = (raw: string, masked: string, start: number): number => {
	let i = start
	while (i < raw.length) {
		const c = charAt(raw, i)
		if (isSqlSpace(c)) {
			i = Num.increment(i)
			continue
		}
		if (charAt(masked, i) === " ") {
			if (c === "-" && Num.increment(i) < raw.length && charAt(raw, Num.increment(i)) === "-") {
				i = Num.sum(i, 2)
				while (i < raw.length && charAt(raw, i) !== "\n") i = Num.increment(i)
				continue
			}
			if (c === "/" && Num.increment(i) < raw.length && charAt(raw, Num.increment(i)) === "*") {
				i = Num.sum(i, 2)
				while (
					Num.increment(i) < raw.length &&
					!(charAt(raw, i) === "*" && charAt(raw, Num.increment(i)) === "/")
				)
					i = Num.increment(i)
				if (Num.increment(i) < raw.length) i = Num.sum(i, 2)
				continue
			}
		}
		break
	}
	return i
}

/** Read one unquoted or backtick/double-quoted SQL identifier at `start` (length-aligned `raw`/`masked`). */
const readIdentPart = (
	raw: string,
	masked: string,
	start: number,
): { readonly name: string; readonly end: number } | null => {
	if (start >= raw.length) return null
	const rawChar = charAt(raw, start)
	if (rawChar === "`" || rawChar === '"') {
		let i = Num.increment(start)
		let out = ""
		while (i < raw.length) {
			const c = charAt(raw, i)
			if (c === rawChar) {
				if (Num.increment(i) < raw.length && charAt(raw, Num.increment(i)) === rawChar) {
					out = `${out}${rawChar}`
					i = Num.sum(i, 2)
					continue
				}
				return out.length > 0 ? { name: out, end: Num.increment(i) } : null
			}
			out = `${out}${c}`
			i = Num.increment(i)
		}
		return null
	}
	if (!isIdentStartChar(charAt(masked, start))) return null
	let end = Num.increment(start)
	while (end < masked.length && isIdentPartChar(charAt(masked, end))) end = Num.increment(end)
	return { name: Str.slice(start, end)(masked), end }
}

const isSourceBoundary = (text: string, pos: number): boolean => {
	if (pos >= text.length) return true
	const c = charAt(text, pos)
	return isSqlSpace(c) || c === "," || c === ")" || c === ";"
}

const readTableSource = (
	raw: string,
	masked: string,
	start: number,
): { readonly source: string; readonly end: number } | null => {
	const pos = skipWsAndComments(raw, masked, start)
	const first = readIdentPart(raw, masked, pos)
	if (first === null) return null
	let source = first.name
	let end = first.end
	if (end < masked.length && charAt(masked, end) === ".") {
		const second = readIdentPart(raw, masked, Num.increment(end))
		if (second === null) return null
		source = `${source}.${second.name}`
		end = second.end
	}
	const after = skipWsAndComments(raw, masked, end)
	if (after < masked.length && charAt(masked, after) === "(") return null
	if (!isSourceBoundary(masked, end)) return null
	return { source, end }
}

const SKIP_ALIAS_KEYWORDS = new Set([
	"WHERE",
	"JOIN",
	"INNER",
	"LEFT",
	"RIGHT",
	"FULL",
	"CROSS",
	"GLOBAL",
	"ANY",
	"ALL",
	"SEMI",
	"ANTI",
	"ASOF",
	"ARRAY",
	"ON",
	"USING",
	"PREWHERE",
	"GROUP",
	"ORDER",
	"HAVING",
	"LIMIT",
	"SETTINGS",
	"FORMAT",
	"UNION",
	"INTERSECT",
	"EXCEPT",
	"FINAL",
	"SAMPLE",
	"WINDOW",
	"QUALIFY",
])

const skipOptionalTableAlias = (raw: string, masked: string, start: number): number => {
	let pos = skipWsAndComments(raw, masked, start)
	if (matchWordAt(masked, pos, "AS")) {
		const afterAs = skipWsAndComments(raw, masked, Num.sum(pos, 2))
		const ident = readIdentPart(raw, masked, afterAs)
		return ident === null ? start : ident.end
	}
	const ident = readIdentPart(raw, masked, pos)
	if (ident === null) return start
	if (SKIP_ALIAS_KEYWORDS.has(Str.toUpperCase(ident.name))) return start
	return ident.end
}

const prevWordSpan = (
	masked: string,
	pos: number,
): { readonly start: number; readonly end: number } | null => {
	let end = pos
	while (end > 0 && isSqlSpace(charAt(masked, Num.decrement(end)))) end = Num.decrement(end)
	let start = end
	while (start > 0 && isIdentPartChar(charAt(masked, Num.decrement(start)))) start = Num.decrement(start)
	return start < end ? { start, end } : null
}

const prevWordIs = (masked: string, pos: number, word: string): boolean => {
	const span = prevWordSpan(masked, pos)
	if (span === null || Num.subtract(span.end, span.start) !== word.length) return false
	return Str.toUpperCase(Str.slice(span.start, span.end)(masked)) === word
}

const prevTwoWordsAre = (masked: string, pos: number, first: string, second: string): boolean => {
	const secondSpan = prevWordSpan(masked, pos)
	if (secondSpan === null || Num.subtract(secondSpan.end, secondSpan.start) !== second.length) return false
	if (Str.toUpperCase(Str.slice(secondSpan.start, secondSpan.end)(masked)) !== second) return false
	return prevWordIs(masked, secondSpan.start, first)
}

const findClosingParen = (masked: string, openPos: number): number => {
	let depth = 1
	for (let i = Num.increment(openPos); i < masked.length; i = Num.increment(i)) {
		const c = charAt(masked, i)
		if (c === "(") depth = Num.increment(depth)
		else if (c === ")") {
			depth = Num.decrement(depth)
			if (depth === 0) return i
		}
	}
	return -1
}

type ReadSourceItem =
	| { readonly kind: "table"; readonly source: string; readonly end: number }
	| { readonly kind: "derived"; readonly span: Span; readonly end: number }

const readSourceOrDerived = (raw: string, masked: string, start: number): ReadSourceItem | null => {
	const pos = skipWsAndComments(raw, masked, start)
	if (pos < masked.length && charAt(masked, pos) === "(") {
		if (!startsQueryParen(masked, Num.increment(pos))) return null
		const closePos = findClosingParen(masked, pos)
		if (closePos === -1) return null
		// Peel redundant outer parentheses around a single derived subquery so set-op splitting sees its body.
		let subStart = Num.increment(pos)
		let subEnd = closePos
		for (;;) {
			const innerStart = skipWsAndComments(raw, masked, subStart)
			if (innerStart >= subEnd || charAt(masked, innerStart) !== "(") break
			const innerClose = findClosingParen(masked, innerStart)
			if (innerClose === -1 || innerClose >= subEnd) break
			const afterInner = skipWsAndComments(raw, masked, Num.increment(innerClose))
			if (afterInner < subEnd) break
			subStart = Num.increment(innerStart)
			subEnd = innerClose
		}
		return { kind: "derived", span: { start: subStart, end: subEnd }, end: Num.increment(closePos) }
	}
	const table = readTableSource(raw, masked, pos)
	return table === null ? null : { kind: "table", source: table.source, end: table.end }
}

interface ExtractedSources {
	readonly sources: ReadonlyArray<string>
	readonly derivedSubqueries: ReadonlyArray<Span>
	/** True when any `FROM`/`JOIN` head or comma-separated `FROM` item could not be classified as a named table/CTE or derived subquery. */
	readonly hasUnclassified: boolean
}

const prevWordIsArrayJoin = (masked: string, pos: number): boolean => {
	const span = prevWordSpan(masked, pos)
	if (span === null || Num.subtract(span.end, span.start) !== 5) return false
	if (Str.toUpperCase(Str.slice(span.start, span.end)(masked)) !== "ARRAY") return false
	return !prevWordIs(masked, span.start, "AS")
}

/**
 * Table/CTE names and derived subqueries read in `FROM`/`JOIN` (including comma-separated `FROM`
 * items and quoted names) and unparenthesized `IN tableName` references.
 */
const extractReadSources = (rawBranch: string, maskedBranch: string): ExtractedSources => {
	const sources: Array<string> = []
	const derivedSubqueries: Array<Span> = []
	let hasUnclassified = false
	const recordItem = (item: ReadSourceItem) => {
		if (item.kind === "table") sources.push(item.source)
		else derivedSubqueries.push(item.span)
	}
	// Track whether each enclosing `(` opened a subquery (`SELECT`/`WITH`/`FROM`), `POSITION(... IN ...)`,
	// or another expression (e.g. `EXTRACT(... FROM ...)`).
	const parenKinds: Array<"query" | "position" | "expr"> = []
	for (let i = 0; i < maskedBranch.length; i = Num.increment(i)) {
		const c = charAt(maskedBranch, i)
		if (c === "(") {
			// Scan a whole run of consecutive `(` at once so pathological queries like
			// `((((...` stay O(n) instead of rescanning the remaining run at every `(`.
			let runEnd = i
			let parenCount = 1
			let pos = skipWs(maskedBranch, Num.increment(i))
			while (pos < maskedBranch.length && charAt(maskedBranch, pos) === "(") {
				runEnd = pos
				parenCount = Num.increment(parenCount)
				pos = skipWs(maskedBranch, Num.increment(pos))
			}
			const isQuery =
				matchWordAt(maskedBranch, pos, "SELECT") ||
				matchWordAt(maskedBranch, pos, "WITH") ||
				matchWordAt(maskedBranch, pos, "FROM")
			if (isQuery) {
				const closePos = findClosingParen(maskedBranch, i)
				if (closePos !== -1) {
					derivedSubqueries.push({ start: Num.increment(i), end: closePos })
					i = closePos
					continue
				}
			}
			parenKinds.push(isQuery ? "query" : prevWordIs(maskedBranch, i, "POSITION") ? "position" : "expr")
			const restKind = isQuery ? "query" : "expr"
			for (let k = 1; k < parenCount; k = Num.increment(k)) parenKinds.push(restKind)
			i = runEnd
			continue
		}
		if (c === ")") {
			parenKinds.pop()
			continue
		}
		const currentParen = parenKinds.length === 0 ? null : parenKinds[Num.decrement(parenKinds.length)]
		const inQueryScope = currentParen === null || currentParen === "query"
		const isFrom =
			inQueryScope &&
			matchWordAt(maskedBranch, i, "FROM") &&
			!prevTwoWordsAre(maskedBranch, i, "WITH", "FILL")
		const isJoin =
			!isFrom &&
			inQueryScope &&
			matchWordAt(maskedBranch, i, "JOIN") &&
			!prevWordIsArrayJoin(maskedBranch, i)
		if (!isFrom && !isJoin) {
			if (
				currentParen !== "position" &&
				matchWordAt(maskedBranch, i, "IN") &&
				!prevWordIs(maskedBranch, i, "AS") &&
				(i === 0 || charAt(maskedBranch, Num.decrement(i)) !== ".")
			) {
				const table = readTableSource(rawBranch, maskedBranch, Num.sum(i, 2))
				if (table !== null) {
					const upper = Str.toUpperCase(table.source)
					const afterIn = skipWsAndComments(rawBranch, maskedBranch, Num.sum(i, 2))
					const quoted =
						afterIn < rawBranch.length &&
						(charAt(rawBranch, afterIn) === "`" || charAt(rawBranch, afterIn) === '"')
					if (quoted || (upper !== "FROM" && !SKIP_ALIAS_KEYWORDS.has(upper))) {
						sources.push(table.source)
						i = Num.decrement(table.end)
					}
				}
			}
			continue
		}
		const afterKw = Num.sum(i, 4)
		const read = readSourceOrDerived(rawBranch, maskedBranch, afterKw)
		if (read === null) {
			hasUnclassified = true
			continue
		}
		recordItem(read)
		if (!isFrom) {
			// Skip past a derived subquery's body so it is validated recursively rather than rescanned inline.
			if (read.kind === "derived") i = Num.decrement(read.end)
			continue
		}
		let cursor = skipOptionalTableAlias(rawBranch, maskedBranch, read.end)
		for (;;) {
			const nextPos = skipWsAndComments(rawBranch, maskedBranch, cursor)
			if (nextPos >= maskedBranch.length || charAt(maskedBranch, nextPos) !== ",") break
			const item = readSourceOrDerived(rawBranch, maskedBranch, Num.increment(nextPos))
			if (item === null) {
				hasUnclassified = true
				break
			}
			recordItem(item)
			cursor = skipOptionalTableAlias(rawBranch, maskedBranch, item.end)
		}
		// Advance past the entire parsed FROM list (including any derived subquery bodies) while
		// leaving subsequent JOIN / WHERE / subquery clauses for the outer loop to inspect.
		if (cursor > i) i = Num.decrement(cursor)
	}
	return { sources, derivedSubqueries, hasUnclassified }
}

const MAX_CTE_NESTING_DEPTH = 32
const MAX_BRANCH_VALIDATION_WORK = 256_000

type BranchBudgetExceeded = "depth" | "work" | null

const branchBudgetIssue = (exceeded: Exclude<BranchBudgetExceeded, null>): RawSqlIssue =>
	issue(
		"ResourceLimit",
		exceeded === "depth"
			? `Raw SQL CTE/subquery nesting exceeds the maximum allowed depth (${MAX_CTE_NESTING_DEPTH}).`
			: `Raw SQL query validation exceeds the maximum allowed complexity budget (${MAX_BRANCH_VALIDATION_WORK} characters scanned).`,
	)

/**
 * Replace every query-starting parenthesised group `(SELECT|WITH|FROM ...)` with spaces,
 * preserving length/offsets. Non-query parens such as `($__orgFilter)` stay intact.
 */
const startsQueryContinuation = (masked: string, pos: number): boolean =>
	pos < masked.length &&
	(charAt(masked, pos) === ")" ||
		matchWordAt(masked, pos, "UNION") ||
		matchWordAt(masked, pos, "INTERSECT") ||
		matchWordAt(masked, pos, "EXCEPT") ||
		matchWordAt(masked, pos, "ORDER") ||
		matchWordAt(masked, pos, "LIMIT") ||
		matchWordAt(masked, pos, "OFFSET") ||
		matchWordAt(masked, pos, "SETTINGS") ||
		matchWordAt(masked, pos, "FORMAT"))

/** Find the first unmatched `)` at or after `from`, or -1 if none. */
const findNextUnmatchedClose = (text: string, from: number): number => {
	let depth = 0
	for (let i = from; i < text.length; i = Num.increment(i)) {
		const c = charAt(text, i)
		if (c === "(") depth = Num.increment(depth)
		else if (c === ")") {
			if (depth === 0) return i
			depth = Num.decrement(depth)
		}
	}
	return -1
}

const blankQuerySubqueries = (masked: string): string => {
	let out = ""
	let i = 0
	while (i < masked.length) {
		if (charAt(masked, i) === "(") {
			// Classify each consecutive run of opening parens once so pathological
			// scalar runs like `((((...(1)...))))` stay O(n) rather than O(n^2).
			const openParens: Array<number> = [i]
			let pos = skipWs(masked, Num.increment(i))
			while (pos < masked.length && charAt(masked, pos) === "(") {
				openParens.push(pos)
				pos = skipWs(masked, Num.increment(pos))
			}
			const runEnd = openParens[Num.decrement(openParens.length)] ?? i
			const isQuery =
				matchWordAt(masked, pos, "SELECT") ||
				matchWordAt(masked, pos, "WITH") ||
				matchWordAt(masked, pos, "FROM")
			if (isQuery) {
				let k = Num.decrement(openParens.length)
				let subOpen = openParens[k] ?? i
				let subClose = findClosingParen(masked, subOpen)
				if (subClose !== -1) {
					// Climb enclosing `(` wrappers that belong to the same query/set-operation
					// (e.g. `((SELECT ...) UNION ALL SELECT ...)` or `((SELECT ...))`), while
					// stopping before scalar predicate wrappers like `((SELECT 1) = 1 AND $__orgFilter)`.
					while (k > 0) {
						const afterClose = skipWs(masked, Num.increment(subClose))
						if (!startsQueryContinuation(masked, afterClose)) break
						const outerClose = findNextUnmatchedClose(masked, Num.increment(subClose))
						if (outerClose === -1) break
						k = Num.decrement(k)
						subOpen = openParens[k] ?? subOpen
						subClose = outerClose
					}
					out = `${out}${Str.slice(i, subOpen)(masked)}${Str.repeat(Num.increment(Num.subtract(subClose, subOpen)))(" ")}`
					i = Num.increment(subClose)
					continue
				}
			}
			out = `${out}${Str.slice(i, Num.increment(runEnd))(masked)}`
			i = Num.increment(runEnd)
			continue
		}
		out = `${out}${charAt(masked, i)}`
		i = Num.increment(i)
	}
	return out
}

const isPureSourceFreeSubquery = (rawSql: string, maskedSql: string, depth = 0): boolean => {
	if (depth > MAX_CTE_NESTING_DEPTH) return false
	const peeled = peelOuterParens(rawSql, maskedSql)
	if (peeled.masked.length !== maskedSql.length) {
		return isPureSourceFreeSubquery(peeled.raw, peeled.masked, Num.increment(depth))
	}
	const { ctes, mainStart } = parseLeadingWith(rawSql, maskedSql)
	if (ctes.length > 0) return false
	const mainRaw = Str.slice(mainStart)(rawSql)
	const mainMasked = Str.slice(mainStart)(maskedSql)
	const spans = splitTopLevelSetBranchSpans(mainMasked)
	return Arr.every(spans, (span) => {
		const rawBranch = Str.slice(span.start, span.end)(mainRaw)
		const maskedBranch = Str.slice(span.start, span.end)(mainMasked)
		const branchPeeled = peelOuterParens(rawBranch, maskedBranch)
		if (branchPeeled.masked.length !== maskedBranch.length) {
			return isPureSourceFreeSubquery(branchPeeled.raw, branchPeeled.masked, Num.increment(depth))
		}
		const extracted = extractReadSources(rawBranch, maskedBranch)
		return (
			!extracted.hasUnclassified &&
			extracted.sources.length === 0 &&
			extracted.derivedSubqueries.length === 0
		)
	})
}

const CONSTANT_SELECT_MACROS = new Set(["__starttime", "__endtime", "__interval_s"])
const CONSTANT_SELECT_OPERATORS = new Set(["and", "or", "not"])
const CONSTANT_SELECT_WORDS = new Set(["as", "null", "true", "false"])
/** What the lexer leaves after the first digit of `1e3` and `0xFF`. */
const NUMBER_SUFFIX_RE = /^(?:e\d*|x[0-9a-f]+)$/
const CONSTANT_SELECT_FUNCTIONS = new Set([
	"array",
	"arrayjoin",
	"cast",
	"now",
	"now64",
	"nullable",
	"range",
	"today",
	"todate",
	"todatetime",
	"todatetime64",
	"tofloat32",
	"tofloat64",
	"toint32",
	"toint64",
	"tonullable",
	"tostring",
	"touint8",
	"touint32",
	"touint64",
	"tuple",
])

/**
 * Whether a set branch is one `SELECT` of constants. An allow-list, so any name it does not know (a
 * column, a table, another keyword or function) makes the branch need its own `$__orgFilter`.
 * A dashboard `$variable` counts as a constant: it becomes a literal, and the result is checked again.
 */
const isConstantSelect = (rawBranch: string): boolean => {
	const tokens = Arr.filter(lexSql(rawBranch, true).tokens, (t) => t.ident || t.v !== ";")
	const first = Arr.findFirstIndex(tokens, (t) => t.ident || t.v !== "(")
	if (Option.isNone(first)) return false
	const isWord = (t: SqlToken | undefined, word: string) =>
		t !== undefined && t.ident && t.quoted !== true && t.v === word
	if (!isWord(tokens[first.value], "select")) return false
	const last = Num.decrement(tokens.length)
	return Arr.every(Arr.drop(tokens, Num.increment(first.value)), (t, offset) => {
		if (!t.ident) return true
		const index = Num.sum(first.value, Num.increment(offset))
		const prev = tokens[Num.decrement(index)]
		const next = tokens[Num.increment(index)]
		if (next !== undefined && !next.ident && next.v === "(") {
			return (
				t.quoted !== true &&
				(CONSTANT_SELECT_FUNCTIONS.has(t.v) || CONSTANT_SELECT_OPERATORS.has(t.v))
			)
		}
		if (isWord(prev, "as")) return true
		if (t.quoted === true) return false
		// The statement's output format, which the runtime strips.
		if (isWord(t, "format")) return Num.increment(index) === last
		if (isWord(prev, "format")) return index === last
		if (prev !== undefined && !prev.ident && prev.end === t.start) {
			const beforePrev = tokens[Num.subtract(index, 2)]
			if (prev.v === "$") return !Str.startsWith("__")(t.v) || CONSTANT_SELECT_MACROS.has(t.v)
			if (prev.v === "{" && next?.v === "}") return beforePrev?.v === "$" && !Str.startsWith("__")(t.v)
			if (/^\d$/.test(prev.v)) return NUMBER_SUFFIX_RE.test(t.v)
			// The type in `CAST(0 AS Nullable(Float64))`.
			if (prev.v === "(" && next?.v === ")" && isWord(beforePrev, "nullable")) return true
		}
		return CONSTANT_SELECT_WORDS.has(t.v) || CONSTANT_SELECT_OPERATORS.has(t.v)
	})
}

const peelOuterParens = (raw: string, masked: string): { readonly raw: string; readonly masked: string } => {
	let lo = 0
	let hi = masked.length
	for (let peels = 0; peels < MAX_CTE_NESTING_DEPTH; peels = Num.increment(peels)) {
		const open = skipWsAndComments(raw, masked, lo)
		if (open >= hi || charAt(masked, open) !== "(") break
		const close = findClosingParen(masked, open)
		if (close === -1 || close >= hi) break
		const after = skipWsAndComments(raw, masked, Num.increment(close))
		const afterSemi =
			after < hi && charAt(masked, after) === ";"
				? skipWsAndComments(raw, masked, Num.increment(after))
				: after
		if (afterSemi < hi) break
		lo = Num.increment(open)
		hi = close
	}
	return lo === 0 && hi === masked.length
		? { raw, masked }
		: { raw: Str.slice(lo, hi)(raw), masked: Str.slice(lo, hi)(masked) }
}

interface BranchSatisfyOptions {
	readonly blankQueryParens?: boolean
}

/**
 * Whether every top-level `UNION`/`INTERSECT`/`EXCEPT` branch of `maskedSql` satisfies
 * `directCheck`, either directly or by reading exclusively from CTEs in a leading `WITH`
 * clause (including via derived-table subqueries) that themselves satisfy the same check.
 */
const allBranchesSatisfy = (
	rawSql: string,
	maskedSql: string,
	directCheck: (branch: string) => boolean,
	outerValidatedCtes: ReadonlySet<string> = new Set(),
	depth = 0,
	budget: { remaining: number } = { remaining: MAX_BRANCH_VALIDATION_WORK },
	options?: BranchSatisfyOptions,
): {
	readonly ok: boolean
	readonly branchCount: number
	readonly budgetExceeded: BranchBudgetExceeded
} => {
	budget.remaining = Num.subtract(budget.remaining, Num.increment(maskedSql.length))
	if (depth > MAX_CTE_NESTING_DEPTH) {
		return { ok: false, branchCount: 1, budgetExceeded: "depth" }
	}
	if (budget.remaining < 0) {
		return { ok: false, branchCount: 1, budgetExceeded: "work" }
	}
	const { ctes, mainStart } = parseLeadingWith(rawSql, maskedSql)
	const validatedCtes = new Set(outerValidatedCtes)
	for (const cte of ctes) {
		const cteRaw = Str.slice(cte.bodyStart, cte.bodyEnd)(rawSql)
		const cteMasked = Str.slice(cte.bodyStart, cte.bodyEnd)(maskedSql)
		const cteCheck = allBranchesSatisfy(
			cteRaw,
			cteMasked,
			directCheck,
			validatedCtes,
			Num.increment(depth),
			budget,
			options,
		)
		if (cteCheck.budgetExceeded !== null) {
			return { ok: false, branchCount: 1, budgetExceeded: cteCheck.budgetExceeded }
		}
		if (cteCheck.ok) {
			validatedCtes.add(cte.name)
		}
	}
	const mainRaw = Str.slice(mainStart)(rawSql)
	const mainMasked = Str.slice(mainStart)(maskedSql)
	const branchSpans = splitTopLevelSetBranchSpans(mainMasked)
	let budgetExceeded: BranchBudgetExceeded = null
	const blankQueryParens = options?.blankQueryParens === true
	const branchOk = (span: Span): boolean => {
		const rawBranch = Str.slice(span.start, span.end)(mainRaw)
		const maskedBranch = Str.slice(span.start, span.end)(mainMasked)
		const peeled = peelOuterParens(rawBranch, maskedBranch)
		if (peeled.masked.length !== maskedBranch.length) {
			const nestedCheck = allBranchesSatisfy(
				peeled.raw,
				peeled.masked,
				directCheck,
				validatedCtes,
				Num.increment(depth),
				budget,
				options,
			)
			if (nestedCheck.budgetExceeded !== null) {
				budgetExceeded = nestedCheck.budgetExceeded
				return false
			}
			return nestedCheck.ok
		}
		const checkTarget = blankQueryParens ? blankQuerySubqueries(maskedBranch) : maskedBranch
		if (directCheck(checkTarget)) return true
		if (validatedCtes.size === 0 && !Str.includes("(")(maskedBranch)) return false
		const extracted = extractReadSources(rawBranch, maskedBranch)
		if (
			extracted.hasUnclassified ||
			Num.sum(extracted.sources.length, extracted.derivedSubqueries.length) === 0 ||
			!Arr.every(extracted.sources, (src) => validatedCtes.has(src))
		) {
			return false
		}
		let hasValidatedSource = extracted.sources.length > 0
		for (const sub of extracted.derivedSubqueries) {
			const subRaw = Str.slice(sub.start, sub.end)(rawBranch)
			const subMasked = Str.slice(sub.start, sub.end)(maskedBranch)
			const subCheck = allBranchesSatisfy(
				subRaw,
				subMasked,
				directCheck,
				validatedCtes,
				Num.increment(depth),
				budget,
				options,
			)
			if (subCheck.budgetExceeded !== null) {
				budgetExceeded = subCheck.budgetExceeded
				return false
			}
			if (subCheck.ok) {
				hasValidatedSource = true
				continue
			}
			// A pure source-free scalar subquery such as `(SELECT 1)` reads no table,
			// so skip it when the outer branch already reads from validated CTE(s).
			if (isPureSourceFreeSubquery(subRaw, subMasked)) continue
			return false
		}
		return hasValidatedSource
	}
	// A constant branch such as `UNION ALL SELECT arrayJoin(['a', 'b'])` has nothing to scope, but it
	// cannot stand in for a checked one: at least one branch must pass on its own.
	let hasCheckedBranch = false
	const ok = Arr.every(branchSpans, (span) => {
		if (branchOk(span)) {
			hasCheckedBranch = true
			return true
		}
		return (
			budgetExceeded === null &&
			branchSpans.length > 1 &&
			isConstantSelect(Str.slice(span.start, span.end)(mainRaw))
		)
	})
	return {
		ok: budgetExceeded === null && ok && hasCheckedBranch,
		branchCount: branchSpans.length,
		budgetExceeded,
	}
}

// `$__startTime` counts only as a lower bound: `col >= $__startTime`, `col BETWEEN $__startTime ...`,
// or `$__startTime <= col`. Merely selecting it bounds nothing.
const DASHBOARD_TIME_BOUND_RE = /\$__timeFilter\(|(?:>=?|\bBETWEEN)\s*\$__startTime\b|\$__startTime\s*<=?/i

/**
 * A dashboard widget reruns on every refresh, so its SQL must read only the
 * dashboard's range: `$__timeFilter(col)`, or a lower bound on `$__startTime`.
 * Checked on every top-level UNION/INTERSECT/EXCEPT branch of the masked text,
 * so a macro inside a comment or only on one branch does not count (branches
 * reading only from an already-bounded CTE inherit its bound).
 */
export const dashboardTimeBoundIssue = (
	sql: string,
	maskedSql: string = maskLiteralsAndComments(sql),
): RawSqlIssue | null => {
	const check = allBranchesSatisfy(sql, maskedSql, (branch) => DASHBOARD_TIME_BOUND_RE.test(branch))
	if (check.ok) return null
	if (check.budgetExceeded !== null) return branchBudgetIssue(check.budgetExceeded)
	return issue(
		"InvalidMacro",
		check.branchCount > 1 && DASHBOARD_TIME_BOUND_RE.test(maskedSql)
			? "Every UNION/INTERSECT/EXCEPT branch in a dashboard widget must reference $__timeFilter(...) (or compare a column directly against $__startTime) so each branch reads only the dashboard's time range."
			: DASHBOARD_TIME_BOUND_RE.test(sql)
				? "$__timeFilter(...) must appear in the query itself, not inside a comment or string literal."
				: "Dashboard widgets must reference $__timeFilter(...) (or compare a column directly against $__startTime, e.g. `Timestamp >= $__startTime`) so each refresh reads only the dashboard's time range, e.g. `WHERE $__orgFilter AND $__timeFilter(Timestamp)`.",
	)
}

/**
 * Every check `prepareRawSql` makes that does not need runtime values, in the
 * order it makes them. Returns `null` when the query is acceptable.
 *
 * Runs against the query as written, before macro expansion: the macros expand
 * to literals and comparisons, so they can introduce neither a statement
 * keyword nor a terminal clause, and checking the source text is what lets an
 * editor give the same answer as the server before a query is ever sent.
 */
export const rawSqlIssue = (
	sql: string,
	options: { readonly workload: RawSqlWorkload } = { workload: "interactive" },
): RawSqlIssue | null => {
	if (sql.length === 0) return issue("ResourceLimit", "The SQL is empty")
	if (sql.length > MAX_RAW_SQL_LENGTH) {
		return issue(
			"ResourceLimit",
			`The SQL is ${sql.length} characters long, over the limit of ${MAX_RAW_SQL_LENGTH}`,
		)
	}

	// Masking is offset-preserving, so it is safe to compute once here and share
	// with the structural checks further down.
	//
	// Macro presence and syntax checks run against the *masked* text: `prepareRawSql`
	// only expands macros in unmasked spans, so a macro written inside a string
	// literal or comment is inert and never expanded. Every top-level UNION/INTERSECT/
	// EXCEPT branch must carry `$__orgFilter` (and required time bounds) directly or
	// read exclusively from a validated CTE.
	const maskedSql = maskLiteralsAndComments(sql)
	const unlexable = unlexableSyntaxIssue(sql, maskedSql)
	if (unlexable !== null) return issue("DisallowedStatement", unlexable)
	const orgCheck = allBranchesSatisfy(
		sql,
		maskedSql,
		(branch) => Str.includes("$__orgFilter")(branch),
		new Set(),
		0,
		{ remaining: MAX_BRANCH_VALIDATION_WORK },
		{ blankQueryParens: true },
	)
	if (!orgCheck.ok) {
		if (orgCheck.budgetExceeded !== null) return branchBudgetIssue(orgCheck.budgetExceeded)
		return issue(
			"MissingOrgFilter",
			orgCheck.branchCount > 1 && Str.includes("$__orgFilter")(maskedSql)
				? "Every UNION/INTERSECT/EXCEPT branch must reference $__orgFilter so each branch is scoped to your org."
				: Str.includes("$__orgFilter")(maskedSql)
					? "$__orgFilter must scope the outer query (or every derived table / CTE it reads from), not only a nested subquery."
					: Str.includes("$__orgFilter")(sql)
						? "$__orgFilter must appear in the query itself, not inside a comment or string literal."
						: "SQL must reference $__orgFilter so the query is scoped to your org.",
		)
	}
	// Masked and per-branch, for the same reason as the org filter: an alert whose
	// `$__timeFilter(` sits in a comment or only on one UNION branch rescans all of
	// history on every evaluation.
	if (options.workload === "alert") {
		const alertTimeCheck = allBranchesSatisfy(sql, maskedSql, (branch) =>
			Str.includes("$__timeFilter(")(branch),
		)
		if (!alertTimeCheck.ok) {
			if (alertTimeCheck.budgetExceeded !== null)
				return branchBudgetIssue(alertTimeCheck.budgetExceeded)
			return issue(
				"InvalidMacro",
				alertTimeCheck.branchCount > 1 && Str.includes("$__timeFilter(")(maskedSql)
					? "Every UNION/INTERSECT/EXCEPT branch in a raw SQL alert must reference $__timeFilter(...) to bound alert reads."
					: Str.includes("$__timeFilter(")(sql)
						? "$__timeFilter(...) must appear in the query itself, not inside a comment or string literal."
						: "Raw SQL alerts must reference $__timeFilter(...) to bound alert reads.",
			)
		}
	}

	const tokens = lexSql(sql, true).tokens
	const preMacro = preMacroTokenIssue(tokens)
	if (preMacro !== null) return preMacro

	const orgIssue = orgFilterIssue(sql, maskedSql, tokens)
	if (orgIssue !== null) return orgIssue

	const orgAlias = orgIdAliasIssue(tokens)
	if (orgAlias !== null) return orgAlias

	for (const macro of ["$__timeFilter", "$__timeGroup"] as const) {
		const pattern = new RegExp(`\\${macro}\\(([^)]*)\\)`, "g")
		for (const match of Str.matchAll(pattern)(maskedSql)) {
			const index = match.index ?? 0
			const rawColumn = Str.trim(
				Str.slice(
					Num.increment(Num.sum(index, macro.length)),
					Num.decrement(Num.sum(index, match[0].length)),
				)(sql),
			)
			if (!COLUMN_IDENT_RE.test(rawColumn)) {
				const column = Str.trim(match[1] ?? "")
				return issue(
					"InvalidMacro",
					`${macro} argument '${rawColumn || column}' must be a column identifier (letters, digits, underscores, dots).`,
				)
			}
		}
	}

	const unknownMacro = Arr.findFirst(
		Arr.map(Arr.fromIterable(Str.matchAll(/\$__\w+/g)(maskedSql)), (match) => match[0]),
		(name) => !RAW_SQL_MACROS.includes(name as (typeof RAW_SQL_MACROS)[number]),
	)
	if (Option.isSome(unknownMacro)) {
		return issue("UnresolvedMacro", `Unknown macro ${unknownMacro.value}. ${SUPPORTED_MACROS_HELP}`)
	}

	// A single trailing terminator is one statement, not several — rejecting it as
	// "multiple statements" is a false error on the most common way to end a query.
	let masked = maskedSql
	const terminatorMatch = Option.getOrNull(Str.match(/;\s*$/)(masked))
	if (terminatorMatch?.index !== undefined) masked = Str.slice(0, terminatorMatch.index)(masked)
	if (Str.includes(";")(masked)) {
		return issue("MultipleStatements", "Multiple SQL statements are not allowed. Remove ';' separators.")
	}
	if (Arr.some(tokens, (t) => t.quoted === true && Str.includes(";")(t.v))) {
		return issue("DisallowedStatement", "`;` is not allowed inside quoted identifiers.")
	}

	// SYSTEM statements fail the SELECT check below; within a SELECT the keyword only
	// matters as a database name, which the token stream resolves however it is quoted.
	if (systemDatabaseReference(sql) !== null) {
		return issue(
			"DisallowedStatement",
			"System tables and SYSTEM statements are not available in raw SQL. For table and column names use describe_warehouse_tables (the warehouse table catalog).",
		)
	}
	const denyMatch = Option.getOrNull(Str.match(DENY_LIST_RE)(masked))
	if (denyMatch) {
		return issue(
			"DisallowedStatement",
			`Statement keyword '${Str.toUpperCase(denyMatch[1] ?? denyMatch[0])}' is not allowed in raw SQL.`,
		)
	}
	if (INTO_OUTFILE_RE.test(masked)) {
		return issue(
			"DisallowedStatement",
			"INTO OUTFILE is not allowed in raw SQL — results are returned over the API.",
		)
	}
	if (!/^\s*(?:SELECT|WITH)\b/i.test(masked)) {
		return issue(
			"DisallowedStatement",
			"Raw SQL must be a SELECT query (WITH common table expressions are supported).",
		)
	}
	// Runs over the source text (not the masked copy): the tokenizer does its own
	// comment and literal handling, and it recognises the Unicode and quoted
	// identifier spellings the masker leaves as-is.
	const tableFunction = disallowedTableFunction(sql)
	if (tableFunction !== null) {
		return issue(
			"DisallowedFunction",
			isReaderName(tableFunction)
				? `Table function '${tableFunction}' is not allowed in raw SQL: it reads outside Maple's tables.`
				: `Table function '${tableFunction}' is not allowed in raw SQL: \`${tableFunction}(...)\` sits where a table goes (after FROM, JOIN or a comma in the FROM list), where only Maple's own tables may be read. Move an expression out of the FROM list, e.g. into SELECT or ARRAY JOIN.`,
		)
	}
	if (hasStringTableSource(sql)) {
		return issue(
			"DisallowedFunction",
			"A string literal cannot stand where a table goes. Name the table as an identifier (`db.table`, in backticks if it needs them).",
		)
	}
	const serverFunction = disallowedServerFunction(sql)
	if (serverFunction !== null) {
		return issue(
			"DisallowedFunction",
			`Function '${serverFunction}' is not allowed in raw SQL. It reads server configuration or data outside Maple's tables.`,
		)
	}
	// The row cap nests the query, and a `SETTINGS` clause at any depth (a
	// subquery's included) applies to the whole query context, where it would
	// outrank the cost profile's time and memory budget. A trailing FORMAT is
	// dropped rather than rejected (the driver owns the wire format); see `prepareRawSql`.
	if (/\bSETTINGS\b/i.test(masked)) {
		return issue(
			"DisallowedStatement",
			"SETTINGS is managed by Maple — raw queries run under a fixed time and memory budget. Remove the SETTINGS clause.",
		)
	}
	// Last, so a structurally broken query reports that first.
	return options.workload === "dashboard" ? dashboardTimeBoundIssue(sql, maskedSql) : null
}

export const isValidRawSql = (sql: string, workload: RawSqlWorkload = "interactive"): boolean =>
	rawSqlIssue(sql, { workload }) === null

/**
 * Raw SQL as a schema, so a boundary that stores user SQL rejects it on the way
 * in rather than when someone renders it. The filter surfaces `rawSqlIssue`'s
 * own message, so a schema rejection reads the same as an execution one.
 *
 * Deliberately not applied to `RawSqlExecuteRequest` or the alert-rule payloads:
 * those already run through `prepareRawSql`, which fails with a coded
 * `RawSqlValidationError`, and a schema rejection would replace that with a
 * generic decode error.
 */
export const RawSqlText = Schema.String.check(
	Schema.makeFilter((sql: string) => rawSqlIssue(sql)?.message ?? true, {
		description: "Maple raw ClickHouse SQL",
	}),
).annotate({
	title: "Raw SQL",
	description: `ClickHouse SELECT with Maple macros. Must reference $__orgFilter. ${SUPPORTED_MACROS_HELP}`,
})

/**
 * Whether an alert query aliases a column `AS samples` (the engine reads that
 * exact, case-sensitive key). Without one every returned row counts as 1 sample,
 * so a minimum sample count gates on buckets, not events.
 */
export const rawAlertSqlSelectsSamples = (sql: string): boolean => {
	// Masking keeps offsets (a quoted alias becomes spaces), so read the alias from the original text.
	for (const match of Str.matchAll(/\bAS\s/gi)(maskLiteralsAndComments(sql))) {
		const alias = Str.trimStart(Str.slice(Num.sum(match.index ?? 0, match[0].length))(sql))
		if (/^(?:samples|`samples`|"samples")(?![A-Za-z0-9_])/.test(alias)) return true
	}
	return false
}

export const rawAlertSampleCountWarning = (sql: string, minimumSampleCount: number): string | null =>
	minimumSampleCount > 1 && !rawAlertSqlSelectsSamples(sql)
		? `Minimum sample count ${minimumSampleCount} counts returned rows (one per bucket) because the query has no \`samples\` column. Select an event count as \`samples\` (e.g. \`count() AS samples\`) to gate on volume.`
		: null

export type RawAlertPerformanceHintCode = "no_service_filter" | "body_wildcard_match"

/** A change likely to make an alert query cheaper, pointing at the line it is about. */
export interface RawAlertPerformanceHint {
	readonly code: RawAlertPerformanceHintCode
	readonly message: string
	/** 1-based line of the SQL the hint is about. */
	readonly line: number
}

const lineAt = (sql: string, index: number): number => Str.split("\n")(Str.slice(0, index)(sql)).length

/**
 * Cheap, text-only guesses at what makes an alert query slow. Logs and traces are
 * sorted by service after org and time, so a service filter skips most of the data,
 * and a `Body` wildcard match has to read every log body in the window.
 */
export const rawAlertPerformanceHints = (sql: string): ReadonlyArray<RawAlertPerformanceHint> => {
	const masked = maskLiteralsAndComments(sql)
	const table = /\bFROM\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)?(logs|traces)\b/i.exec(masked)
	const tableName = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(table?.[1]), Str.toLowerCase))
	const serviceHint: ReadonlyArray<RawAlertPerformanceHint> =
		table !== null && tableName !== undefined && !/\bServiceName\b/.test(masked)
			? [
					{
						code: "no_service_filter",
						message: `Filter ${tableName} on a service, e.g. \`AND ServiceName = 'checkout'\`. Rows are stored by service, so the query skips every other service's data.`,
						line: lineAt(sql, table.index),
					},
				]
			: []
	// Masking keeps offsets, so the pattern's literal is read from the original text.
	const bodyHints = Arr.map(
		Arr.filter(Arr.fromIterable(Str.matchAll(/\bBody\s+(?:NOT\s+)?I?LIKE\b/gi)(masked)), (match) =>
			Str.startsWith("'%")(Str.trimStart(Str.slice(Num.sum(match.index ?? 0, match[0].length))(sql))),
		).slice(0, 1),
		(match): RawAlertPerformanceHint => ({
			code: "body_wildcard_match",
			message:
				"A `Body` match starting with `%` reads every log body in the window. Match a structured attribute instead, e.g. `LogAttributes['event'] = 'webhook.failed'`, or filter on a service first.",
			line: lineAt(sql, match.index ?? 0),
		}),
	)
	return [...serviceHint, ...bodyHints]
}
