import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import type { AttributeFilter } from "@maple/domain/query-engine"
import { logsListQuery } from "./ch/queries/logs"
import { tracesListQuery } from "./ch/queries/traces"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
}

const spanSql = (filter: AttributeFilter) =>
	compileUnsafe(tracesListQuery({ attributeFilters: [filter] }), baseParams).sql

const logSql = (filter: AttributeFilter) =>
	compileUnsafe(logsListQuery({ attributeFilters: [filter] }), baseParams).sql

const equals = (key: string): AttributeFilter => ({ key, value: "x", mode: "equals" })

it("semconv aliases on attribute filters", () => {
	// keeps the trace list's pre-extraction order for HTTP method and status
	const legacyFirst =
		"if(SpanAttributes['http.method'] != '', SpanAttributes['http.method'], SpanAttributes['http.request.method']) = 'x'"
	expect.soft(spanSql(equals("http.method"))).toContain(legacyFirst)
	expect.soft(spanSql(equals("http.request.method"))).toContain(legacyFirst)
	const legacyStatusFirst =
		"if(SpanAttributes['http.status_code'] != '', SpanAttributes['http.status_code'], SpanAttributes['http.response.status_code']) = 'x'"
	expect.soft(spanSql(equals("http.status_code"))).toContain(legacyStatusFirst)
	expect.soft(spanSql(equals("http.response.status_code"))).toContain(legacyStatusFirst)

	// does not alias a camelCase mistake or an unrelated key
	expect.soft(spanSql(equals("url.full"))).not.toContain("httpUrl")
	expect.soft(spanSql(equals("tenant.id"))).toContain("SpanAttributes['tenant.id'] = 'x'")
})

describe("an attribute named like a span field", () => {
	it("is read as written on logs and resources, whose keys are never escaped", () => {
		expect(logSql({ key: "attr.status.message", value: "x", mode: "equals" })).toContain(
			"LogAttributes['attr.status.message'] = 'x'",
		)
		expect(logSql(equals("span.kind"))).toContain("LogAttributes['span.kind'] = 'x'")
	})
})

describe("span fields as filter keys", () => {
	it("accepts trace filters in any casing", () => {
		for (const [key, value, expected] of [
			["span.kind", "client", "SpanKind = 'Client'"],
			["span.kind", "SERVER", "SpanKind = 'Server'"],
			["span.kind", "SPAN_KIND_PRODUCER", "SpanKind = 'Producer'"],
			["status.code", "error", "StatusCode = 'Error'"],
			["status.code", "OK", "StatusCode = 'Ok'"],
			["status.code", "STATUS_CODE_UNSET", "StatusCode = 'Unset'"],
		] as const) {
			expect.soft(spanSql({ key, value, mode: "equals" }), String(key)).toContain(expected)
		}
	})
})

describe("array membership on attribute filters", () => {
	it("escapes the value as a string literal", () => {
		expect(spanSql({ key: "tags", value: "it's \\ here", mode: "has" })).toContain("'it\\'s \\\\ here')")
	})
})
