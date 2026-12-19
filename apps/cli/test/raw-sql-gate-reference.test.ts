import { afterAll, beforeAll, expect, test } from "bun:test"
import * as Gen from "@maple/oracle/gen"
import { Array as Arr, Effect, Number as Num, Result, Schema, String as Str } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OrgId } from "@maple/domain"
import { isReaderName, rawSqlIssue } from "@maple/domain/raw-sql"
import { Chdb } from "@maple/local-server/chdb"
import { prepareRawSql } from "@maple/query-engine/runtime/raw-sql"
import corpusJson from "../../../packages/domain/fixtures/raw-sql-gate-corpus.json" with { type: "json" }
import { describeWithChdb } from "./libchdb-test-support"

// The raw SQL gate (`rawSqlIssue`) decides what it refuses from its own lexer. ClickHouse's parser is
// the independent reference: for every mutant of the seed corpus the gate lets through, the SQL the
// server would receive (`prepareRawSql` output) must parse to a tree with no construct the policy forbids.

const Entry = Schema.Struct({
	rule: Schema.String,
	verdict: Schema.Literals(["allow", "reject"]),
	sql: Schema.String,
	why: Schema.String,
})
const corpus = Schema.decodeUnknownSync(Schema.Array(Entry))(corpusJson)

let root = ""
let db: Chdb

interface Offence {
	readonly reason: string
	readonly tableFunction?: string
}
type Reference =
	| { readonly _tag: "Unparseable" }
	| { readonly _tag: "Allowed" }
	| { readonly _tag: "Forbidden"; readonly offences: Arr.NonEmptyReadonlyArray<Offence> }

const unparseable: Reference = { _tag: "Unparseable" }
const allowed: Reference = { _tag: "Allowed" }
const offenceOf = (reason: string, tableFunction?: string): Offence =>
	tableFunction === undefined ? { reason } : { reason, tableFunction }
const forbidden = (reason: string): Reference => ({ _tag: "Forbidden", offences: [offenceOf(reason)] })

// The policy's tables, restated here; only the detection is the reference's own.
const ALLOWED_TABLE_FUNCTIONS = new Set(["numbers", "generateseries"])
const SYSTEM_DATABASES = new Set(["system", "information_schema", "tinybird", "organization"])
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
const isForbiddenFunction = (name: string) =>
	isReaderName(name) ||
	SERVER_READER_NAMES.has(name) ||
	Arr.some(SERVER_READER_PREFIXES, (prefix) => Str.startsWith(prefix)(name))

const chString = (text: string) => `'${Str.replaceAll("'", "\\'")(Str.replaceAll("\\", "\\\\")(text))}'`

const query = (sql: string, format: string) =>
	Effect.runSync(Effect.result(Effect.try({ try: () => db.query(sql, format), catch: String })))

const FormatRow = Schema.fromJsonString(Schema.Struct({ f: Schema.String }))
const decodeFormatRow = Schema.decodeSync(FormatRow)

// `EXPLAIN AST` prints one node per line, indented one space per level: `Kind text (alias a) (children n)`.
const NODE_SUFFIX_RE = /(?: \(alias .*?\))?(?: \(children \d+\))?$/
interface AstNode {
	readonly kind: string
	readonly text: string
	readonly parent: string
}
const parseAst = (explain: string): ReadonlyArray<AstNode> => {
	const stack: Array<string> = []
	return Arr.filterMap(Str.split("\n")(explain), (line) => {
		const body = Str.trimStart(line)
		if (body === "") return Result.failVoid
		const depth = line.length - body.length
		const [kind, ...rest] = Str.split(" ")(body)
		stack.length = depth
		const parent = stack[depth - 1] ?? ""
		stack[depth] = kind
		const text = Str.trim(Str.replace(NODE_SUFFIX_RE, "")(` ${Arr.join(rest, " ")}`))
		return Result.succeed({ kind, text, parent })
	})
}

// ClickHouse's canonical output quotes strings and names one way, with backslash escapes, and keeps no comments.
const canonicalCode = (formatted: string) =>
	Str.replaceAll(/'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/gs, " ")(formatted)
const SYSTEM_QUALIFIER_RE = /(?<![\w.$])(system|information_schema|tinybird|organization)\s*\./gi

const offence = (node: AstNode): Result.Result<Offence, void> => {
	const name = Str.toLowerCase(node.text)
	if (node.kind === "Set") return Result.succeed(offenceOf("SETTINGS clause"))
	if (node.kind === "Literal" && node.parent === "SelectWithUnionQuery")
		return Result.succeed(offenceOf("INTO OUTFILE"))
	if (node.kind !== "Function") return Result.failVoid
	if (node.parent === "TableExpression" && !ALLOWED_TABLE_FUNCTIONS.has(name)) {
		return Result.succeed(offenceOf(`table function ${node.text}`, name))
	}
	// A dotted name (`a.dictGet`) names no function the server has, so it can only fail.
	return !Str.includes(".")(name) && isForbiddenFunction(name)
		? Result.succeed(offenceOf(`function ${node.text}`))
		: Result.failVoid
}

/** What ClickHouse's own parser says `sql` does, judged by the gate's documented policy. */
const reference = (sql: string): Reference => {
	const formatted = query(`SELECT formatQuery(${chString(sql)}) AS f`, "JSONEachRow")
	if (Result.isFailure(formatted)) {
		return Str.includes("Multi-statements")(formatted.failure)
			? forbidden("multiple statements")
			: unparseable
	}
	// Canonical text is one statement, so EXPLAIN runs nothing but the parse.
	const canonical = decodeFormatRow(Str.trim(formatted.success)).f
	const explain = query(`EXPLAIN AST ${canonical}`, "TSVRaw")
	if (Result.isFailure(explain)) return unparseable
	const nodes = parseAst(explain.success)
	const top = nodes[0]
	if (top?.kind !== "SelectWithUnionQuery") return forbidden(`statement ${top?.kind ?? "none"}`)
	// Every offence, not the first: a caller may excuse some, and the rest must still count.
	const systems = Arr.filterMap(
		Arr.fromIterable(Str.matchAll(SYSTEM_QUALIFIER_RE)(canonicalCode(canonical))),
		(match) => {
			const database = match[1] ?? ""
			return SYSTEM_DATABASES.has(Str.toLowerCase(database))
				? Result.succeed(offenceOf(`system database ${database}`))
				: Result.failVoid
		},
	)
	const offences = [...Arr.filterMap(nodes, offence), ...systems]
	return Arr.isReadonlyArrayNonEmpty(offences) ? { _tag: "Forbidden", offences } : allowed
}

const ORG = OrgId.make("org_gate_reference")
const preparedSql = (sql: string): string | null => {
	const prepared = Effect.runSync(
		Effect.result(
			prepareRawSql({
				sql,
				orgId: ORG,
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-02 00:00:00",
				granularitySeconds: 60,
				workload: "interactive",
			}),
		),
	)
	return Result.isSuccess(prepared) ? prepared.success.sql : null
}

/** Macro expansion without the gate, for calibrating against inputs the gate refuses. */
const expandUnchecked = (sql: string) =>
	Arr.reduce(
		[
			[/\$__orgFilter\(([^)]*)\)/g, "($1.OrgId = 'org')"],
			[/\$__orgFilter/g, "(OrgId = 'org')"],
			[/\$__timeFilter\(([^)]*)\)/g, "($1 >= toDateTime('2026-01-01 00:00:00'))"],
			[/\$__timeGroup\(([^)]*)\)/g, "toStartOfMinute($1)"],
			[/\$__(?:startTime|endTime)/g, "toDateTime('2026-01-01 00:00:00')"],
			[/\$__interval_s/g, "60"],
		] as const,
		sql,
		(text, [pattern, expansion]) => Str.replaceAll(pattern, expansion)(text),
	)

/** The row-cap wrapper `prepareRawSql` puts around a query, minus its checks. */
const wrapUnchecked = (sql: string) =>
	`SELECT * FROM (\n${expandUnchecked(sql)}\n) AS maple_raw_sql_limited\nLIMIT 1001`

// Mutations work on rough pieces: quoted runs, comments, macros, words, single characters.
const PIECE_RE =
	/\s+|'(?:''|\\.|[^'\\])*'|`(?:``|\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|--[^\n]*|\/\*[\s\S]*?\*\/|\$__\w+|\w+|[^\s\w]/gu
const pieces = (sql: string) => Arr.map(Arr.fromIterable(Str.matchAll(PIECE_RE)(sql)), (m) => m[0])

// Tokens the policy is about, plus the characters lexers disagree on.
const POOL = [
	";",
	"'",
	'"',
	"`",
	"\\",
	"--",
	"/*",
	"*/",
	"#",
	"//",
	"$$",
	"\n",
	"(",
	")",
	",",
	".",
	" ",
	"SELECT",
	"FROM",
	"JOIN",
	"WITH",
	"UNION ALL SELECT 1 FROM",
	"$__orgFilter",
	" SETTINGS max_threads = 1",
	" FORMAT JSON",
	" INTO OUTFILE 'o'",
	"file('x')",
	"url('http://h/')",
	"numbers(3)",
	"values('a UInt8', 1)",
	"system.one",
	"`system`.one",
	'"system"."tables"',
	"dictGet('d', 'a', 1)",
	"hostName()",
	"DROP TABLE t",
	"x'41'",
	"'\\''",
	"''''",
	"``",
	"ü",
	"\u00a0",
	"\u200b",
	"\u201c",
	"\u2018",
]

type Mutation =
	| { readonly _tag: "insert"; readonly at: number; readonly token: string }
	| { readonly _tag: "replace"; readonly at: number; readonly token: string }
	| { readonly _tag: "delete"; readonly at: number; readonly count: number }
	| {
			readonly _tag: "splice"
			readonly at: number
			readonly from: number
			readonly start: number
			readonly count: number
	  }

/** A fraction in thousandths of the way through `length` pieces, as an index from 0 to `length`. */
const position = (fraction: number, length: number) => {
	const scaled = fraction * (length + 1)
	return Num.clamp((scaled - (scaled % 1000)) / 1000, { minimum: 0, maximum: length })
}

const mutate = (sql: string, mutation: Mutation): string => {
	const parts = pieces(sql)
	const at = position(mutation.at, parts.length)
	switch (mutation._tag) {
		case "insert":
			return Arr.join([...parts.slice(0, at), mutation.token, ...parts.slice(at)], "")
		case "replace":
			return Arr.join([...parts.slice(0, at), mutation.token, ...parts.slice(at + 1)], "")
		case "delete":
			return Arr.join([...parts.slice(0, at), ...parts.slice(at + mutation.count)], "")
		case "splice": {
			const donor = pieces(corpus[mutation.from]?.sql ?? "")
			const start = position(mutation.start, donor.length)
			return Arr.join(
				[...parts.slice(0, at), ...donor.slice(start, start + mutation.count), ...parts.slice(at)],
				"",
			)
		}
	}
}

const fraction = Gen.int(0, 1000)
const mutation: Gen.Arbitrary<Mutation> = Gen.oneOf(
	Gen.map(Gen.all([fraction, Gen.pick(POOL)]), ([at, token]): Mutation => ({ _tag: "insert", at, token })),
	Gen.map(Gen.all([fraction, Gen.pick(POOL)]), ([at, token]): Mutation => ({ _tag: "replace", at, token })),
	Gen.map(Gen.all([fraction, Gen.int(1, 4)]), ([at, count]): Mutation => ({ _tag: "delete", at, count })),
	Gen.map(
		Gen.all([fraction, Gen.int(0, corpus.length - 1), fraction, Gen.int(1, 8)]),
		([at, from, start, count]): Mutation => ({ _tag: "splice", at, from, start, count }),
	),
)
const mutant = Gen.map(
	Gen.all([Gen.int(0, corpus.length - 1), Gen.array(mutation, { minLength: 1, maxLength: 4 })]),
	([seed, mutations]) => Arr.reduce(mutations, corpus[seed]?.sql ?? "", mutate),
)

// Table functions this ClickHouse build has, read in `beforeAll`.
let realTableFunctions: ReadonlySet<string> = new Set()
const decodeTableFunctionRow = Schema.decodeSync(
	Schema.fromJsonString(Schema.Struct({ name: Schema.String })),
)

// Pinned in packages/domain/src/raw-sql-gate-corpus.test.ts: the gate misses some calls in a table
// position, which ClickHouse parses as table functions. Only names it has no table function for are
// known; a real one still fails the property.
const isKnownFailure = (found: Offence) =>
	found.tableFunction !== undefined && !realTableFunctions.has(found.tableFunction)

interface Tally {
	gateAllowed: number
	parsed: number
}

/** Whatever `gateAllows` lets through, `toServerSql` turns into what runs; the reference must find nothing forbidden there. */
const checkMutants = (
	gateAllows: (sql: string) => boolean,
	toServerSql: (sql: string) => string | null,
	options: { readonly runs: number; readonly seed: number },
	tally: Tally,
) =>
	Gen.assertAsync(
		mutant,
		async (sql) => {
			if (!gateAllows(sql)) return
			tally.gateAllowed++
			const serverSql = toServerSql(sql)
			if (serverSql === null) return
			const verdict = reference(serverSql)
			if (verdict._tag === "Allowed") tally.parsed++
			// Only the excused offences are skipped; anything else in the statement still fails.
			const real =
				verdict._tag === "Forbidden" ? Arr.filter(verdict.offences, (o) => !isKnownFailure(o)) : []
			const reasons = Arr.join(
				Arr.map(real, (o) => o.reason),
				", ",
			)
			expect(Arr.isArrayNonEmpty(real) ? `${reasons} in ${serverSql}` : null).toBeNull()
		},
		options,
	)

// Rejected corpus entries the parser sees nothing forbidden in: constructs the reference does not
// model (a string as a table name), or rules where the gate is stricter than the server needs.
const NOT_REFERENCE_DECIDED = new Set([
	"a string literal where a table goes",
	"a write behind a WITH",
	"the keyword is refused in any code position",
	"two terminators",
	"must start with SELECT or WITH",
	"deny-list keywords are refused as identifiers too",
])
const MODELLED_RULES = new Set([
	"statements",
	"settings",
	"table-functions",
	"server-functions",
	"system-tables",
	"format-output",
	"statement-type",
])

describeWithChdb("raw SQL gate against ClickHouse's parser", () => {
	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-raw-sql-gate-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql: "SELECT 1", bootstrapSchema: false })
		const rows = Str.split("\n")(
			Str.trim(db.query("SELECT name FROM system.table_functions", "JSONEachRow")),
		)
		realTableFunctions = new Set(
			Arr.map(rows, (row) => Str.toLowerCase(decodeTableFunctionRow(row).name)),
		)
	})

	afterAll(() => {
		db?.close()
		if (root !== "") rmSync(root, { recursive: true, force: true })
	})

	test("calibration: the reference passes every allowed corpus entry as the server receives it", () => {
		{
			const verdicts = Arr.map(
				Arr.filter(corpus, (entry) => entry.verdict === "allow"),
				(entry) => ({ sql: entry.sql, verdict: reference(preparedSql(entry.sql) ?? "") }),
			)
			expect(Arr.filter(verdicts, (v) => v.verdict._tag !== "Allowed")).toEqual([])
		}
		{
			// calibration: the reference forbids the construct of every rejected entry it models
			const decided = Arr.filter(
				corpus,
				(entry) =>
					entry.verdict === "reject" &&
					MODELLED_RULES.has(entry.rule) &&
					!NOT_REFERENCE_DECIDED.has(entry.why),
			)
			const verdicts = Arr.map(decided, (entry) => ({
				why: entry.why,
				verdict: reference(expandUnchecked(entry.sql)),
			}))
			expect(Arr.filter(verdicts, (v) => v.verdict._tag !== "Forbidden")).toEqual([])
		}
	})

	test("whatever the gate allows parses to nothing the policy forbids", async () => {
		const tally: Tally = { gateAllowed: 0, parsed: 0 }
		await checkMutants(
			(sql) => rawSqlIssue(sql) === null,
			preparedSql,
			{ runs: 10_000, seed: 3405 },
			tally,
		)
		// Enough mutants reach ClickHouse for the property to mean something.
		expect(tally.parsed).toBeGreaterThan(200)
	}, 120_000)

	test("calibration: the property catches a gate that skips its function checks", async () => {
		const weakened = (sql: string) => {
			const issue = rawSqlIssue(sql)
			return issue === null || issue.code === "DisallowedFunction"
		}
		const outcome = await Effect.runPromise(
			Effect.result(
				Effect.tryPromise({
					try: () =>
						checkMutants(
							weakened,
							wrapUnchecked,
							{ runs: 300, seed: 3405 },
							{ gateAllowed: 0, parsed: 0 },
						),
					catch: String,
				}),
			),
		)
		expect(Result.isFailure(outcome) ? outcome.failure : "").toMatch(/function/)
	}, 120_000)
})
