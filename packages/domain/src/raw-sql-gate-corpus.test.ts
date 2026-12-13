import { describe, expect, it } from "vitest"
import { Array as Arr, Order, Schema } from "effect"
import corpusJson from "../fixtures/raw-sql-gate-corpus.json" with { type: "json" }
import { rawSqlIssue } from "./raw-sql"

// Tricky but legitimate-shaped raw SQL, each with the verdict the gate's documented policy owes it.
// apps/cli/test/raw-sql-gate-reference.test.ts mutates the same corpus and checks the gate against
// ClickHouse's own parser.

const Entry = Schema.Struct({
	rule: Schema.String,
	verdict: Schema.Literals(["allow", "reject"]),
	sql: Schema.String,
	why: Schema.String,
})
const corpus = Schema.decodeUnknownSync(Schema.Array(Entry))(corpusJson)

const RULES = [
	"org-filter",
	"comments",
	"quotes",
	"unicode",
	"statements",
	"settings",
	"table-functions",
	"server-functions",
	"system-tables",
	"format-output",
	"statement-type",
	"syntax",
	"macros",
] as const

describe("raw SQL gate seed corpus", () => {
	it.each(Arr.map(corpus, (entry) => [entry.verdict, entry.rule, entry.why, entry] as const))(
		"%s %s: %s",
		(_verdict, _rule, _why, entry) => {
			const issue = rawSqlIssue(entry.sql)
			expect(issue === null ? "allow" : "reject").toBe(entry.verdict)
		},
	)

	// Known failures the ClickHouse-parser reference found (apps/cli/test/raw-sql-gate-reference.test.ts).
	// The policy refuses these; the gate accepts them. Each fails at the server, which has no such
	// table function or refuses the second statement, so they are pinned here rather than fixed.
	it.fails.each([
		// A call in table position the walk misses: keyword-named, `$`-prefixed, or a macro expansion.
		"SELECT count() FROM WHERE $__orgFilter",
		"SELECT number FROM traces t, FROM(10) AS n WHERE $__orgFilter(t)",
		"SELECT name FROM $WHERE $__orgFilter",
		"SELECT count() FROM $__timeGroup(Timestamp) traces WHERE $__orgFilter",
		// A `;` followed only by a string literal passes as a trailing terminator.
		"SELECT count() FROM traces WHERE $__orgFilter ; 'x'",
	])("known failure, policy says reject: %s", (sql) => {
		expect(rawSqlIssue(sql)).not.toBeNull()
	})

	it("covers every documented rule, with an allowed and a rejected shape where the rule has both", () => {
		const verdicts = (rule: string) =>
			Arr.dedupe(
				Arr.map(
					Arr.filter(corpus, (entry) => entry.rule === rule),
					(entry) => entry.verdict,
				),
			)
		expect(Arr.sort(Arr.dedupe(Arr.map(corpus, (entry) => entry.rule)), Order.String)).toEqual(
			Arr.sort(RULES, Order.String),
		)
		// Malformed syntax has no allowed shape.
		expect(Arr.filter(RULES, (rule) => verdicts(rule).length < (rule === "syntax" ? 1 : 2))).toEqual([])
	})
})
