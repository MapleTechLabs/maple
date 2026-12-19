import { describe, expect, it } from "vitest"

import { getWhereClauseAutocomplete } from "./where-clause-autocomplete"
import { Array as Arr } from "effect"

describe("where clause autocomplete", () => {
	it("suggests a product event query's user and account property keys", () => {
		const values = { propertyKeys: ["person.plan", "person.role", "account.tier"] }
		const person = getWhereClauseAutocomplete({
			expression: "person.",
			cursor: 7,
			dataSource: "product_events",
			values,
		})
		expect(Arr.map(person.suggestions, (item) => item.insertText)).toEqual(["person.plan", "person.role"])
		expect(person.suggestions[0]?.description).toBe("User property")

		const account = getWhereClauseAutocomplete({
			expression: "account.t",
			cursor: 9,
			dataSource: "product_events",
			values,
		})
		expect(Arr.map(account.suggestions, (item) => item.insertText)).toEqual(["account.tier"])
	})

	it("offers the span's kind and status as keys on the traces page and in a traces widget", () => {
		const keys = (scope: "trace_search" | "default") =>
			Arr.map(
				getWhereClauseAutocomplete({
					expression: "",
					cursor: 0,
					dataSource: "traces",
					scope,
					maxSuggestions: 50,
				}).suggestions,
				(item) => item.insertText,
			)
		expect(keys("trace_search")).toEqual(
			expect.arrayContaining(["span.kind", "status.code", "status.message"]),
		)
		expect(keys("default")).toEqual(
			expect.arrayContaining(["span.kind", "status.code", "status.message"]),
		)
		// Within the eight a fresh editor shows.
		expect(Arr.take(keys("trace_search"), 8)).toEqual(
			expect.arrayContaining(["span.kind", "status.code"]),
		)
	})

	it("reads has and !has as operators that take a value", () => {
		const at = (expression: string) =>
			getWhereClauseAutocomplete({
				expression,
				cursor: expression.length,
				dataSource: "traces",
				values: { attributeValues: ["blue", "green"] },
			})
		const has = at("attr.tags has bl")
		expect(has.context).toBe("value")
		expect(has.key).toBe("attr.tags")
		expect(Arr.map(has.suggestions, (item) => item.label)).toEqual(["blue"])
		expect(at("attr.tags !has ").context).toBe("value")
		expect(at('attr.tags has "blue" ').context).toBe("conjunction")
		expect(Arr.map(at("attr.tags h").suggestions, (item) => item.insertText)).toEqual(["has", "!has"])
	})

	it("escapes every quote and backslash in a suggested value", () => {
		const expression = "service.name = "
		const result = getWhereClauseAutocomplete({
			expression,
			cursor: expression.length,
			dataSource: "traces",
			values: { services: ['a"b\\c"\\'] },
		})

		expect(result.suggestions[0]?.insertText).toBe('"a\\"b\\\\c\\"\\\\"')
	})

	it("supports trace_search key suggestions without changing default traces scope", () => {
		const defaultScope = getWhereClauseAutocomplete({
			expression: "http",
			cursor: 4,
			dataSource: "traces",
		})
		const traceScope = getWhereClauseAutocomplete({
			expression: "http",
			cursor: 4,
			dataSource: "traces",
			scope: "trace_search",
		})

		expect(Arr.some(defaultScope.suggestions, (item) => item.insertText === "http.method")).toBe(false)
		expect(Arr.some(traceScope.suggestions, (item) => item.insertText === "http.method")).toBe(true)
	})

	it("suggests trace_search values for HTTP and booleans", () => {
		const method = getWhereClauseAutocomplete({
			expression: "http.method = ge",
			cursor: "http.method = ge".length,
			dataSource: "traces",
			scope: "trace_search",
			values: {
				httpMethods: ["GET", "POST"],
			},
		})
		const hasError = getWhereClauseAutocomplete({
			expression: "has_error = ",
			cursor: "has_error = ".length,
			dataSource: "traces",
			scope: "trace_search",
		})

		expect(method.context).toBe("value")
		expect(method.suggestions[0]?.label).toBe("GET")
		expect(method.suggestions[0]?.insertText).toBe('"GET"')
		expect(Arr.map(hasError.suggestions, (item) => item.insertText)).toEqual(["true", "false"])
	})

	it("suggests attr keys for logs data source", () => {
		const result = getWhereClauseAutocomplete({
			expression: "attr.",
			cursor: "attr.".length,
			dataSource: "logs",
			values: {
				attributeKeys: ["http.method", "user.id"],
			},
		})

		expect(result.context).toBe("key")
		expect(Arr.some(result.suggestions, (item) => item.insertText === "attr.http.method")).toBe(true)
		expect(Arr.some(result.suggestions, (item) => item.insertText === "attr.user.id")).toBe(true)
	})
})
