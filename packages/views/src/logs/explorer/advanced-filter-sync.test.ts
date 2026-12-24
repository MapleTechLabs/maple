import { String as Str } from "effect"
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

it("takes the names a log line and its trace go by elsewhere", () => {
	const traceId = "4bf92f3577b34da6a3ce929d0e0e4736"
	const search = applyLogsWhereClause(
		{},
		`trace_id = "${Str.toUpperCase(traceId)}" AND message contains "timeout"`,
	)
	expect(search).toMatchObject({ traceId, search: "timeout" })
	expect(search.attributeFilters).toBeUndefined()
	// the trace scope goes with the clause that set it
	expect(applyLogsWhereClause(search, 'severity != "info"')).toMatchObject({
		traceId: undefined,
		excludedSeverities: ["info"],
	})
	expect(applyLogsWhereClause(search, "").traceId).toBeUndefined()
	// a link from when trace_id was read as an attribute lets go of it too
	expect(
		applyLogsWhereClause(
			{
				whereClause: `trace_id = "${traceId}"`,
				attributeFilters: [{ key: "trace_id", value: traceId }],
			},
			'severity = "ERROR"',
		).attributeFilters,
	).toBeUndefined()
	expect(parseLogsWhereClause('attr.message = "x"').filters.attributeFilters).toEqual([
		{ key: "message", value: "x" },
	])
})

it("says what it cannot filter by", () => {
	const { filters, warnings } = parseLogsWhereClause('trace_id = "4bf9" AND span_id = "00f067aa0ba902b7"')
	expect(filters.attributeFilters).toEqual([])
	expect(warnings).toEqual([
		"trace_id takes a whole trace id; ignoring 4bf9",
		"Logs filter by trace_id, not by span; ignoring span_id",
	])
})
