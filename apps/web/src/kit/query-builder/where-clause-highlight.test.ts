import { describe, expect, it } from "vitest"

import { tokenizeWhereClause } from "./where-clause-highlight"
import { Array as Arr, Option } from "effect"

describe("tokenizeWhereClause", () => {
	it("round-trips the input text", () => {
		const input = 'service.name = "checkout" AND attr.http.route != "/health"'
		const tokens = tokenizeWhereClause(input)
		expect(
			Arr.join(
				Arr.map(tokens, (token) => token.text),
				"",
			),
		).toBe(input)
	})

	it("reads has as an operator after a key, and as a value anywhere else", () => {
		const types = (input: string) =>
			Arr.map(
				Arr.filter(tokenizeWhereClause(input), (token) => token.type !== "plain"),
				(token) => [token.text, token.type],
			)
		expect(types('attr.tags has "blue" AND attr.tags !has green')).toEqual([
			["attr.tags", "key"],
			["has", "operator"],
			['"blue"', "string"],
			["AND", "keyword"],
			["attr.tags", "key"],
			["!has", "operator"],
			["green", "value"],
		])
		expect(types("attr.verb = has AND has_error = true")).toEqual([
			["attr.verb", "key"],
			["=", "operator"],
			["has", "value"],
			["AND", "keyword"],
			["has_error", "key"],
			["=", "operator"],
			["true", "boolean"],
		])
		// The grammar reads a detached `!` as part of the operator, so the colours do too.
		expect(types("attr.tags ! has 'a'")).toEqual([
			["attr.tags", "key"],
			["!", "operator"],
			["has", "operator"],
			["'a'", "string"],
		])
	})

	it("classifies keys, operators, strings, and AND", () => {
		const tokens = tokenizeWhereClause('service.name = "checkout" AND duration > 100')
		expect(tokens).toEqual([
			{ text: "service.name", type: "key" },
			{ text: " ", type: "plain" },
			{ text: "=", type: "operator" },
			{ text: " ", type: "plain" },
			{ text: '"checkout"', type: "string" },
			{ text: " ", type: "plain" },
			{ text: "AND", type: "keyword" },
			{ text: " ", type: "plain" },
			{ text: "duration", type: "key" },
			{ text: " ", type: "plain" },
			{ text: ">", type: "operator" },
			{ text: " ", type: "plain" },
			{ text: "100", type: "number" },
		])
	})

	it("treats word operators and negations as operators", () => {
		const tokens = tokenizeWhereClause("span.name contains checkout AND attr.foo !exists")
		expect(Option.getOrUndefined(Arr.findFirst(tokens, (token) => token.text === "contains"))?.type).toBe(
			"operator",
		)
		expect(Option.getOrUndefined(Arr.findFirst(tokens, (token) => token.text === "!exists"))?.type).toBe(
			"operator",
		)
	})

	it("highlights bare words after an operator as values, not keys", () => {
		const tokens = tokenizeWhereClause("service.name = checkout")
		expect(Option.getOrUndefined(Arr.findFirst(tokens, (token) => token.text === "checkout"))?.type).toBe(
			"value",
		)
	})

	it("does not treat dotted keys containing operator words as operators", () => {
		const tokens = tokenizeWhereClause("attr.contains = true")
		expect(tokens[0]).toEqual({ text: "attr.contains", type: "key" })
		expect(Option.getOrUndefined(Arr.findFirst(tokens, (token) => token.text === "true"))?.type).toBe(
			"boolean",
		)
	})

	it("handles unterminated quotes without dropping text", () => {
		const input = 'service.name = "check'
		const tokens = tokenizeWhereClause(input)
		expect(
			Arr.join(
				Arr.map(tokens, (token) => token.text),
				"",
			),
		).toBe(input)
		expect(tokens[tokens.length - 1]).toEqual({ text: '"check', type: "string" })
	})

	it("is case-insensitive for AND", () => {
		const tokens = tokenizeWhereClause("a = 1 and b = 2")
		expect(Option.getOrUndefined(Arr.findFirst(tokens, (token) => token.text === "and"))?.type).toBe(
			"keyword",
		)
	})
})
