import { Effect, Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { unsplicedTwoTierQueries } from "@maple/query-engine/benchmark"
import {
	collectIntegrationQueryCatalog,
	unfixturedIntegrationBuilders,
	UNDECODED_INTEGRATION_QUERIES,
	undecodedIntegrationColumns,
	undecodedIntegrationQueries,
} from "./index"

// The core query engine cannot import these builders. Check compilation and
// tenant scope here for every integration fixture.
describe("integration sql catalog", () => {
	const entries = Effect.runSync(collectIntegrationQueryCatalog)

	// No allowlist, as in the core catalog: see `unsplicedTwoTierQueries`.
	it("splices every two-tier query through the shared boundary", () => {
		expect(unsplicedTwoTierQueries(entries)).toEqual([])
	})

	it("compiles every fixture", () => {
		expect(entries.length).toBeGreaterThan(0)
		for (const entry of entries) {
			expect(entry.sql, entry.id).toBeTruthy()
			expect(Str.toUpperCase(entry.sql), entry.id).toContain("SELECT")
		}
	})

	// Structural, not a substring check on the SQL — see the tenant-scope work in
	// @maple-dev/effect-orm. No integration query reads across tenants.
	it("scopes every query to an org", () => {
		for (const entry of entries) {
			expect(entry.compiled.tenantScope, `${entry.id} tenant scope`).toBe("single-tenant")
		}
	})

	// Fixture coverage is what gives every other assertion here its reach: a
	// builder without a fixture escapes both row-schema checks and the e2e sweep.
	it("covers or exempts every exported builder", () => {
		const missing = unfixturedIntegrationBuilders()
		expect(missing, `builders with no fixture and no exemption:\n${Arr.join(missing, "\n")}`).toEqual([])
	})

	// Asserted exactly, not as a ceiling: a query that stops deriving a row
	// schema fails here, and so does one still listed after it starts. The
	// `decodeRows` identity cast is invisible at runtime, so this list is the
	// only place this package can see which of its queries validate nothing.
	it("decodes every query except the declared exceptions", () => {
		const detail = Arr.join(
			Arr.map(
				[...undecodedIntegrationColumns(entries)],
				([id, cols]) => `  ${id} — untyped: ${Arr.join(cols, ", ")}`,
			),
			"\n",
		)

		expect(
			undecodedIntegrationQueries(entries),
			`undecoded queries and the columns to type:\n${detail}`,
		).toEqual([...UNDECODED_INTEGRATION_QUERIES].sort())
	})

	// A declared schema replaces the derived one wholesale, so a schema that has
	// fallen behind its SELECT keeps decoding — dropping columns it forgot, or
	// failing on a field the query no longer emits. The builder compares the two
	// shapes by field name; this is where that comparison is asserted.
	it("keeps every declared row schema in step with its SELECT", () => {
		const drifted = Arr.map(
			Arr.filter(entries, (entry) => entry.compiled.rowSchemaMismatch !== undefined),
			(entry) => {
				const mismatch = entry.compiled.rowSchemaMismatch!
				return `  ${entry.id} — undeclared: [${Arr.join(mismatch.undeclared, ", ")}] unselected: [${Arr.join(mismatch.unselected, ", ")}]`
			},
		)

		expect(
			drifted,
			`declared row schemas that no longer match their query:\n${Arr.join(drifted, "\n")}`,
		).toEqual([])
	})
})
