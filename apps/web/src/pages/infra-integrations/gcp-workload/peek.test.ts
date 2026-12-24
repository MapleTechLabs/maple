import { expect, it } from "vitest"
import { gcpAppWait, gcpMatchStatements } from "../model/gcp/cloud-sql-signals"
import { statementTraceFilters } from "./peek"

const TEXT = "SELECT id, name FROM orders WHERE org_id = $1"

// The connection-wait callout and the query panel both open Traces with these.
it("finds a statement's spans by the start of its text, on every span", () => {
	const filters = statementTraceFilters(TEXT, TEXT)
	expect(filters.rootOnly).toBe(false)
	expect(filters.attributeFilters).toHaveLength(1)
	expect(filters.attributeFilters?.[0]).toMatchObject({
		key: "db.query.text",
		matchMode: "contains",
		or: [{ key: "db.statement" }],
	})
	expect(filters.attributeFilters?.[0]?.value).toMatch(/^SELECT id, name FROM orders/)
})

it("filters by no text the traced spelling of the statement lacks", () => {
	const row = {
		queryHash: "h",
		querystring: "SELECT a.id, b.id FROM orders WHERE org_id = $1",
		p95LatencyMillis: 5,
	}
	const wait = gcpAppWait(
		[row],
		gcpMatchStatements(
			[row],
			[
				{
					queryKey: "k",
					sampleStatement: "SELECT a.id, b.id FROM orders WHERE org_id=$1",
					sampleService: "api",
					serviceCount: 1,
					estimatedQueryCount: 10,
					p95DurationMs: 900,
				},
			],
		),
	)
	expect(wait).toMatchObject({ statement: row.querystring, service: "api" })
	const value = statementTraceFilters(row.querystring, wait?.sampleStatement).attributeFilters?.[0]?.value
	expect(value).toBe("SELECT a.id, b.id FROM orders WHERE org_id")
	// a span may carry its statement indented, which "contains" matches all the same
	const indented = statementTraceFilters(
		"SELECT id, name, total FROM orders",
		"\n    SELECT id, name, total\n    FROM orders",
	)
	expect(indented.attributeFilters?.[0]?.value).toBe("SELECT id, name, total")
	// too little in common to tell statements apart: no text filter, never an empty list
	expect(statementTraceFilters("SELECT id, name FROM orders", "SELECT id,name FROM orders")).toMatchObject({
		rootOnly: false,
		attributeFilters: undefined,
	})
})
