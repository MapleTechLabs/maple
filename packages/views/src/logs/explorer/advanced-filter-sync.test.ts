import { describe, expect, it } from "vitest"
import { applyLogsWhereClause, parseLogsWhereClause } from "@maple/views/logs/explorer/advanced-filter-sync"

it("applyLogsWhereClause", () => {
	{
		// syncs service, severity, environment and namespace into the sidebar's params
		const search = applyLogsWhereClause(
			{},
			'service.name = "checkout" AND severity = "ERROR" AND env contains "prod" AND service.namespace = "shop"',
		)
		expect.soft(search).toMatchObject({
			services: ["checkout"],
			severities: ["ERROR"],
			deploymentEnvs: ["prod"],
			deploymentEnvMatchMode: "contains",
			namespaces: ["shop"],
		})
		expect.soft(search.namespaceMatchMode).toBeUndefined()
	}
	{
		// an empty clause clears every param a clause can set, the trace scope stays
		const search = applyLogsWhereClause(
			{ whereClause: 'severity = "ERROR"', severities: ["ERROR"], search: "x", traceId: "abc" },
			"  ",
		)
		expect
			.soft([search.whereClause, search.severities, search.search, search.traceId])
			.toEqual([undefined, undefined, undefined, "abc"])
	}
})

describe("the severity floor in a where clause", () => {
	it("reads `>` as the next level up, any case, and a bare severity number", () => {
		expect(parseLogsWhereClause("severity > warn").filters.minSeverity).toBe(17)
		expect(parseLogsWhereClause('severity >= "warning"').filters.minSeverity).toBe(13)
		expect(parseLogsWhereClause("severity >= 14").filters.minSeverity).toBe(14)
	})
})

it("the instrumentation scope in a where clause", () => {
	{
		// filters scope.name and scope.version under the scope's OpenTelemetry attribute keys
		const { filters, warnings } = parseLogsWhereClause(
			'scope.name = "job-runner" AND scope.version contains "2." AND scope.name != "http-server"',
		)
		expect.soft(warnings).toEqual([])
		expect.soft(filters.attributeFilters).toEqual([
			{ key: "otel.scope.name", value: "job-runner" },
			{ key: "otel.scope.version", value: "2.", matchMode: "contains" },
			{ key: "otel.scope.name", value: "http-server", negated: true },
		])
	}
	{
		// refuses an ordered comparison, which would read a version as a number
		const { filters, warnings } = parseLogsWhereClause('scope.version >= "2"')
		expect.soft(filters.attributeFilters).toEqual([])
		expect.soft(warnings).toEqual(["scope.version supports only =, !=, contains and exists; ignoring >="])
	}
	{
		// takes an OR group of scopes
		const { filters, warnings } = parseLogsWhereClause('(scope.name = "a" OR scope.name = "b")')
		expect.soft(warnings).toEqual([])
		expect
			.soft(filters.attributeFilters)
			.toEqual([{ key: "otel.scope.name", value: "a", or: [{ key: "otel.scope.name", value: "b" }] }])
	}
})
