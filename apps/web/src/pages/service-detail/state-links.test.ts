import { expect, it } from "vitest"
import { dependencyTracesHref, serviceIssueHref } from "./state"

it("opens a dependency's client spans, not every trace of the service", () => {
	const href = dependencyTracesHref(
		"api",
		{},
		null,
		'root_only = false AND span.kind = "Client" AND db.system.name = "postgresql"',
	)
	const search = new URL(href, "https://maple.test").searchParams
	expect(search.get("services")).toBe('["api"]')
	expect(search.get("rootOnly")).toBe("false")
	expect(search.get("attributeFilters")).toBe(
		'[{"key":"span.kind","value":"Client"},{"key":"db.system.name","value":"postgresql"}]',
	)
})

it("links an issue whose id is not one it knows how to read, instead of failing the page", () => {
	expect(serviceIssueHref("iss_1", { timePreset: "1h" })).toBe("/errors/issues/iss_1")
	expect(serviceIssueHref("00000000-0000-4000-8000-000000000001", { timePreset: "1h" })).toBe(
		"/errors/issues/00000000-0000-4000-8000-000000000001?timePreset=1h",
	)
})
