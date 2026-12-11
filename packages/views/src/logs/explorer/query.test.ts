import { describe, expect, it } from "vitest"

import { facetFiltersOf, listFiltersOf, volumeFiltersOf } from "@maple/views/logs/explorer/query"

describe("volumeFiltersOf", () => {
	it("counts the same set the stream lists, the body search included", () => {
		const query = { search: "timeout", services: ["api"], severities: ["ERROR"] }
		expect(volumeFiltersOf(query, null)).toEqual(listFiltersOf(query, null))
		expect(volumeFiltersOf(query, null).search).toBe("timeout")
	})

	it("keeps the namespace pin over the query's namespaces", () => {
		expect(volumeFiltersOf({ search: "x", namespaces: ["shop"] }, "pinned").namespaces).toEqual(["pinned"])
	})
})

describe("facetFiltersOf", () => {
	it("leaves the search and the facet picks out, so every option stays pickable", () => {
		const filters = facetFiltersOf({ search: "timeout", services: ["api"] }, null)
		expect(filters.search).toBeUndefined()
		expect(filters.serviceNames).toBeUndefined()
	})
})
