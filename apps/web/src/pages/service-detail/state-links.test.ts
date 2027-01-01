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
	const page = { search: { timePreset: "1h" }, window: null }
	expect(serviceIssueHref("iss_1", page)).toBe("/errors/issues/iss_1")
	expect(serviceIssueHref("00000000-0000-4000-8000-000000000001", page)).toBe(
		"/errors/issues/00000000-0000-4000-8000-000000000001?timePreset=1h",
	)
})

it("links an issue over the 90 days its panel read when the page's range is longer", () => {
	const range = { startTime: "2026-01-01 00:00:00", endTime: "2026-12-31 00:00:00" }
	const href = serviceIssueHref("00000000-0000-4000-8000-000000000001", { search: range, window: range })
	const search = new URL(href, "https://maple.test").searchParams
	expect(search.get("startTime")).toBe("2026-10-02T00:00:00.000Z")
	expect(search.get("endTime")).toBe("2026-12-31 00:00:00")
})
