import { describe, expect, it } from "vitest"
import { applyLogsWhereClause, parseLogsWhereClause } from "@maple/views/logs/explorer/advanced-filter-sync"

describe("applyLogsWhereClause", () => {
	it("syncs service, severity, environment and namespace into the sidebar's params", () => {
		const search = applyLogsWhereClause(
			{},
			'service.name = "checkout" AND severity = "ERROR" AND env contains "prod" AND service.namespace = "shop"',
		)
		expect(search).toMatchObject({
			services: ["checkout"],
			severities: ["ERROR"],
			deploymentEnvs: ["prod"],
			deploymentEnvMatchMode: "contains",
			namespaces: ["shop"],
		})
		expect(search.namespaceMatchMode).toBeUndefined()
	})

	it("turns != into exclusions and body into the text search", () => {
		const search = applyLogsWhereClause(
			{},
			'severity != "DEBUG" AND service != "cron" AND body contains "timeout"',
		)
		expect(search).toMatchObject({
			excludedSeverities: ["DEBUG"],
			excludedServices: ["cron"],
			search: "timeout",
		})
	})

	it("keeps every attribute operator, resource attributes and OR groups", () => {
		const search = applyLogsWhereClause(
			{},
			'attr.http.route contains "/api" AND attr.retry.count > 2 AND resource.k8s.pod.name exists AND (attr.user.id = "a" OR attr.user.id = "b") AND request.id != "x"',
		)
		expect(search.attributeFilters).toEqual([
			{ key: "http.route", value: "/api", matchMode: "contains" },
			{ key: "retry.count", value: "2", matchMode: "gt" },
			{ key: "request.id", value: "x", negated: true },
			{ key: "user.id", value: "a", or: [{ key: "user.id", value: "b" }] },
		])
		expect(search.resourceAttributeFilters).toEqual([
			{ key: "k8s.pod.name", value: "", matchMode: "exists" },
		])
	})

	it("a new clause drops what the old one set but keeps sidebar picks", () => {
		const first = applyLogsWhereClause(
			{ severities: ["WARN"] },
			'service.name = "checkout" AND attr.a = "1"',
		)
		const second = applyLogsWhereClause({ ...first, severities: ["WARN"] }, 'attr.b = "2"')
		expect(second.services).toBeUndefined()
		expect(second.attributeFilters).toEqual([{ key: "b", value: "2" }])
		expect(second.severities).toEqual(["WARN"])
		expect(second.whereClause).toBe('attr.b = "2"')
	})

	it("an empty clause clears every param a clause can set, the trace scope stays", () => {
		const search = applyLogsWhereClause(
			{ whereClause: 'severity = "ERROR"', severities: ["ERROR"], search: "x", traceId: "abc" },
			"  ",
		)
		expect([search.whereClause, search.severities, search.search, search.traceId]).toEqual([
			undefined,
			undefined,
			undefined,
			"abc",
		])
	})
})

describe("parseLogsWhereClause", () => {
	it("reports operators a named field cannot take instead of guessing", () => {
		const { warnings, filters } = parseLogsWhereClause(
			'service.name contains "check" AND severity < "INFO" AND body != "x"',
		)
		expect(filters.service).toBeUndefined()
		expect(filters.severity).toBeUndefined()
		expect(filters.body).toBeUndefined()
		expect(warnings).toEqual([
			"service.name supports only = and !=; ignoring contains",
			"severity supports only =, !=, >= and >; ignoring <",
			"body supports only contains; ignoring !=",
		])
	})

	it("refuses an OR group over named fields", () => {
		const { warnings, filters } = parseLogsWhereClause('(service.name = "a" OR service.name = "b")')
		expect(filters.attributeFilters).toEqual([])
		expect(warnings).toEqual([
			"OR group ignored: only attribute filters can be OR-ed: (service.name OR service.name)",
		])
	})
})

describe("the severity floor in a where clause", () => {
	it("reads `severity >=` as a floor on the severity number, beside an exact severity", () => {
		const { filters, warnings } = parseLogsWhereClause('severity >= "WARN" AND severity != "FATAL"')
		expect(warnings).toEqual([])
		expect(filters.minSeverity).toBe(13)
		expect(filters.excludedSeverities).toEqual(["FATAL"])
	})

	it("reads `>` as the next level up, any case, and a bare severity number", () => {
		expect(parseLogsWhereClause("severity > warn").filters.minSeverity).toBe(17)
		expect(parseLogsWhereClause('severity >= "warning"').filters.minSeverity).toBe(13)
		expect(parseLogsWhereClause("severity >= 14").filters.minSeverity).toBe(14)
	})

	it("keeps the higher of two floors, whatever their order: the clauses are ANDed", () => {
		expect(parseLogsWhereClause('severity >= "ERROR" AND severity >= "WARN"').filters.minSeverity).toBe(
			17,
		)
		expect(parseLogsWhereClause('severity >= "WARN" AND severity > "WARN"').filters.minSeverity).toBe(17)
	})

	it("warns on a value that names no level instead of dropping the floor silently", () => {
		const { filters, warnings } = parseLogsWhereClause('severity >= "loud" AND severity > "FATAL"')
		expect(filters.minSeverity).toBeUndefined()
		expect(warnings).toEqual([
			"severity >= takes a level (TRACE, DEBUG, INFO, WARN, ERROR, FATAL) or a severity number; ignoring loud",
			"severity > takes a level (TRACE, DEBUG, INFO, WARN, ERROR, FATAL) or a severity number; ignoring FATAL",
		])
	})

	it("sets the floor param, and a later clause without it clears it", () => {
		const applied = applyLogsWhereClause({ services: ["api"] }, 'severity >= "ERROR"')
		expect(applied.minSeverity).toBe(17)
		expect(applied.services).toEqual(["api"])
		expect(applyLogsWhereClause(applied, 'body contains "x"').minSeverity).toBeUndefined()
	})
})

describe("the instrumentation scope in a where clause", () => {
	it("filters scope.name and scope.version under the scope's OpenTelemetry attribute keys", () => {
		const { filters, warnings } = parseLogsWhereClause(
			'scope.name = "job-runner" AND scope.version contains "2." AND scope.name != "http-server"',
		)
		expect(warnings).toEqual([])
		expect(filters.attributeFilters).toEqual([
			{ key: "otel.scope.name", value: "job-runner" },
			{ key: "otel.scope.version", value: "2.", matchMode: "contains" },
			{ key: "otel.scope.name", value: "http-server", negated: true },
		])
	})

	it("refuses an ordered comparison, which would read a version as a number", () => {
		const { filters, warnings } = parseLogsWhereClause('scope.version >= "2"')
		expect(filters.attributeFilters).toEqual([])
		expect(warnings).toEqual(["scope.version supports only =, !=, contains and exists; ignoring >="])
	})

	it("takes an OR group of scopes", () => {
		const { filters, warnings } = parseLogsWhereClause('(scope.name = "a" OR scope.name = "b")')
		expect(warnings).toEqual([])
		expect(filters.attributeFilters).toEqual([
			{ key: "otel.scope.name", value: "a", or: [{ key: "otel.scope.name", value: "b" }] },
		])
	})
})
