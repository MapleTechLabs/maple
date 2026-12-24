import { expect, it } from "vitest"
import { dependencyTracesHref } from "./state"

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
