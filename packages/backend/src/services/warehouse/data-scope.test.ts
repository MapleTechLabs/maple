import { isDatasourceDefinition } from "@maple-dev/effect-orm/tinybird"
import * as Datasources from "@maple/domain/tinybird"
import { collectQueryCatalog } from "@maple/query-engine/benchmark"
import { Array as Arr, Effect, Option, Order, Record as Rec } from "effect"
import { describe, expect, it } from "vitest"
import { locatorAnswers, rowFilterFor, SCOPED_DATASOURCES } from "./data-scope"
import { withoutStringLiterals } from "./warehouse-catalog"

const datasources = new Map(
	Arr.map(Arr.filter(Rec.values(Datasources), isDatasourceDefinition), (datasource) => [
		datasource._name,
		Rec.keys(datasource._schema),
	]),
)

const REQUIRED_COLUMN = {
	namespace: "ServiceNamespace",
	resource: "ResourceAttributes",
	locator: "TraceId",
} as const

describe("datasources a namespace-limited role may read", () => {
	// A filter on a column a datasource lacks fails every read of it; a datasource without OrgId is
	// in no org token at all.
	it("each has the column its filter is written on, and an org column", () => {
		const broken = Arr.flatMap(Arr.fromIterable(SCOPED_DATASOURCES), ([name, kind]) => {
			const columns = datasources.get(name)
			if (columns === undefined) return [`${name} is not a datasource`]
			return [
				...(columns.includes(REQUIRED_COLUMN[kind])
					? []
					: [`${name} has no ${REQUIRED_COLUMN[kind]}`]),
				...(columns.includes("OrgId") ? [] : [`${name} has no OrgId`]),
			]
		})
		expect(broken).toEqual([])
	})

	it("every one that has a namespace column is filtered on it", () => {
		const loose = Arr.filter(
			Arr.fromIterable(SCOPED_DATASOURCES),
			([name, kind]) =>
				kind !== "namespace" && (datasources.get(name) ?? []).includes("ServiceNamespace"),
		)
		expect(loose).toEqual([])
	})

	// A locator is not filtered by namespace, so nothing it holds may become a limited role's
	// answer. Every compiled read of one feeds a seek into another table or returns a trace's
	// times only, except the ones named here, which `limitedRowFilters` refuses such a role.
	it("only the listed compiled queries answer with a locator's rows", () => {
		const locators = Arr.flatMap(Arr.fromIterable(SCOPED_DATASOURCES), ([name, kind]) =>
			kind === "locator" ? [name] : [],
		)
		const catalog = Effect.runSync(collectQueryCatalog)
		const reads = (pattern: (locator: string) => RegExp) =>
			Arr.some(catalog, (entry) => Arr.some(locators, (locator) => pattern(locator).test(entry.sql)))
		// Both safe shapes exist today; with neither found, the patterns have stopped matching.
		expect(reads((locator) => new RegExp(`IN \\(SELECT(?:(?!SELECT)[\\s\\S])*?FROM ${locator}\\b`))).toBe(
			true,
		)
		expect(reads((locator) => new RegExp(`AS endTimestamp\\s+FROM ${locator}\\b`))).toBe(true)
		const answering = Arr.flatMap(catalog, (entry) =>
			Arr.some(
				locators,
				(locator) => locatorAnswers(withoutStringLiterals(entry.sql), locator).length > 0,
			)
				? [`${entry.source}:${entry.name}`]
				: [],
		)
		// The trace list paged over the index (rootless traces, span counts) and the root facet.
		expect(Arr.sort(Arr.dedupe(answering), Order.String)).toEqual([
			"builder:traceListQuery",
			"builder:traceRootFacetQuery",
			"query-spec:traces.facets",
			"query-spec:traces.list",
		])
	})

	it("tells a seek and a trace's times from an answer", () => {
		const seek =
			"SELECT 1 FROM traces WHERE (traces.ServiceName, traces.TraceId) IN (SELECT trace_index.ServiceName AS ServiceName, trace_index.TraceId AS TraceId FROM trace_index WHERE OrgId = 'o')"
		const times =
			"SELECT trace_index.TraceId AS traceId, min(trace_index.MinTimestamp) AS timestamp, max(trace_index.MaxTimestamp) AS endTimestamp FROM trace_index WHERE OrgId = 'o' GROUP BY traceId"
		const counted = "SELECT count() AS traces FROM trace_index WHERE OrgId = 'o'"
		const paged = `SELECT 1 FROM traces WHERE traces.TraceId IN (SELECT traceId FROM (SELECT trace_index.TraceId AS traceId, sum(trace_index.SpanCount) AS spans FROM trace_index GROUP BY traceId))`
		expect(locatorAnswers(seek, "trace_index")).toEqual([])
		expect(locatorAnswers(times, "trace_index")).toEqual([])
		expect(locatorAnswers(counted, "trace_index")).toEqual(["count() AS traces"])
		expect(locatorAnswers(paged, "trace_index")).toEqual([
			"trace_index.TraceId AS traceId, sum(trace_index.SpanCount) AS spans",
		])
	})
})

describe("rowFilterFor", () => {
	it("has no filter for a datasource that is not listed, or that only names a service", () => {
		for (const datasource of [
			"session_replay_events",
			"error_events",
			"metric_catalog",
			"not_a_datasource",
		]) {
			expect(rowFilterFor(datasource, ["checkout"], "compiled")).toEqual(Option.none())
		}
	})

	it("filters on the datasource's own namespace", () => {
		expect(rowFilterFor("trace_list_mv", ["checkout", "payments"], "compiled")).toEqual(
			Option.some("ServiceNamespace IN ('checkout', 'payments')"),
		)
		expect(rowFilterFor("traces", ["checkout"], "caller-sql")).toEqual(
			Option.some("ResourceAttributes['service.namespace'] IN ('checkout')"),
		)
	})

	it("matches no row for no namespace instead of writing an empty IN", () => {
		expect(rowFilterFor("trace_list_mv", [], "compiled")).toEqual(Option.some("1 = 0"))
		expect(rowFilterFor("logs", [], "caller-sql")).toEqual(Option.some("1 = 0"))
	})

	it("writes no value that could end the string it is quoted in", () => {
		const hostile = ["ok", "it's", "back\\slash", "semi;colon", "new\nline", "paren)", "back`tick"]
		expect(rowFilterFor("logs", hostile, "compiled")).toEqual(
			Option.some("ResourceAttributes['service.namespace'] IN ('ok')"),
		)
		expect(rowFilterFor("logs", ["it's"], "compiled")).toEqual(Option.some("1 = 0"))
	})

	it("lets a query Maple compiled seek through a locator, and leaves it out of caller SQL", () => {
		expect(rowFilterFor("trace_index", ["checkout"], "compiled")).toEqual(Option.some("1 = 1"))
		expect(rowFilterFor("trace_index", ["checkout"], "caller-sql")).toEqual(Option.none())
	})
})

describe("withoutStringLiterals", () => {
	it("empties literals, escaped quotes included, and leaves the statement around them", () => {
		expect(
			withoutStringLiterals(
				"SELECT 1 FROM logs WHERE Body ILIKE '%audit_log%' AND a = 'it\\'s' AND b = 'x''y'",
			),
		).toBe("SELECT 1 FROM logs WHERE Body ILIKE '' AND a = '' AND b = ''")
	})
})
