import { describe, expect, it } from "vitest"
import { fixUnknownIdentifier } from "./sql-identifiers"

const unknown = (name: string) => `Unknown expression or function identifier \`${name}\` in scope SELECT`

describe("fixUnknownIdentifier", () => {
	it("repairs unknown identifiers", () => {
		for (const [sql, name, expected] of [
			[
				"SELECT service.name FROM traces WHERE $__orgFilter",
				"service.name",
				"SELECT ServiceName FROM traces WHERE $__orgFilter",
			],
			[
				"SELECT Events.Name FROM traces WHERE $__orgFilter",
				"Events.Name",
				"SELECT EventsName FROM traces WHERE $__orgFilter",
			],
			[
				"SELECT `Events.Name` FROM traces WHERE $__orgFilter",
				"Events.Name",
				"SELECT EventsName FROM traces WHERE $__orgFilter",
			],
			[
				"SELECT trace_id FROM logs WHERE $__orgFilter",
				"trace_id",
				"SELECT TraceId FROM logs WHERE $__orgFilter",
			],
			[
				"SELECT ServiceVersion FROM traces WHERE $__orgFilter",
				"ServiceVersion",
				"SELECT ResourceAttributes['service.version'] FROM traces WHERE $__orgFilter",
			],
			[
				"SELECT t.trace_id FROM traces t WHERE $__orgFilter(t)",
				"t.trace_id",
				"SELECT t.TraceId FROM traces t WHERE $__orgFilter(t)",
			],
		] as const) {
			expect(fixUnknownIdentifier(sql, unknown(name))?.sql, String(sql)).toBe(expected)
		}
	})

	it("leaves string literals and comments alone", () => {
		const sql =
			"SELECT service.name FROM traces WHERE $__orgFilter AND Body LIKE '%service.name%' -- service.name"
		expect(fixUnknownIdentifier(sql, unknown("service.name"))?.sql).toBe(
			"SELECT ServiceName FROM traces WHERE $__orgFilter AND Body LIKE '%service.name%' -- service.name",
		)
	})

	it("keeps a literal intact next to a backticked name that contains a quote", () => {
		const sql =
			"SELECT `it's`, count() FROM traces WHERE $__orgFilter AND SpanName = 'service.name' AND service.name = 'a' GROUP BY 1"
		expect(fixUnknownIdentifier(sql, unknown("service.name"))?.sql).toBe(
			"SELECT `it's`, count() FROM traces WHERE $__orgFilter AND SpanName = 'service.name' AND ServiceName = 'a' GROUP BY 1",
		)
	})

	it("never renames a table alias declared without AS", () => {
		const sql = "SELECT service FROM traces service WHERE $__orgFilter(service)"
		expect(fixUnknownIdentifier(sql, unknown("service"))).toBeUndefined()
	})

	it("never renames the alias of a CTE reference", () => {
		const sql =
			"WITH s AS (SELECT ServiceName FROM traces) SELECT service FROM s service WHERE $__orgFilter(service)"
		expect(fixUnknownIdentifier(sql, unknown("service"))).toBeUndefined()
	})

	// Two candidate columns, or none on the tables read: no guess.
	it("leaves ambiguous identifiers alone", () => {
		for (const [sql, name] of [
			["SELECT Severity FROM logs WHERE $__orgFilter", "Severity"],
			["SELECT CommitSha FROM service_operations_hourly WHERE $__orgFilter", "CommitSha"],
			["SELECT http.response.status_code FROM traces WHERE $__orgFilter", "http.response.status_code"],
			["SELECT Count FROM traces WHERE $__orgFilter", "Count"],
		] as const) {
			expect(fixUnknownIdentifier(sql, unknown(name)), String(sql)).toBeUndefined()
		}
	})

	// Only FROM/JOIN/comma positions name tables: not a literal, not an alias.
	it("resolves identifiers against the only table in scope", () => {
		for (const [sql, expected] of [
			[
				"SELECT service.name FROM logs WHERE $__orgFilter AND Body = '`traces`'",
				"SELECT ServiceName FROM logs WHERE $__orgFilter AND Body = '`traces`'",
			],
			[
				"SELECT service.name FROM logs AS traces WHERE $__orgFilter",
				"SELECT ServiceName FROM logs AS traces WHERE $__orgFilter",
			],
		] as const) {
			expect(fixUnknownIdentifier(sql, unknown("service.name"))?.sql, String(sql)).toBe(expected)
		}
	})

	it("declines a qualified fix when the qualifier names relations in two scopes", () => {
		const sql =
			"WITH t AS (SELECT ServiceName AS span_name FROM traces WHERE $__orgFilter) SELECT t.span_name FROM t " +
			"WHERE t.span_name IN (SELECT t.span_name FROM traces t WHERE $__orgFilter(t))"
		expect(fixUnknownIdentifier(sql, unknown("t.span_name"))).toBeUndefined()
	})
})
