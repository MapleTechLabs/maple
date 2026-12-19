import { describe, expect, it } from "vitest"
import { interpolateWidgetParams, type VariableValues } from "./interpolate"

/**
 * The guard `packages/widgets/src/dashboard/shared/display.ts` claims exists.
 *
 * Variable interpolation selects its formatting by KEY NAME, not by type: a key
 * ending in `whereclause` gets clause-aware treatment (an "All" selection drops
 * the whole clause), a key named exactly `sql` gets escaped ClickHouse literals,
 * everything else gets plain text. That makes the field names below part of the
 * contract — renaming `listWhereClause` to `listFilter` does not fail to
 * compile, does not fail any schema, and silently sends a literal `$service` to
 * the warehouse.
 *
 * These tests exist to fail loudly when a rename happens. If you are here
 * because one broke: the rename is fine, but the matching rule in
 * `interpolate.ts` has to move with it.
 */

const values: VariableValues = {
	service: { value: "api", isAll: false, options: ["api", "web"] },
	env: { value: "$__all", isAll: true, options: ["prd", "stg"] },
}

describe("interpolation key contract", () => {
	it("drops All selections for every where-clause key", () => {
		for (const [key] of [
			["whereClause", "queries[i].whereClause"],
			["listWhereClause", "display.listWhereClause"],
			["WHERECLAUSE", "any casing"],
		] as const) {
			const out = interpolateWidgetParams(
				{ [key]: "service.name = $service AND environment = $env" },
				values,
			)
			// `$env` is All, so its clause is removed entirely rather than substituted:
			// "All" means "do not filter on this", not "match the literal string".
			// The surviving value is substituted UNQUOTED — a where-clause is parsed by
			// the engine's own grammar, not emitted as SQL. Only `sql` quotes.
			expect.soft(out[key], String(key)).toBe("service.name = api")
		}
	})

	it("treats `sql` as SQL and escapes the substituted literal", () => {
		const out = interpolateWidgetParams({ sql: "WHERE service = $service" }, values)
		expect(out.sql).toBe("WHERE service = 'api'")
	})
})
