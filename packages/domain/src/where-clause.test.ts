import { describe, expect, it } from "vitest"
import {
	attributeOfFilterKey,
	spanAttributeFilterKey,
	normalizeKey,
	parseBoolean,
	parseNumber,
	parseWhereClause,
	quoteWhereValue,
} from "./where-clause"
import { Array as Arr } from "effect"

describe("normalizeKey", () => {
	it("normalizes commit_sha alias", () => {
		expect(normalizeKey("commit_sha")).toBe("vcs.ref.head.revision")
		expect(normalizeKey("deployment.commit_sha")).toBe("vcs.ref.head.revision")
		expect(normalizeKey("vcs.ref.head.revision")).toBe("vcs.ref.head.revision")
	})
})

describe("parseBoolean", () => {
	it("returns null for invalid values", () => {
		expect(parseBoolean("maybe")).toBeNull()
		expect(parseBoolean("")).toBeNull()
	})
})

describe("parseNumber", () => {
	it("returns null for invalid numbers", () => {
		expect(parseNumber("abc")).toBeNull()
		expect(parseNumber("")).toBeNull()
		expect(parseNumber("  ")).toBeNull()
	})
})

describe("parseWhereClause", () => {
	it("handles case-insensitive AND", () => {
		const result = parseWhereClause('service.name = "api" and root_only = true')
		expect(result.clauses).toHaveLength(2)
	})

	it("handles mix of valid and invalid clauses", () => {
		const result = parseWhereClause('service.name = "api" AND invalid clause AND root_only = true')
		expect(result.clauses).toHaveLength(2)
		expect(result.warnings).toHaveLength(1)
	})
})

describe("parseWhereClause operator coverage", () => {
	// Consumers switch on `operator`; each one the grammar accepts must reach them with the
	// key as typed, so a case-sensitive attribute key survives.
	it("parses supported expressions without warnings", () => {
		for (const [expression, operator, value] of [
			["attr.userId = 1", "=", "1"],
			["attr.userId != 1", "!=", "1"],
			["attr.userId > 1", ">", "1"],
			["attr.userId < 1", "<", "1"],
			["attr.userId >= 1", ">=", "1"],
			["attr.userId <= 1", "<=", "1"],
			['attr.userId contains "a"', "contains", "a"],
			['attr.userId !contains "a"', "!contains", "a"],
			['attr.userId has "a"', "has", "a"],
			["attr.userId HAS a", "has", "a"],
			['attr.userId !has "a b"', "!has", "a b"],
			["attr.userId ! has 'a'", "!has", "a"],
			["attr.userId exists", "exists", ""],
			["attr.userId !exists", "!exists", ""],
		] as const) {
			const result = parseWhereClause(expression)
			expect(result.warnings, String(expression)).toEqual([])
			expect(result.clauses, String(expression)).toEqual([
				{ key: "attr.userid", rawKey: "attr.userId", operator, value },
			])
		}
	})
})

describe("quoteWhereValue", () => {
	it("has no escape character: a backslash-escaped quote is not read back as a quote", () => {
		const escaped = parseWhereClause('k = "say \\"hi\\""')
		expect(Arr.map(escaped.clauses, (clause) => clause.value)).not.toContain('say "hi"')
		const quoted = parseWhereClause(`k = ${quoteWhereValue('say "hi"')}`)
		expect(quoted.clauses[0]?.value).toBe('say "hi"')
	})
})

describe("OR groups", () => {
	const orGroups = { orGroups: true }

	it("parses a parenthesized OR group next to plain clauses", () => {
		const result = parseWhereClause(
			'service.name = "api" AND (messaging.destination.name = "kafka" OR messaging.destination.name !exists)',
			orGroups,
		)
		expect(result.warnings).toEqual([])
		expect(result.clauses).toEqual([
			{ key: "service.name", rawKey: "service.name", operator: "=", value: "api" },
		])
		expect(result.groups).toEqual([
			[
				{
					key: "messaging.destination.name",
					rawKey: "messaging.destination.name",
					operator: "=",
					value: "kafka",
				},
				{
					key: "messaging.destination.name",
					rawKey: "messaging.destination.name",
					operator: "!exists",
					value: "",
				},
			],
		])
	})
})

describe("array membership values", () => {
	it("warns about unclosed quotes", () => {
		for (const text of ['attr.tags has "blue', "attr.tags !has 'blue"]) {
			const result = parseWhereClause(text)
			expect(result.clauses, String(text)).toEqual([])
			expect(
				Arr.map(result.warnings, (warning) => warning.message),
				String(text),
			).toEqual([`Unclosed quote in clause: ${text}`])
		}
	})
})

describe("a span attribute named like a span field", () => {
	it("keeps an attribute already stored under such a name apart from both", () => {
		// Three different things: the span's kind, the attribute `span.kind`, the attribute `attr.span.kind`.
		const literal = spanAttributeFilterKey("attr.span.kind")
		expect(literal).toBe("attr.attr.span.kind")
		expect(attributeOfFilterKey(literal)).toBe("attr.span.kind")
		expect(attributeOfFilterKey(spanAttributeFilterKey("attr.attr.status.code"))).toBe(
			"attr.attr.status.code",
		)
	})

	it("leaves every other key alone, attr. prefix included", () => {
		expect(spanAttributeFilterKey("user.id")).toBe("user.id")
		expect(spanAttributeFilterKey("Span.Kind")).toBe("Span.Kind")
		expect(attributeOfFilterKey("user.id")).toBe("user.id")
		expect(attributeOfFilterKey("attr.user.id")).toBe("attr.user.id")
		expect(attributeOfFilterKey("span.kind")).toBe("span.kind")
	})
})
