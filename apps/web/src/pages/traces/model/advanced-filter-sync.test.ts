import { describe, expect, it } from "vitest"

import { applyWhereClause, formatAttributeClause, parseWhereClause } from "./advanced-filter-sync"
import { Array as Arr } from "effect"

describe("parseWhereClause", () => {
	it("parses service.name", () => {
		const { filters } = parseWhereClause('service.name = "checkout"')
		expect(filters.service).toBe("checkout")
	})

	it("parses service alias", () => {
		const { filters } = parseWhereClause('service = "checkout"')
		expect(filters.service).toBe("checkout")
	})

	it("parses span.name", () => {
		const { filters } = parseWhereClause('span.name = "GET /orders"')
		expect(filters.spanName).toBe("GET /orders")
	})

	it("parses deployment.environment and aliases", () => {
		expect(parseWhereClause('deployment.environment = "production"').filters.deploymentEnv).toBe(
			"production",
		)
		expect(parseWhereClause('environment = "staging"').filters.deploymentEnv).toBe("staging")
		expect(parseWhereClause('env = "dev"').filters.deploymentEnv).toBe("dev")
	})

	it("parses http.method and http.status_code", () => {
		const { filters } = parseWhereClause('http.method = "POST" AND http.status_code = "404"')
		expect(filters.httpMethod).toBe("POST")
		expect(filters.httpStatusCode).toBe("404")
	})

	it("parses has_error = true", () => {
		const { filters } = parseWhereClause("has_error = true")
		expect(filters.hasError).toBe(true)
	})

	it("drops has_error = false", () => {
		const { filters } = parseWhereClause("has_error = false")
		expect(filters.hasError).toBeUndefined()
	})

	it("parses root_only = false", () => {
		const { filters } = parseWhereClause("root_only = false")
		expect(filters.rootOnly).toBe(false)
	})

	it("drops root_only = true", () => {
		const { filters } = parseWhereClause("root_only = true")
		expect(filters.rootOnly).toBeUndefined()
	})

	it("parses duration bounds", () => {
		const { filters } = parseWhereClause("min_duration_ms = 25 AND max_duration_ms = 1500")
		expect(filters.minDurationMs).toBe(25)
		expect(filters.maxDurationMs).toBe(1500)
	})

	it("parses attr.* keys", () => {
		const { filters } = parseWhereClause('attr.http.route = "/orders/:id"')
		expect(filters.attributeFilters).toEqual([
			{ key: "http.route", value: "/orders/:id", matchMode: undefined },
		])
	})

	it("parses resource.* keys", () => {
		const { filters } = parseWhereClause('resource.service.version = "1.2.3"')
		expect(filters.resourceAttributeFilters).toEqual([
			{ key: "service.version", value: "1.2.3", matchMode: undefined },
		])
	})

	it("parses multiple attr.* filters", () => {
		const { filters } = parseWhereClause(
			'attr.http.route = "/api" AND attr.db.system = "postgresql" AND attr.http.method = "POST"',
		)
		expect(filters.attributeFilters).toEqual([
			{ key: "http.route", value: "/api", matchMode: undefined },
			{ key: "db.system", value: "postgresql", matchMode: undefined },
			{ key: "http.method", value: "POST", matchMode: undefined },
		])
	})

	it("treats an unrecognised key as a span attribute", () => {
		const { filters, warnings } = parseWhereClause('request.id = "req_01M2G2ZJ"')
		expect(filters.attributeFilters).toEqual([
			{ key: "request.id", value: "req_01M2G2ZJ", matchMode: undefined },
		])
		expect(warnings).toEqual([])
	})

	it("reads span.kind, status.code and status.message as span fields under their exact key", () => {
		const { filters, warnings } = parseWhereClause(
			'Span.Kind = Client AND STATUS.CODE != error AND status.message contains "timeout"',
		)
		expect(warnings).toEqual([])
		expect(filters.attributeFilters).toEqual([
			{ key: "span.kind", value: "Client" },
			{ key: "status.code", value: "error", negated: true },
			{ key: "status.message", value: "timeout", matchMode: "contains" },
		])
	})

	it("keeps an attribute named like a span field apart from the field", () => {
		const { filters, warnings } = parseWhereClause(
			'attr.span.kind = "Client" AND (status.code = Error OR attr.status.code = "E42")',
		)
		expect(warnings).toEqual([])
		expect(filters.attributeFilters).toEqual([
			{ key: "attr.span.kind", value: "Client" },
			{ key: "status.code", value: "Error", or: [{ key: "attr.status.code", value: "E42" }] },
		])
	})

	it("ORs span kinds, and a kind with an attribute", () => {
		const { filters, warnings } = parseWhereClause(
			'(span.kind = Server OR span.kind = Consumer) AND (status.code = Error OR attr.retry = "true")',
		)
		expect(warnings).toEqual([])
		expect(filters.attributeFilters).toEqual([
			{ key: "span.kind", value: "Server", or: [{ key: "span.kind", value: "Consumer" }] },
			{ key: "status.code", value: "Error", or: [{ key: "retry", value: "true" }] },
		])
	})

	it("lowers has and !has to an array membership filter", () => {
		const { filters, warnings } = parseWhereClause(
			'attr.tags has "blue" AND feature.flags !has beta AND resource.host.ip has "10.0.0.1"',
		)
		expect(warnings).toEqual([])
		expect(filters.attributeFilters).toEqual([
			{ key: "tags", value: "blue", matchMode: "has" },
			{ key: "feature.flags", value: "beta", matchMode: "has", negated: true },
		])
		expect(filters.resourceAttributeFilters).toEqual([
			{ key: "host.ip", value: "10.0.0.1", matchMode: "has" },
		])
	})

	it("rejects has on a named field instead of matching the value exactly", () => {
		const { filters, warnings } = parseWhereClause('service.name has "api"')
		expect(filters.service).toBeUndefined()
		expect(warnings).toEqual(["service.name supports only =, != and contains; ignoring has"])
	})

	it("keeps attribute key case as typed", () => {
		const { filters } = parseWhereClause('attr.userId = "u1" AND tenantId != "t1"')
		expect(Arr.map(filters.attributeFilters, (f) => f.key)).toEqual(["userId", "tenantId"])
	})

	it("lowers range operators on a bare attribute key to comparison filters", () => {
		const { filters, warnings } = parseWhereClause("retry.count > 3 AND attr.size <= 10")
		expect(filters.attributeFilters).toEqual([
			{ key: "retry.count", value: "3", matchMode: "gt" },
			{ key: "size", value: "10", matchMode: "lte" },
		])
		expect(warnings).toEqual([])
	})

	it("lowers exists / !exists to a presence filter, never an empty-value match", () => {
		const { filters, warnings } = parseWhereClause(
			"attr.user.id exists AND resource.k8s.pod.name !exists",
		)
		expect(filters.attributeFilters).toEqual([{ key: "user.id", value: "", matchMode: "exists" }])
		expect(filters.resourceAttributeFilters).toEqual([
			{ key: "k8s.pod.name", value: "", matchMode: "exists", negated: true },
		])
		expect(warnings).toEqual([])
	})

	it.each([
		["service.name > 3", "service.name supports only =, != and contains; ignoring >"],
		['service.name !contains "x"', "service.name supports only =, != and contains; ignoring !contains"],
		["span.name exists", "span.name supports only =, != and contains; ignoring exists"],
		['http.method contains "PO"', "http.method supports only = and !=; ignoring contains"],
		['http.status_code > "400"', "http.status_code supports only = and !=; ignoring >"],
		["has_error != true", "has_error supports only =; ignoring !="],
		["min_duration_ms > 5", "min_duration_ms supports only =; ignoring >"],
	])("warns instead of degrading %s into an exact match", (clause, warning) => {
		const { filters, warnings } = parseWhereClause(clause)
		expect(warnings).toEqual([warning])
		expect(filters).toEqual({ attributeFilters: [], resourceAttributeFilters: [] })
	})

	it("caps attr.* filters at 5 and warns about the rest", () => {
		const clause = Arr.join(
			Array.from({ length: 7 }, (_, i) => `attr.key${i} = "val${i}"`),
			" AND ",
		)
		const { filters, warnings } = parseWhereClause(clause)
		expect(filters.attributeFilters).toHaveLength(5)
		expect(Arr.getUnsafe(filters.attributeFilters, 4).key).toBe("key4")
		expect(warnings).toHaveLength(2)
	})

	it("warns for unclosed quotes", () => {
		const result = parseWhereClause('service.name = "check')
		expect(result.warnings).toHaveLength(1)
	})

	it("warns for an invalid number", () => {
		const result = parseWhereClause("min_duration_ms = nope")
		expect(result.warnings).toEqual(["Invalid min_duration_ms value ignored: nope"])
		expect(result.filters.minDurationMs).toBeUndefined()
	})

	it("returns empty for empty input", () => {
		const result = parseWhereClause("")
		expect(result.filters.attributeFilters).toEqual([])
		expect(result.filters.resourceAttributeFilters).toEqual([])
		expect(result.warnings).toEqual([])
	})

	it("parses contains operator for service.name", () => {
		const { filters } = parseWhereClause('service.name contains "check"')
		expect(filters.service).toBe("check")
		expect(filters.matchModes).toEqual({ service: "contains" })
	})

	it("parses contains operator case-insensitively", () => {
		const { filters } = parseWhereClause('service.name CONTAINS "check"')
		expect(filters.service).toBe("check")
		expect(filters.matchModes).toEqual({ service: "contains" })
	})

	it("parses contains for attr.* keys", () => {
		const { filters } = parseWhereClause('attr.http.route contains "/api"')
		expect(filters.attributeFilters).toEqual([
			{ key: "http.route", value: "/api", matchMode: "contains" },
		])
	})

	it("does not set matchModes for = operator", () => {
		const { filters } = parseWhereClause('service.name = "checkout"')
		expect(filters.service).toBe("checkout")
		expect(filters.matchModes).toBeUndefined()
	})

	it("routes != on named fields to excluded* arrays", () => {
		const { filters } = parseWhereClause('service.name != "checkout" AND span.name != "GET /health"')
		expect(filters.excludedServices).toEqual(["checkout"])
		expect(filters.excludedSpanNames).toEqual(["GET /health"])
		expect(filters.service).toBeUndefined()
		expect(filters.spanName).toBeUndefined()
	})

	it("reads service.namespace in both polarities", () => {
		// The excludedNamespaces search param and its API mapping shipped before the clause knew the
		// key, so a namespace filter used to survive the sidebar and vanish through the dialog.
		const { filters } = parseWhereClause('service.namespace != "internal"')
		expect(filters.excludedNamespaces).toEqual(["internal"])

		const positive = parseWhereClause('service.namespace = "checkout"').filters
		expect(positive.namespace).toBe("checkout")
	})

	it("marks attr.* filters as negated for !=", () => {
		const { filters } = parseWhereClause('attr.env != "prod"')
		expect(filters.attributeFilters).toEqual([
			{ key: "env", value: "prod", matchMode: undefined, negated: true },
		])
	})

	it("marks attr.* filters as negated for !contains", () => {
		const { filters } = parseWhereClause('attr.http.route !contains "/health"')
		expect(filters.attributeFilters).toEqual([
			{ key: "http.route", value: "/health", matchMode: "contains", negated: true },
		])
	})

	it("aggregates multiple excluded values for the same field", () => {
		const { filters } = parseWhereClause('service.name != "checkout" AND service.name != "billing"')
		expect(filters.excludedServices).toEqual(["checkout", "billing"])
	})
})

describe("formatAttributeClause", () => {
	it("emits the operator each entry asks for, in both polarities", () => {
		expect(formatAttributeClause("attr.", { key: "http.route", value: "/orders/:id" })).toBe(
			'attr.http.route = "/orders/:id"',
		)
		expect(formatAttributeClause("attr.", { key: "env", value: "prod", negated: true })).toBe(
			'attr.env != "prod"',
		)
		expect(
			formatAttributeClause("attr.", { key: "http.route", value: "/api", matchMode: "contains" }),
		).toBe('attr.http.route contains "/api"')
		expect(
			formatAttributeClause("attr.", {
				key: "http.route",
				value: "/health",
				matchMode: "contains",
				negated: true,
			}),
		).toBe('attr.http.route !contains "/health"')
	})

	it("emits exists and comparison operators that parse back to the same entries", () => {
		const entries = [
			{ key: "user.id", value: "", matchMode: "exists" },
			{ key: "retry.count", value: "3", matchMode: "gte" },
		] as const
		const clause = Arr.join(
			Arr.map(entries, (entry) => formatAttributeClause("attr.", entry)),
			" AND ",
		)
		expect(clause).toBe('attr.user.id exists AND attr.retry.count >= "3"')
		expect(parseWhereClause(clause).filters.attributeFilters).toEqual(entries)
		expect(
			formatAttributeClause("resource.", {
				key: "k8s.pod.name",
				value: "",
				matchMode: "exists",
				negated: true,
			}),
		).toBe("resource.k8s.pod.name !exists")
	})

	it("emits has and !has so the clause parses back to the same entry", () => {
		const entries = [
			{ key: "tags", value: "blue", matchMode: "has" as const },
			{ key: "tags", value: "two words", matchMode: "has" as const, negated: true },
		]
		const clause = Arr.join(
			Arr.map(entries, (entry) => formatAttributeClause("attr.", entry)),
			" AND ",
		)
		expect(clause).toBe('attr.tags has "blue" AND attr.tags !has "two words"')
		expect(parseWhereClause(clause).filters.attributeFilters).toEqual(entries)
	})

	it("quotes values with the grammar's quotes, not backslash escapes", () => {
		const clause = formatAttributeClause("attr.", { key: "msg", value: 'say "hi"' })
		expect(clause).toBe(`attr.msg = 'say "hi"'`)
		const { filters, warnings } = parseWhereClause(clause)
		expect(warnings).toEqual([])
		expect(Arr.getUnsafe(filters.attributeFilters, 0).value).toBe('say "hi"')
	})
})

describe("applyWhereClause", () => {
	it("merges parsed values into search params", () => {
		const result = applyWhereClause(
			{ startTime: "2026-02-01 00:00:00", endTime: "2026-02-01 01:00:00" },
			'service.name = "checkout" AND has_error = true',
		)

		expect(result.whereClause).toBe('service.name = "checkout" AND has_error = true')
		expect(result.services).toEqual(["checkout"])
		expect(result.hasError).toBe(true)
		expect(result.startTime).toBe("2026-02-01 00:00:00")
		expect(result.endTime).toBe("2026-02-01 01:00:00")
	})

	it("preserves existing search params when clause doesn't override them", () => {
		const result = applyWhereClause(
			{
				services: ["billing"],
				hasError: true,
				startTime: "2026-02-01 00:00:00",
			},
			'span.name = "POST /pay"',
		)

		expect(result.spanNames).toEqual(["POST /pay"])
		expect(result.services).toEqual(["billing"])
		expect(result.hasError).toBe(true)
	})

	it("overrides search params when clause includes them", () => {
		const result = applyWhereClause({ services: ["billing"] }, 'service.name = "checkout"')

		expect(result.services).toEqual(["checkout"])
	})

	it("clears all filter params when clause is empty", () => {
		const result = applyWhereClause(
			{
				services: ["checkout"],
				hasError: true,
				minDurationMs: 100,
				resourceAttributeFilters: [{ key: "service.version", value: "1.2.3" }],
				serviceMatchMode: "contains" as const,
				excludedServices: ["billing"],
				startTime: "2026-02-01 00:00:00",
			},
			"",
		)

		expect(result.whereClause).toBeUndefined()
		expect(result.services).toBeUndefined()
		expect(result.hasError).toBeUndefined()
		expect(result.minDurationMs).toBeUndefined()
		expect(result.resourceAttributeFilters).toBeUndefined()
		expect(result.serviceMatchMode).toBeUndefined()
		expect(result.excludedServices).toBeUndefined()
		expect(result.startTime).toBe("2026-02-01 00:00:00")
	})

	it("handles incomplete clauses gracefully", () => {
		const result = applyWhereClause({ services: ["billing"] }, 'service.name = "check')

		expect(result.whereClause).toBe('service.name = "check')
		expect(result.services).toEqual(["billing"])
	})

	it("handles whitespace-only clause as empty", () => {
		const result = applyWhereClause({ services: ["checkout"] }, "   ")

		expect(result.whereClause).toBeUndefined()
		expect(result.services).toBeUndefined()
	})

	it("sets serviceMatchMode when contains is used", () => {
		const result = applyWhereClause({}, 'service.name contains "check"')

		expect(result.services).toEqual(["check"])
		expect(result.serviceMatchMode).toBe("contains")
	})

	it("merges excluded named-field clauses into excluded* search params", () => {
		const result = applyWhereClause({}, 'service.name != "checkout" AND span.name != "GET /health"')

		expect(result.excludedServices).toEqual(["checkout"])
		expect(result.excludedSpanNames).toEqual(["GET /health"])
	})
})

describe("applyWhereClause removals", () => {
	it("clears named-field params the previous clause set but the new one drops", () => {
		const result = applyWhereClause(
			{
				whereClause: 'service.name = "checkout" AND span.name = "GET /orders"',
				services: ["checkout"],
				spanNames: ["GET /orders"],
				startTime: "2026-02-01 00:00:00",
			},
			'span.name = "GET /orders"',
		)

		expect(result.services).toBeUndefined()
		expect(result.spanNames).toEqual(["GET /orders"])
		expect(result.startTime).toBe("2026-02-01 00:00:00")
	})

	it("clears boolean and duration params the previous clause set", () => {
		const result = applyWhereClause(
			{
				whereClause:
					'service.name = "checkout" AND has_error = true AND min_duration_ms = 100 AND max_duration_ms = 900 AND root_only = false',
				services: ["checkout"],
				hasError: true,
				minDurationMs: 100,
				maxDurationMs: 900,
				rootOnly: false,
			},
			'service.name = "checkout"',
		)

		expect(result.hasError).toBeUndefined()
		expect(result.minDurationMs).toBeUndefined()
		expect(result.maxDurationMs).toBeUndefined()
		expect(result.rootOnly).toBeUndefined()
		expect(result.services).toEqual(["checkout"])
	})

	it("clears attribute filters the previous clause set", () => {
		const result = applyWhereClause(
			{
				whereClause: 'attr.http.route = "/api" AND resource.service.version = "1.2.3"',
				attributeFilters: [{ key: "http.route", value: "/api" }],
				resourceAttributeFilters: [{ key: "service.version", value: "1.2.3" }],
			},
			'attr.http.route = "/api"',
		)

		expect(result.attributeFilters).toEqual([{ key: "http.route", value: "/api", matchMode: undefined }])
		expect(result.resourceAttributeFilters).toBeUndefined()
	})

	it("clears excluded* params the previous clause set", () => {
		const result = applyWhereClause(
			{
				whereClause: 'service.name != "checkout" AND span.name != "GET /health"',
				excludedServices: ["checkout"],
				excludedSpanNames: ["GET /health"],
			},
			'span.name != "GET /health"',
		)

		expect(result.excludedServices).toBeUndefined()
		expect(result.excludedSpanNames).toEqual(["GET /health"])
	})

	it("clears a match mode the previous clause set", () => {
		const result = applyWhereClause(
			{
				whereClause: 'service.name contains "check"',
				services: ["check"],
				serviceMatchMode: "contains",
			},
			'service.name = "checkout"',
		)

		expect(result.services).toEqual(["checkout"])
		expect(result.serviceMatchMode).toBeUndefined()
	})

	it("keeps params the previous clause never set", () => {
		const result = applyWhereClause(
			{
				whereClause: 'span.name = "GET /orders"',
				spanNames: ["GET /orders"],
				services: ["billing"],
				hasError: true,
			},
			'span.name = "POST /pay"',
		)

		expect(result.spanNames).toEqual(["POST /pay"])
		expect(result.services).toEqual(["billing"])
		expect(result.hasError).toBe(true)
	})
})

describe("OR groups", () => {
	it("parses an attribute group onto one entry with or alternatives", () => {
		const { filters, warnings } = parseWhereClause(
			'root_only = false AND (messaging.destination.name = "kafka" OR messaging.destination.name !exists)',
		)
		expect(warnings).toEqual([])
		expect(filters.rootOnly).toBe(false)
		expect(filters.attributeFilters).toEqual([
			{
				key: "messaging.destination.name",
				value: "kafka",
				or: [{ key: "messaging.destination.name", value: "", matchMode: "exists", negated: true }],
			},
		])
	})

	it("rejects a group that ORs a named field or mixes maps", () => {
		for (const whereClause of [
			'(service.name = "api" OR attr.x = "1")',
			'(attr.x = "1" OR resource.y = "2")',
		]) {
			const { filters, warnings } = parseWhereClause(whereClause)
			expect(filters.attributeFilters).toEqual([])
			expect(filters.resourceAttributeFilters).toEqual([])
			expect(filters.service).toBeUndefined()
			expect(warnings).toHaveLength(1)
			expect(warnings[0]).toContain("OR group ignored")
		}
	})

	it("round-trips a group through formatAttributeClause", () => {
		const whereClause = '(attr.a = "1" OR attr.b !exists)'
		const { filters } = parseWhereClause(whereClause)
		expect(formatAttributeClause("attr.", Arr.getUnsafe(filters.attributeFilters, 0))).toBe(whereClause)
	})
})
