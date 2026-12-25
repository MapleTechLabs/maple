import { expect, it } from "vitest"

import { parseWhereClause } from "@maple/domain/where-clause"
import { applyWhereClauseSuggestion, getWhereClauseAutocomplete } from "./where-clause-autocomplete"
import { Array as Arr } from "effect"

it("where clause autocomplete", () => {
	{
		// suggests a product event query's user and account property keys
		const values = { propertyKeys: ["person.plan", "person.role", "account.tier"] }
		const person = getWhereClauseAutocomplete({
			expression: "person.",
			cursor: 7,
			dataSource: "product_events",
			values,
		})
		expect
			.soft(Arr.map(person.suggestions, (item) => item.insertText))
			.toEqual(["person.plan", "person.role"])
		expect.soft(person.suggestions[0]?.description).toBe("User property")

		const account = getWhereClauseAutocomplete({
			expression: "account.t",
			cursor: 9,
			dataSource: "product_events",
			values,
		})
		expect.soft(Arr.map(account.suggestions, (item) => item.insertText)).toEqual(["account.tier"])
	}
	{
		// offers the span's kind and status as keys on the traces page and in a traces widget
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
		expect
			.soft(keys("trace_search"))
			.toEqual(expect.arrayContaining(["span.kind", "status.code", "status.message"]))
		expect
			.soft(keys("default"))
			.toEqual(expect.arrayContaining(["span.kind", "status.code", "status.message"]))
		// Within the eight a fresh editor shows.
		expect
			.soft(Arr.take(keys("trace_search"), 8))
			.toEqual(expect.arrayContaining(["span.kind", "status.code"]))
	}
	{
		// reads has and !has as operators that take a value
		const at = (expression: string) =>
			getWhereClauseAutocomplete({
				expression,
				cursor: expression.length,
				dataSource: "traces",
				values: { attributeValues: ["blue", "green"] },
			})
		const has = at("attr.tags has bl")
		expect.soft(has.context).toBe("value")
		expect.soft(has.key).toBe("attr.tags")
		expect.soft(Arr.map(has.suggestions, (item) => item.label)).toEqual(["blue"])
		expect.soft(at("attr.tags !has ").context).toBe("value")
		expect.soft(at('attr.tags has "blue" ').context).toBe("conjunction")
		expect
			.soft(Arr.map(at("attr.tags h").suggestions, (item) => item.insertText))
			.toEqual(["has", "!has"])
	}
	{
		// a picked value with a quote or a backslash reads back as itself: the grammar has no escapes
		const expression = "service.name = "
		const services = ['say "hi"', "it's", "C:\\temp\\"]
		const result = getWhereClauseAutocomplete({
			expression,
			cursor: expression.length,
			dataSource: "traces",
			values: { services },
		})

		expect
			.soft(
				Arr.map(
					result.suggestions,
					(item) => parseWhereClause(`${expression}${item.insertText}`).clauses[0]?.value,
				),
			)
			.toEqual(services)
	}
	{
		// a value with both quote kinds has no spelling, so no list offers it
		const values = [`x" AND service.name = "y' z`, `it's "on"`, "it's", 'say "hi"']
		const offered = (expression: string) =>
			Arr.map(
				getWhereClauseAutocomplete({
					expression,
					cursor: expression.length,
					dataSource: "traces",
					values: { services: values, attributeValues: values, resourceAttributeValues: values },
				}).suggestions,
				(item) => item.label,
			)
		expect.soft(offered("service.name = ")).toEqual(["it's", 'say "hi"'])
		expect.soft(offered("attr.note = ")).toEqual(["it's", 'say "hi"'])
		expect.soft(offered("resource.note = ")).toEqual(["it's", 'say "hi"'])
	}
	{
		// picking a value replaces the quote typed before it, whichever kind it is
		const picked = (expression: string) => {
			const { suggestions, ...at } = getWhereClauseAutocomplete({
				expression,
				cursor: expression.length,
				dataSource: "traces",
				values: { services: ["api"] },
			})
			return Arr.map(suggestions, (suggestion) => {
				const { expression: next } = applyWhereClauseSuggestion({ expression, ...at, suggestion })
				return parseWhereClause(next).clauses[0]?.value
			})
		}
		expect.soft(picked('service.name = "a')).toEqual(["api"])
		expect.soft(picked("service.name = 'a")).toEqual(["api"])
		expect.soft(picked("service.name = a")).toEqual(["api"])
		expect.soft(picked('service.name = "')).toEqual(["api"])
	}
	{
		// a backslash before the closing quote does not keep the value open
		const at = (expression: string) =>
			getWhereClauseAutocomplete({ expression, cursor: expression.length, dataSource: "traces" })
		expect.soft(at('service.name = "C:\\temp\\" ').context).toBe("conjunction")
		expect.soft(at('service.name = "C:\\temp\\" AND ').context).toBe("key")
		// a line break after an unquoted value ends it
		expect.soft(at("has_error = true\n").context).toBe("conjunction")
	}
	{
		// supports trace_search key suggestions without changing default traces scope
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

		expect
			.soft(Arr.some(defaultScope.suggestions, (item) => item.insertText === "http.method"))
			.toBe(false)
		expect.soft(Arr.some(traceScope.suggestions, (item) => item.insertText === "http.method")).toBe(true)
	}
	{
		// suggests trace_search values for HTTP and booleans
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

		expect.soft(method.context).toBe("value")
		expect.soft(method.suggestions[0]?.label).toBe("GET")
		expect.soft(method.suggestions[0]?.insertText).toBe('"GET"')
		expect.soft(Arr.map(hasError.suggestions, (item) => item.insertText)).toEqual(["true", "false"])
	}
	{
		// suggests attr keys for logs data source
		const result = getWhereClauseAutocomplete({
			expression: "attr.",
			cursor: "attr.".length,
			dataSource: "logs",
			values: {
				attributeKeys: ["http.method", "user.id"],
			},
		})

		expect.soft(result.context).toBe("key")
		expect.soft(Arr.some(result.suggestions, (item) => item.insertText === "attr.http.method")).toBe(true)
		expect.soft(Arr.some(result.suggestions, (item) => item.insertText === "attr.user.id")).toBe(true)
	}
})
