import { expect, it } from "vitest"
import { rawSqlDisplayTypeFor } from "@maple/domain/http"
import { makePromqlDataSource } from "@maple/widgets/dashboard"
import { buildRawSqlDataSource, validateRawSql, withScalarReduction } from "./raw-sql-widget"

it("rawSqlDisplayTypeFor", () => {
	// derives line/area/bar for chart based on chartId hint
	expect.soft(rawSqlDisplayTypeFor("chart")).toBe("line")
	expect.soft(rawSqlDisplayTypeFor("chart", "area-chart")).toBe("area")
	expect.soft(rawSqlDisplayTypeFor("chart", "bar-chart")).toBe("bar")
	expect.soft(rawSqlDisplayTypeFor("chart", "line-chart")).toBe("line")

	// defaults unknown visualizations to line
	expect.soft(rawSqlDisplayTypeFor("list")).toBe("line")
	expect.soft(rawSqlDisplayTypeFor("unknown")).toBe("line")
})

it("buildRawSqlDataSource", () => {
	{
		// returns a raw_sql data source with its fields hoisted
		const result = buildRawSqlDataSource({
			visualization: "chart",
			sql: "SELECT 1 WHERE $__orgFilter",
			displayType: "line",
		})
		// v3: no endpoint string, and the payload sits on the arm itself rather
		// than inside an opaque `params` bag.
		expect.soft(result).toEqual({
			kind: "raw_sql",
			sql: "SELECT 1 WHERE $__orgFilter",
			displayType: "line",
		})
	}
	{
		// includes granularitySeconds when provided
		const result = buildRawSqlDataSource({
			visualization: "chart",
			sql: "SELECT 1 WHERE $__orgFilter",
			displayType: "line",
			granularitySeconds: 60,
		})
		expect.soft(result).toMatchObject({ kind: "raw_sql", granularitySeconds: 60 })
	}
	{
		// auto-injects reduceToValue transform for stat widgets
		const result = buildRawSqlDataSource({
			visualization: "stat",
			sql: "SELECT count() AS value WHERE $__orgFilter",
			displayType: "stat",
		})
		expect.soft(result.transform?.reduceToValue).toEqual({
			field: "value",
			aggregate: "first",
		})
	}
	{
		// does not inject reduceToValue for non-stat widgets
		const result = buildRawSqlDataSource({
			visualization: "table",
			sql: "SELECT * WHERE $__orgFilter",
			displayType: "table",
		})
		expect.soft(result.transform).toBeUndefined()
	}
})

it("validateRawSql", () => {
	// returns null when $__orgFilter and a time bound are present
	expect
		.soft(validateRawSql("SELECT 1 FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)"))
		.toBeNull()
	expect
		.soft(
			validateRawSql("SELECT 1 FROM logs WHERE foo = 1 AND $__orgFilter AND Timestamp >= $__startTime"),
		)
		.toBeNull()

	// rejects a widget that reads outside the dashboard range
	expect.soft(validateRawSql("SELECT count() FROM logs WHERE $__orgFilter")).toContain("$__timeFilter")

	// returns an error message when $__orgFilter is missing
	const err = validateRawSql("SELECT 1")
	expect.soft(err).not.toBeNull()
	expect.soft(err).toContain("$__orgFilter")

	// Everything below was accepted at write time before this delegated to the
	// shared validator, and failed only when the dashboard was opened.
	// rejects a deny-listed statement
	expect.soft(validateRawSql("DROP TABLE logs WHERE $__orgFilter")).toContain("not allowed")

	// rejects an author-supplied SETTINGS clause
	expect
		.soft(validateRawSql("SELECT 1 WHERE $__orgFilter SETTINGS max_execution_time=3000"))
		.toContain("SETTINGS is managed by Maple")

	// rejects multiple statements
	expect.soft(validateRawSql("SELECT 1 WHERE $__orgFilter; SELECT 2")).toContain("Multiple SQL statements")

	// rejects a non-SELECT query
	expect.soft(validateRawSql("EXPLAIN SELECT 1 WHERE $__orgFilter")).toContain("must be a SELECT query")

	// rejects an unknown macro
	expect.soft(validateRawSql("SELECT $__nope FROM logs WHERE $__orgFilter")).toContain("Unknown macro")

	// accepts a query that ends with FORMAT — the driver owns the wire format
	expect
		.soft(
			validateRawSql(
				"SELECT 1 FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp) FORMAT JSONEachRow",
			),
		)
		.toBeNull()

	// declared dashboard variables named after SQL keywords do not collide with keyword checks
	expect
		.soft(
			validateRawSql(
				"SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) AND ServiceName = $settings AND Operation = ${drop}",
				{ variableNames: ["settings", "drop"] },
			),
		)
		.toBeNull()
	// real SETTINGS clauses still fail even when a `settings` variable is declared
	expect
		.soft(
			validateRawSql(
				"SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) SETTINGS max_execution_time=3000",
				{ variableNames: ["settings"] },
			),
		)
		.toContain("SETTINGS is managed by Maple")
	// undeclared $settings is not substituted away
	expect
		.soft(
			validateRawSql(
				"SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) AND ServiceName = $settings",
			),
		)
		.toContain("SETTINGS is managed by Maple")
})

it("withScalarReduction on PromQL", () => {
	{
		// gives a PromQL stat a stat display type, so `first` reads the newest point
		const repaired = withScalarReduction(makePromqlDataSource({ query: "vector(time())" }), true)
		expect.soft(repaired).toMatchObject({
			kind: "promql",
			displayType: "stat",
			transform: { reduceToValue: { field: "value", aggregate: "first" } },
		})
	}
	{
		// keeps a display type the caller chose
		const source = makePromqlDataSource({ query: "up", displayType: "gauge" })
		expect.soft(withScalarReduction(source, true)).toMatchObject({ displayType: "gauge" })
	}
	{
		// replaces a line display type on a scalar, whose rows would be oldest first
		const source = makePromqlDataSource({ query: "up", displayType: "line" })
		expect.soft(withScalarReduction(source, true)).toMatchObject({ displayType: "stat" })
	}
})
