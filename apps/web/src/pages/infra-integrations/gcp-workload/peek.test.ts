import { expect, it } from "vitest"
import { statementTraceFilters } from "./peek"

// The connection-wait callout and the query panel both open Traces with these.
it("finds a statement's spans by the start of its text, on every span", () => {
	const filters = statementTraceFilters("SELECT id, name FROM orders WHERE org_id = $1")
	expect(filters.rootOnly).toBe(false)
	expect(filters.attributeFilters).toHaveLength(1)
	expect(filters.attributeFilters?.[0]).toMatchObject({
		key: "db.query.text",
		matchMode: "contains",
		or: [{ key: "db.statement" }],
	})
	expect(filters.attributeFilters?.[0]?.value).toMatch(/^SELECT id, name FROM orders/)
})
