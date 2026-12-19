import { expect, it } from "vitest"
import { formatSql } from "./sql-format"

it("formatSql", () => {
	// keeps map access and string literals intact
	const out = formatSql("SELECT a FROM t WHERE SpanAttributes['cache.fluxSeconds'] = '604800'")
	expect.soft(out).toContain("SpanAttributes['cache.fluxSeconds'] = '604800'")

	// is idempotent
	const input =
		"SELECT quantile(0.95)(Duration / 1e6) AS value, count() AS samples FROM traces WHERE a = 1 AND b = 2 AND $__orgFilter"
	const once = formatSql(input)
	expect.soft(formatSql(once)).toBe(once)
})
