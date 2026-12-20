import { describe, expect, it } from "vitest"
import { Option } from "effect"
import {
	compileIngestRegex,
	ingestRuleProblems,
	orgRegexBudgetProblem,
	regexBudgetCost,
	regexProblem,
	type IngestRuleSpec,
} from "./ingest-rules"

const redact = (
	overrides: Partial<Extract<IngestRuleSpec["action"], { _tag: "redact" }>> = {},
): IngestRuleSpec["action"] => ({
	_tag: "redact",
	keys: [],
	detectors: ["email"],
	patterns: [],
	scopes: ["attributes"],
	method: "mask",
	...overrides,
})

describe("regexProblem", () => {
	it("accepts the subset both engines share and rejects unsupported regular expressions", () => {
		expect.soft(regexProblem("^kube-[a-z]+$")).toBeNull()
		expect.soft(regexProblem("(?i)connection reset")).toBeNull()
		expect.soft(regexProblem("(?<id>[0-9]+)")).toBeNull()
		expect.soft(regexProblem("\\++")).toBeNull()
		expect.soft(regexProblem("(ab)+c")).toBeNull()
		expect.soft(regexProblem("(GET|POST) /health")).toBeNull()
		expect.soft(regexProblem("(ab){3}c")).toBeNull()
		expect.soft(regexProblem("(?<id>[0-9]{4})-[a-z]+")).toBeNull()
		expect.soft(regexProblem("[(+]+x")).toBeNull()
		expect.soft(regexProblem("\\^+x")).toBeNull()
		expect.soft(regexProblem("a\\$+")).toBeNull()
		expect.soft(regexProblem("[a$]+x")).toBeNull()
		expect.soft(regexProblem("[^^]+x")).toBeNull()
		expect.soft(regexProblem("[\\]^]*x")).toBeNull()

		for (const [pattern, problem] of [
			["foo(?=bar)", "lookaround is not supported"],
			["(?<!x)y", "lookaround is not supported"],
			["(a)\\1", "backreferences are not supported"],
			["a++", "possessive quantifiers are not supported"],
			["(?P<x>a)", "use (?<name>...) for named groups"],
			["a(?i)b", "inline flags are only supported as a leading (?i)"],
			["(?s)a.b", "only the (?i) inline flag is supported"],
			["a*", "pattern matches empty text"],
			["(a+)+$", "a repeated group may not contain a repetition or alternation"],
			["(a|aa)+$", "a repeated group may not contain a repetition or alternation"],
			["((a+))+$", "a repeated group may not contain a repetition or alternation"],
			["((a)+)+$", "a repeated group may not contain a repetition or alternation"],
			["(?:(a+))+$", "a repeated group may not contain a repetition or alternation"],
			["(a{1,2})+$", "a repeated group may not contain a repetition or alternation"],
			["(a?){2,}$", "a repeated group may not contain a repetition or alternation"],
			["[a&&b]", "character class set operations are not supported"],
			["[^]x", "use an explicit class or escape instead"],
			["x{1000}", "counted repetitions are limited to 999"],
			["(", "pattern is not a valid regular expression"],
			["", "pattern is empty"],
			["[^ ]+\\B{0,64}b", "\\b, \\B, ^ and $ cannot be repeated"],
			["^+a", "\\b, \\B, ^ and $ cannot be repeated"],
			["\\p{L", "pattern is not a valid regular expression"],
			["(\\u{41)+", "pattern is not a valid regular expression"],
			[
				"[\\W_]",
				"inside [...], use explicit characters instead of \\D, \\W, \\S, \\b, \\B or a nested [",
			],
			[
				"[[a]]",
				"inside [...], use explicit characters instead of \\D, \\W, \\S, \\b, \\B or a nested [",
			],
		] as const) {
			expect.soft(regexProblem(pattern), pattern).toBe(problem)
		}
	})

	const SLOW =
		"two repetitions that can match the same text need a character neither matches between them (a*a*b is too slow to match)"

	it("rejects patterns with excessive backtracking", () => {
		for (const pattern of [
			"a*a*b",
			"a+a+b",
			".*.*=",
			"x.*y.*z",
			"\\w*\\w*!",
			"(?:a*)a*b",
			"(?i)A*a*b",
			"[0-9]{0,99}[0-9]{0,99}x",
			"(?i)\\p{L}*\\x41*\\p{Lu}{3,}$",
		]) {
			expect(regexProblem(pattern), pattern).toBe(SLOW)
		}
	})

	const TOO_LARGE =
		"pattern is too large for the gateway to compile; repeat \\w, \\d or \\p{...} less, or use an ASCII class like [A-Za-z0-9_]"

	// The gateway's regex crate caps a compiled pattern at 1 MiB; Unicode classes are large.
	it("rejects patterns too large for the gateway", () => {
		for (const pattern of [
			"\\w{32}",
			"a*\\p{Lu}{0,64}!",
			"\\w{12}\\w{12}",
			"(?:\\w{5}){5}",
			"(?:\\w{12}|\\w{12})",
		]) {
			expect.soft(regexProblem(pattern), pattern).toBe(TOO_LARGE)
		}

		// accepts long ASCII repeats and short Unicode ones
		expect.soft(regexProblem("[A-Za-z0-9_]{32}")).toBeNull()
		expect.soft(regexProblem("\\w{16}")).toBeNull()
		expect.soft(regexProblem("\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}")).toBeNull()

		// accepts patterns with separated repetitions
		for (const pattern of [
			"[a-z]+@[a-z]+\\.[a-z]{2,6}",
			"\\w+\\s+\\w+",
			"\\d{1,3}\\.\\d{1,3}",
			"password=.*",
			"\\d+-\\d+",
			"[^@]+@",
			"\\d{1,3}\\d{1,3}",
		]) {
			expect.soft(regexProblem(pattern), pattern).toBeNull()
		}
	})
})

describe("compileIngestRegex", () => {
	const matches = (pattern: string, text: string) =>
		Option.match(compileIngestRegex(pattern, false), {
			onNone: () => null,
			onSome: (regex) => regex.test(text),
		})

	it("gives shorthand classes the gateway's Unicode meaning", () => {
		expect.soft(matches("^\\w+$", "café_٣")).toBe(true)
		expect.soft(matches("^\\d+$", "٣٤٥")).toBe(true)
		expect.soft(matches("^\\s$", "\u00a0")).toBe(true)
		expect.soft(matches("^\\s$", "\ufeff")).toBe(false)
		expect.soft(matches("\\bé", "café")).toBe(false)
		expect.soft(matches("^[\\d_]+$", "٣_1")).toBe(true)

		// lets . match every character but a newline, as the gateway does
		expect.soft(matches("^a.b$", "a\rb")).toBe(true)
		expect.soft(matches("^a.b$", "a\u2028b")).toBe(true)
		expect.soft(matches("^a.b$", "a\nb")).toBe(false)
		expect.soft(matches("^a\\.b$", "axb")).toBe(false)
	})
})

it("ingestRuleProblems", () => {
	// accepts a well-formed drop and redact rule
	expect
		.soft(
			ingestRuleProblems({
				signals: ["logs"],
				conditions: [{ field: "severity", op: "lt", value: "info" }],
				action: { _tag: "drop", keepPercent: 0 },
			}),
		)
		.toEqual([])
	expect
		.soft(ingestRuleProblems({ signals: ["traces", "logs"], conditions: [], action: redact() }))
		.toEqual([])

	// refuses a drop rule with no condition, so one click cannot discard everything
	expect
		.soft(
			ingestRuleProblems({
				signals: ["logs"],
				conditions: [],
				action: { _tag: "drop", keepPercent: 0 },
			}),
		)
		.toContain("a drop rule needs at least one condition")

	// refuses fields on signals that do not have them
	expect
		.soft(
			ingestRuleProblems({
				signals: ["traces"],
				conditions: [{ field: "severity", op: "lt", value: "info" }],
				action: redact(),
			}),
		)
		.toContain("condition 1: severity only applies to logs")
	expect
		.soft(
			ingestRuleProblems({
				signals: ["metrics"],
				conditions: [],
				action: redact({ scopes: ["body"] }),
			}),
		)
		.toContain("body only applies to logs")

	// lets rules redact Maple keys that carry customer text
	expect
		.soft(
			ingestRuleProblems({
				signals: ["traces"],
				conditions: [],
				action: redact({ keys: ["maple_ai.tool.error_result"] }),
			}),
		)
		.toEqual([])

	// refuses redacting keys Maple routes and bills on
	expect
		.soft(
			ingestRuleProblems({
				signals: ["logs"],
				conditions: [],
				action: redact({ keys: ["service.name", "maple_org_id"] }),
			}),
		)
		.toEqual([
			"service.name is used by Maple and cannot be redacted",
			"maple_org_id is used by Maple and cannot be redacted",
		])

	// checks operands per op
	const problems = (condition: IngestRuleSpec["conditions"][number]) =>
		ingestRuleProblems({
			signals: ["traces"],
			conditions: [condition],
			action: { _tag: "drop", keepPercent: 0 },
		})
	expect
		.soft(problems({ field: "attribute", op: "eq", value: "x" }))
		.toEqual(["condition 1: attribute needs a key"])
	expect
		.soft(problems({ field: "attribute", key: "k", op: "in", values: [] }))
		.toEqual(["condition 1: in needs at least one value"])
	expect
		.soft(problems({ field: "attribute", key: "k", op: "exists", value: "x" }))
		.toEqual(["condition 1: exists takes no value"])
	expect
		.soft(problems({ field: "span_kind", op: "in", values: ["sever"] }))
		.toEqual([
			"condition 1: span_kind values are unspecified, internal, server, client, producer, consumer",
		])
	expect
		.soft(
			ingestRuleProblems({
				signals: ["logs"],
				conditions: [{ field: "severity", op: "lt", value: "toString" }],
				action: { _tag: "drop", keepPercent: 0 },
			}),
		)
		.toEqual(["condition 1: severity is one of trace, debug, info, warn, error, fatal"])
	expect
		.soft(problems({ field: "attribute", key: "k", op: "regex", value: "(?=x)" }))
		.toEqual(["condition 1: lookaround is not supported"])

	// keeps keep percent a whole number from 0 to 100
	const keep = (keepPercent: number) =>
		ingestRuleProblems({
			signals: ["logs"],
			conditions: [{ field: "severity", op: "lt", value: "info" }],
			action: { _tag: "drop", keepPercent },
		})
	expect.soft(keep(50)).toEqual([])
	expect.soft(keep(12.5)).toEqual(["keep percent is a whole number from 0 to 100"])
	expect.soft(keep(101)).toEqual(["keep percent is a whole number from 0 to 100"])

	// only drops metrics entirely
	expect
		.soft(
			ingestRuleProblems({
				signals: ["metrics"],
				conditions: [{ field: "name", op: "eq", value: "x" }],
				action: { _tag: "drop", keepPercent: 10 },
			}),
		)
		.toEqual(["metrics can only be dropped entirely (keep 0%)"])
})

describe("regex budget", () => {
	const masking = (patterns: ReadonlyArray<string>): IngestRuleSpec => ({
		signals: ["logs"],
		conditions: [],
		action: redact({ detectors: [], patterns }),
	})

	it("charges at least what the gateway really compiles", () => {
		// Sizes the gateway's engine reports for these patterns, in MiB. The gateway refuses an org
		// past twice the API's budget, so an estimate may be low by less than that.
		const compiled: ReadonlyArray<readonly [string, number]> = [
			["\\d{3}-\\d{4}", 0.047],
			["(?i)password", 0.017],
			["\\b\\s{100}\\b", 0.077],
			["(?i)k{500}", 0.129],
			["[^\\s]{400}", 0.784],
			["[\\u{100}-\\u{10FFFF}]{800}", 0.715],
			["[ÀÂÄÇÉÈÊËÎÏÔÖÙÛÜŸàâäçéèêëîïôöùûüÿ]{800}", 0.667],
			["日{500}", 0.07],
			["😀{120}", 0.023],
			["(?i)[α-ω]{500}", 0.421],
		]
		for (const [pattern, mib] of compiled) {
			expect.soft(regexProblem(pattern)).toBeNull()
			expect.soft(regexBudgetCost(pattern) * 1.5).toBeGreaterThan(mib)
		}

		// reads hex escapes by their exact length
		// `\\x39` then `a-f`: ASCII, so a class weight, not one past ASCII (`\\x39a` would be U+039A).
		expect.soft(regexBudgetCost("[\\x30-\\x39a-f]{900}")).toBeCloseTo(900 / 3000)
		expect.soft(regexBudgetCost("[\\u{100}-\\u{200}]{900}")).toBeGreaterThan(0.85)

		// refuses rules whose regexes only fit one by one
		// Each pattern alone is accepted; ten of them are not, in one rule or spread over an org.
		const near = "\\d{170}"
		expect.soft(regexProblem(near)).toBeNull()
		const fits = Array.from({ length: 4 }, () => masking([near, near]))
		expect.soft(orgRegexBudgetProblem(fits)).toBeNull()
		expect
			.soft(orgRegexBudgetProblem([...fits, masking([near, near])]))
			.toMatch(/too large to compile together \(105%/)
		expect
			.soft(ingestRuleProblems(masking(Array.from({ length: 10 }, () => near))))
			.toEqual([expect.stringMatching(/^this rule's regexes are too large to compile together/)])

		// counts regex conditions as well as redact patterns
		const conditions = Array.from({ length: 10 }, () => ({
			field: "body" as const,
			op: "regex" as const,
			value: "\\d{170}",
		}))
		const drop: IngestRuleSpec = {
			signals: ["logs"],
			conditions,
			action: { _tag: "drop", keepPercent: 0 },
		}
		expect
			.soft(ingestRuleProblems(drop))
			.toEqual([expect.stringMatching(/^this rule's regexes are too large to compile together/)])

		// rejects UTF-16 surrogate escapes so API validation matches the Rust regex engine
		expect.soft(regexProblem("secret-\\uD83D\\uDE00")).toContain("surrogate")
		expect.soft(regexProblem("secret-\\u{D800}")).toContain("surrogate")
		expect.soft(regexProblem("secret-\\\\\\uD800")).toContain("surrogate")
		expect.soft(regexProblem("secret-\\\\uD800")).toBeNull()
		expect.soft(regexProblem("secret-\\u{1F600}")).toBeNull()
	})
})
