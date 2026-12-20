import { describe, expect, it } from "vitest"
import {
	addsRawSql,
	dataSourceEndpoint,
	dataSourceQuerySet,
	dataSourceRawSql,
	dataSourceRouteParams,
	holdsRawSql,
	isQueryDataSource,
} from "./access"

/**
 * The accessors' whole job is that a v2 data source and the v3 one it migrates
 * to read IDENTICALLY. Each case below states both shapes and asserts one
 * result, so a drift between them fails here rather than at the version flip.
 */

const draft = { id: "q1", name: "A", aggregation: "count", dataSource: "traces" }
const formula = { id: "f1", name: "F1", expression: "A / B", legend: "ratio" }

it("dataSourceQuerySet", () => {
	// reads a timeseries query set from either version
	const v2 = {
		endpoint: "custom_query_builder_timeseries",
		params: { queries: [draft], formulas: [formula], comparison: { mode: "previous_period" } },
	}
	const v3 = {
		kind: "query",
		resultShape: "timeseries",
		queries: [draft],
		formulas: [formula],
		comparison: { mode: "previous_period" },
	}
	const expected = {
		resultShape: "timeseries",
		queries: [draft],
		formulas: [formula],
		comparison: { mode: "previous_period" },
	}
	expect.soft(dataSourceQuerySet(v2)).toEqual(expected)
	expect.soft(dataSourceQuerySet(v3)).toEqual(expected)

	// derives the result shape from the endpoint on v2
	expect
		.soft(dataSourceQuerySet({ endpoint: "custom_query_builder_breakdown" })?.resultShape)
		.toBe("breakdown")
	expect.soft(dataSourceQuerySet({ endpoint: "custom_query_builder_list" })?.resultShape).toBe("list")

	// returns null for a fixed-route endpoint
	expect.soft(dataSourceQuerySet({ endpoint: "service_overview", params: { x: 1 } })).toBeNull()
	expect.soft(dataSourceQuerySet({ kind: "route", endpoint: "service_overview" })).toBeNull()

	// returns null for raw SQL, markdown and junk
	expect.soft(dataSourceQuerySet({ endpoint: "raw_sql_chart" })).toBeNull()
	expect.soft(dataSourceQuerySet({ kind: "raw_sql", sql: "SELECT 1" })).toBeNull()
	expect.soft(dataSourceQuerySet({ kind: "static" })).toBeNull()
	expect.soft(dataSourceQuerySet(null)).toBeNull()
	expect.soft(dataSourceQuerySet("nope")).toBeNull()

	// reports what is stored rather than what would decode
	// A read accessor, not a validator. The MCP inspector and the template
	// checker both want to see the malformed draft in order to report on it;
	// silently dropping it would make a broken widget look empty.
	const malformed = { id: "q1" }
	expect
		.soft(dataSourceQuerySet({ kind: "query", resultShape: "list", queries: [malformed] })?.queries)
		.toEqual([malformed])

	// treats absent or non-array queries as empty, not as a failure
	expect.soft(dataSourceQuerySet({ endpoint: "custom_query_builder_timeseries" })?.queries).toEqual([])
	expect
		.soft(
			dataSourceQuerySet({ endpoint: "custom_query_builder_timeseries", params: { queries: "x" } })
				?.queries,
		)
		.toEqual([])
})

it("dataSourceRawSql", () => {
	// reads the payload from either version
	const expected = { sql: "SELECT 1", displayType: "line", granularitySeconds: 60 }
	expect
		.soft(
			dataSourceRawSql({
				endpoint: "raw_sql_chart",
				params: { sql: "SELECT 1", displayType: "line", granularitySeconds: 60 },
			}),
		)
		.toEqual(expected)
	expect
		.soft(
			dataSourceRawSql({
				kind: "raw_sql",
				sql: "SELECT 1",
				displayType: "line",
				granularitySeconds: 60,
			}),
		)
		.toEqual(expected)
	expect
		.soft(
			dataSourceRawSql({
				kind: "route",
				endpoint: "raw_sql_chart",
				params: { sql: "SELECT 1", displayType: "line", granularitySeconds: 60 },
			}),
		)
		.toEqual(expected)

	// returns an empty string for a widget saved before any SQL was written
	// Representable and meaningful — callers warn about it. Null would make it
	// indistinguishable from "this isn't a raw-SQL widget".
	expect.soft(dataSourceRawSql({ endpoint: "raw_sql_chart", params: {} })?.sql).toBe("")
	expect.soft(dataSourceRawSql({ kind: "raw_sql" })?.sql).toBe("")
	expect.soft(dataSourceRawSql({ kind: "route", endpoint: "raw_sql_chart" })?.sql).toBe("")

	// returns null for anything that is not raw SQL
	expect.soft(dataSourceRawSql({ endpoint: "custom_query_builder_timeseries" })).toBeNull()
	expect.soft(dataSourceRawSql({ kind: "query", resultShape: "timeseries", queries: [] })).toBeNull()
	expect
		.soft(dataSourceRawSql({ kind: "route", endpoint: "service_overview", params: { sql: "SELECT 1" } }))
		.toBeNull()
})

it("dataSourceEndpoint", () => {
	// reads the endpoint on v2 and on a v3 route
	expect.soft(dataSourceEndpoint({ endpoint: "service_overview" })).toBe("service_overview")
	expect.soft(dataSourceEndpoint({ kind: "route", endpoint: "service_overview" })).toBe("service_overview")

	// returns null for a typed v3 arm rather than inventing a legacy name
	// Synthesising "custom_query_builder_timeseries" here would re-create the
	// endpoint-string sniffing the typed union exists to remove.
	expect.soft(dataSourceEndpoint({ kind: "query", resultShape: "timeseries", queries: [] })).toBeNull()
	expect.soft(dataSourceEndpoint({ kind: "raw_sql", sql: "" })).toBeNull()
	expect.soft(dataSourceEndpoint({ kind: "static" })).toBeNull()
})

it("dataSourceRouteParams", () => {
	// reads the bag for a curated route on either version
	expect.soft(dataSourceRouteParams({ endpoint: "service_overview", params: { limit: 5 } })).toEqual({
		limit: 5,
	})
	expect
		.soft(dataSourceRouteParams({ kind: "route", endpoint: "service_overview", params: { limit: 5 } }))
		.toEqual({ limit: 5 })

	// returns undefined for a typed v3 arm — nothing opaque is left
	expect.soft(dataSourceRouteParams({ kind: "query", resultShape: "list", queries: [] })).toBeUndefined()
	expect.soft(dataSourceRouteParams({ kind: "raw_sql", sql: "SELECT 1" })).toBeUndefined()

	// refuses the v2 bag of a query-builder or raw-SQL widget
	// The asymmetry guard: on v2 these physically have a `params` bag, and
	// handing it back would give v2 an answer v3 cannot give — a caller written
	// against it would break at the version flip, silently.
	expect
		.soft(
			dataSourceRouteParams({
				endpoint: "custom_query_builder_timeseries",
				params: { queries: [draft] },
			}),
		)
		.toBeUndefined()
	expect
		.soft(dataSourceRouteParams({ endpoint: "raw_sql_chart", params: { sql: "SELECT 1" } }))
		.toBeUndefined()
})

describe("isQueryDataSource", () => {
	it("agrees with dataSourceQuerySet across both versions", () => {
		for (const source of [
			{ endpoint: "custom_query_builder_timeseries", params: { queries: [draft] } },
			{ kind: "query", resultShape: "timeseries", queries: [draft] },
			{ endpoint: "service_overview" },
			{ kind: "raw_sql", sql: "SELECT 1" },
			null,
		]) {
			expect(isQueryDataSource(source)).toBe(dataSourceQuerySet(source) !== null)
		}
	})
})

describe("holdsRawSql", () => {
	const sql = { kind: "raw_sql", sql: "SELECT 1" }
	const routeSql = { kind: "route", endpoint: "raw_sql_chart", params: { sql: "SELECT 1" } }
	it("finds raw SQL in a tile and in a stat's sparkline", () => {
		expect(holdsRawSql([{ dataSource: sql }])).toBe(true)
		expect(holdsRawSql([{ dataSource: routeSql }])).toBe(true)
		expect(holdsRawSql([{ dataSource: {}, display: { sparkline: { dataSource: sql } } }])).toBe(true)
		expect(holdsRawSql([{ dataSource: {}, display: { sparkline: { dataSource: routeSql } } }])).toBe(true)
		expect(holdsRawSql([{ dataSource: {} }, { display: {} }])).toBe(false)
	})

	it("detects new or changed route-shaped raw_sql_chart in addsRawSql", () => {
		expect(addsRawSql([], [{ dataSource: routeSql }])).toBe(true)
		expect(addsRawSql([{ dataSource: routeSql }], [{ dataSource: routeSql }])).toBe(false)
		expect(
			addsRawSql(
				[{ dataSource: routeSql }],
				[{ dataSource: { kind: "route", endpoint: "raw_sql_chart", params: { sql: "SELECT 2" } } }],
			),
		).toBe(true)
	})
})
