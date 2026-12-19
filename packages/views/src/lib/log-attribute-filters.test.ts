import { describe, expect, it } from "vitest"

import {
	addLogAttributeFilter,
	encodeLogAttributeFilter,
	matchesLogAttributeFilters,
	type LogAttributeFilter,
} from "./log-attribute-filters"

const route: LogAttributeFilter = { source: "log", key: "http.route", value: "/api/orders", negated: false }

describe("log attribute filter encoding", () => {
	it("spells the scope and polarity in a readable prefix", () => {
		expect(encodeLogAttributeFilter(route)).toBe("log:http.route=/api/orders")
		expect(
			encodeLogAttributeFilter({
				source: "resource",
				key: "k8s.pod.name",
				value: "api-1",
				negated: true,
			}),
		).toBe("!res:k8s.pod.name=api-1")
	})
})

describe("addLogAttributeFilter", () => {
	it("does not add the same filter twice", () => {
		const once = addLogAttributeFilter(undefined, route)
		expect(addLogAttributeFilter(once, route)).toEqual(once)
	})
})

describe("matchesLogAttributeFilters", () => {
	it("treats a missing key as an empty value, so an exclusion keeps the row", () => {
		const attributes = { log: { "http.route": "/b" }, resource: {} }
		expect(matchesLogAttributeFilters([route], attributes)).toBe(false)
		expect(matchesLogAttributeFilters([{ ...route, negated: true }], attributes)).toBe(true)
		expect(
			matchesLogAttributeFilters(
				[{ source: "resource", key: "host", value: "h", negated: true }],
				attributes,
			),
		).toBe(true)
	})
})
