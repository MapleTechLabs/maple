import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import { SEMCONV_RENAME_ROWS } from "@maple/domain/semconv"
import type { AttributeFilter } from "@maple/domain/query-engine"
import { Array as Arr } from "effect"
import { logsListQuery } from "./ch/queries/logs"
import { tracesListQuery } from "./ch/queries/traces"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
}

const spanSql = (filter: AttributeFilter) =>
	compileUnsafe(tracesListQuery({ attributeFilters: [filter] }), baseParams).sql
const spanResourceSql = (filter: AttributeFilter) =>
	compileUnsafe(tracesListQuery({ resourceAttributeFilters: [filter] }), baseParams).sql
const logSql = (filter: AttributeFilter) =>
	compileUnsafe(logsListQuery({ attributeFilters: [filter] }), baseParams).sql
const logResourceSql = (filter: AttributeFilter) =>
	compileUnsafe(logsListQuery({ resourceAttributeFilters: [filter] }), baseParams).sql

const equals = (key: string): AttributeFilter => ({ key, value: "x", mode: "equals" })

const deprecatedRenames = Arr.filter(SEMCONV_RENAME_ROWS, (row) => row.category === "deprecated")
const spanRenames = Arr.filter(deprecatedRenames, (row) => row.scope === "span")
const resourceRenames = Arr.filter(deprecatedRenames, (row) => row.scope === "resource")

describe("semconv aliases on attribute filters", () => {
	it("covers every deprecated rename in the table, not a hand list", () => {
		expect(spanRenames.length).toBeGreaterThanOrEqual(30)
		expect(resourceRenames.length).toBeGreaterThanOrEqual(2)
	})

	it.each(spanRenames)(
		"a span filter on $canonical also reads $deprecated, and the reverse",
		({ canonical, deprecated }) => {
			expect(spanSql(equals(canonical))).toContain(`SpanAttributes['${deprecated}']`)
			expect(spanSql(equals(deprecated))).toContain(`SpanAttributes['${canonical}']`)
		},
	)

	it.each(spanRenames)(
		"a log filter on $canonical also reads $deprecated, and the reverse",
		({ canonical, deprecated }) => {
			expect(logSql(equals(canonical))).toContain(`LogAttributes['${deprecated}']`)
			expect(logSql(equals(deprecated))).toContain(`LogAttributes['${canonical}']`)
		},
	)

	it.each(resourceRenames)(
		"a resource filter on $canonical also reads $deprecated, on spans and logs",
		({ canonical, deprecated }) => {
			expect(spanResourceSql(equals(canonical))).toContain(`ResourceAttributes['${deprecated}']`)
			expect(spanResourceSql(equals(deprecated))).toContain(`ResourceAttributes['${canonical}']`)
			expect(logResourceSql(equals(canonical))).toContain(`ResourceAttributes['${deprecated}']`)
			expect(logResourceSql(equals(deprecated))).toContain(`ResourceAttributes['${canonical}']`)
		},
	)

	it("reads the spelling the user typed first", () => {
		expect(spanSql(equals("url.full"))).toContain(
			"if(SpanAttributes['url.full'] != '', SpanAttributes['url.full'], SpanAttributes['http.url']) = 'x'",
		)
		expect(spanSql(equals("http.url"))).toContain(
			"if(SpanAttributes['http.url'] != '', SpanAttributes['http.url'], SpanAttributes['url.full']) = 'x'",
		)
	})

	it("keeps the trace list's pre-extraction order for HTTP method and status", () => {
		const legacyFirst =
			"if(SpanAttributes['http.method'] != '', SpanAttributes['http.method'], SpanAttributes['http.request.method']) = 'x'"
		expect(spanSql(equals("http.method"))).toContain(legacyFirst)
		expect(spanSql(equals("http.request.method"))).toContain(legacyFirst)
		const legacyStatusFirst =
			"if(SpanAttributes['http.status_code'] != '', SpanAttributes['http.status_code'], SpanAttributes['http.response.status_code']) = 'x'"
		expect(spanSql(equals("http.status_code"))).toContain(legacyStatusFirst)
		expect(spanSql(equals("http.response.status_code"))).toContain(legacyStatusFirst)
	})

	it("matches any old key folded into one current key when the typed key is absent", () => {
		const sql = spanSql(equals("server.port"))
		expect(sql).toContain("SpanAttributes['server.port'] = ''")
		expect(sql).toContain(
			"SpanAttributes['net.host.port'] != '' AND SpanAttributes['net.host.port'] = 'x'",
		)
		const numeric = spanSql({ key: "server.port", value: "1024", mode: "gt" })
		expect(numeric).toContain("toFloat64OrZero(SpanAttributes['net.host.port']) > 1024")
		// The service map's last fallback for an HTTP target stays reachable behind the older keys.
		expect(spanSql(equals("server.address"))).toContain(
			"SpanAttributes['url.authority'] != '' AND SpanAttributes['url.authority'] = 'x'",
		)
	})

	it("a key with one other spelling keeps the plain first-non-empty compare", () => {
		expect(spanSql(equals("url.full"))).not.toContain("SpanAttributes['url.full'] = ''")
		expect(spanSql(equals("net.host.port"))).not.toContain("SpanAttributes['net.peer.port']")
	})

	it("does not alias a camelCase mistake or an unrelated key", () => {
		expect(spanSql(equals("url.full"))).not.toContain("httpUrl")
		expect(spanSql(equals("tenant.id"))).toContain("SpanAttributes['tenant.id'] = 'x'")
	})

	it("a filter on a deprecated key does not read its sibling renames", () => {
		const sql = spanSql(equals("net.peer.name"))
		expect(sql).toContain("SpanAttributes['server.address']")
		expect(sql).not.toContain("SpanAttributes['http.host']")
	})
})

describe("an attribute named like a span field", () => {
	it("is read from the span attribute map under its `attr.` key", () => {
		const attribute = spanSql({ key: "attr.span.kind", value: "Client", mode: "equals" })
		expect(attribute).toContain("SpanAttributes['span.kind'] = 'Client'")
		expect(attribute).not.toContain("SpanKind = 'Client'")
		expect(spanSql({ key: "attr.status.code", mode: "exists" })).toContain(
			"mapContains(SpanAttributes, 'status.code')",
		)
		// An attribute literally stored as `attr.span.kind` carries one more prefix as a filter key.
		expect(spanSql({ key: "attr.attr.span.kind", value: "custom", mode: "equals" })).toContain(
			"SpanAttributes['attr.span.kind'] = 'custom'",
		)
	})

	it("is read as written on logs and resources, whose keys are never escaped", () => {
		expect(logSql({ key: "attr.status.message", value: "x", mode: "equals" })).toContain(
			"LogAttributes['attr.status.message'] = 'x'",
		)
		expect(logSql(equals("span.kind"))).toContain("LogAttributes['span.kind'] = 'x'")
	})

	it("leaves any other `attr.`-prefixed key as the attribute it literally names", () => {
		expect(spanSql(equals("attr.custom"))).toContain("SpanAttributes['attr.custom'] = 'x'")
	})
})

describe("span fields as filter keys", () => {
	it("reads kind and status from their columns, not the attribute map", () => {
		const kind = spanSql({ key: "span.kind", value: "Client", mode: "equals" })
		expect(kind).toContain("SpanKind = 'Client'")
		expect(kind).not.toContain("SpanAttributes['span.kind']")
		expect(spanSql({ key: "status.code", value: "Error", mode: "equals" })).toContain(
			"StatusCode = 'Error'",
		)
		expect(spanSql({ key: "status.message", value: "timeout", mode: "contains" })).toContain(
			"positionCaseInsensitive(StatusMessage, 'timeout') > 0",
		)
	})

	it.each([
		["span.kind", "client", "SpanKind = 'Client'"],
		["span.kind", "SERVER", "SpanKind = 'Server'"],
		["span.kind", "SPAN_KIND_PRODUCER", "SpanKind = 'Producer'"],
		["status.code", "error", "StatusCode = 'Error'"],
		["status.code", "OK", "StatusCode = 'Ok'"],
		["status.code", "STATUS_CODE_UNSET", "StatusCode = 'Unset'"],
	])("accepts %s = %s in any casing", (key, value, expected) => {
		expect(spanSql({ key, value, mode: "equals" })).toContain(expected)
	})

	it("stores a set of kinds in the stored spelling too", () => {
		expect(spanSql({ key: "span.kind", values: ["server", "CONSUMER"], mode: "in" })).toContain(
			"SpanKind IN ('Server', 'Consumer')",
		)
	})

	it("negates and tests presence on the column", () => {
		expect(spanSql({ key: "span.kind", value: "internal", mode: "equals", negated: true })).toContain(
			"NOT (SpanKind = 'Internal')",
		)
		expect(spanSql({ key: "status.message", mode: "exists" })).toContain("StatusMessage != ''")
		expect(spanSql({ key: "status.message", mode: "exists", negated: true })).toContain(
			"NOT (StatusMessage != '')",
		)
	})

	it("keeps a status message as typed", () => {
		expect(spanSql({ key: "status.message", value: "Error", mode: "equals" })).toContain(
			"StatusMessage = 'Error'",
		)
		expect(spanSql({ key: "status.message", value: "ok", mode: "equals" })).toContain(
			"StatusMessage = 'ok'",
		)
	})

	it("stays an attribute on logs and resources, which have no such columns", () => {
		expect(logSql(equals("span.kind"))).toContain("LogAttributes['span.kind'] = 'x'")
		expect(spanResourceSql(equals("status.code"))).toContain("ResourceAttributes['status.code'] = 'x'")
	})
})

describe("array membership on attribute filters", () => {
	const elements = (map: string, key: string) =>
		`arrayMap(x -> if(startsWith(x, '"'), JSONExtractString(x), x), JSONExtractArrayRaw(${map}['${key}']))`

	it("matches an element of the JSON array a span or log attribute stores", () => {
		expect(spanSql({ key: "tags", value: "blue", mode: "has" })).toContain(
			`has((${elements("SpanAttributes", "tags")}), 'blue')`,
		)
		expect(logSql({ key: "tags", value: "blue", mode: "has" })).toContain(
			`has((${elements("LogAttributes", "tags")}), 'blue')`,
		)
	})

	it("reads membership on a span field as equality: a field holds one value", () => {
		expect(spanSql({ key: "span.kind", value: "client", mode: "has" })).toBe(
			spanSql({ key: "span.kind", value: "Client", mode: "equals" }),
		)
		expect(spanSql({ key: "status.code", value: "Error", mode: "has", negated: true })).toBe(
			spanSql({ key: "status.code", value: "Error", mode: "equals", negated: true }),
		)
		// The attribute of that name is still an array.
		expect(spanSql({ key: "attr.span.kind", value: "Client", mode: "has" })).toContain(
			`has((${elements("SpanAttributes", "span.kind")}), 'Client')`,
		)
	})

	it("escapes the value as a string literal", () => {
		expect(spanSql({ key: "tags", value: "it's \\ here", mode: "has" })).toContain("'it\\'s \\\\ here')")
	})

	it("negates as a whole, so a row without the attribute is kept", () => {
		expect(spanSql({ key: "tags", value: "blue", mode: "has", negated: true })).toContain(
			`NOT (has((${elements("SpanAttributes", "tags")}), 'blue'))`,
		)
	})
})
