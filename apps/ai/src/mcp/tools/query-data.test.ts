import { describe, expect, it } from "vitest"
import { Effect, Option, Result, Schema } from "effect"
import { QuerySpec } from "@maple/domain/query-engine"
import {
	buildRawSpec,
	engineAttributeFilters,
	matchedNoRows,
	misplacedFilter,
	renderQueryData,
	type ResolvedQuery,
} from "./query-data"

import { renderToolDoc } from "../lib/tool-doc"
import { logAttributeKeys, pickAttributeScope } from "../lib/attribute-scope"

type Params = Parameters<typeof buildRawSpec>[0]

const params = (overrides: Partial<Params>): Params => ({
	source: "traces",
	kind: "breakdown",
	limit: 10,
	...overrides,
})

const resolved = (overrides: Partial<ResolvedQuery> = {}): ResolvedQuery => ({
	metric: "count",
	groupBy: "attribute",
	attributeScope: "span",
	...overrides,
})

const decode = (raw: Record<string, unknown>) => Schema.decodeUnknownSync(QuerySpec)(raw)

it("buildRawSpec", () => {
	{
		// groups traces by a resource attribute on the resource map
		const spec = buildRawSpec(
			params({ group_by: "resource_attribute", attribute_key: "deployment.environment" }),
			resolved({ attributeScope: "resource" }),
		)
		expect(spec).toMatchObject({
			groupBy: "attribute",
			filters: { groupByResourceAttributeKey: "deployment.environment" },
		})
		expect(() => decode(spec)).not.toThrow()
	}
	{
		// filters traces on a resource attribute when the key resolved to resource
		const spec = buildRawSpec(
			params({ group_by: "service", attribute_key: "k8s.pod.name", attribute_value: "api-0" }),
			resolved({ groupBy: "service", attributeScope: "resource" }),
		)
		expect.soft(spec).toMatchObject({
			filters: { resourceAttributeFilters: [{ key: "k8s.pod.name", value: "api-0", mode: "equals" }] },
		})
		expect.soft(spec).not.toHaveProperty("filters.attributeFilters")
	}
	{
		// keeps the value filter when grouping metrics by the same label
		const spec = buildRawSpec(
			params({
				source: "metrics",
				metric_name: "system.filesystem.usage",
				metric_type: "gauge",
				group_by: "attribute",
				attribute_key: "mountpoint",
				attribute_value: "/var/lib/scylla",
			}),
			resolved({ metric: "avg" }),
		)
		expect(spec).toMatchObject({
			groupBy: "attribute",
			filters: {
				groupByAttributeKey: "mountpoint",
				attributeFilters: [{ key: "mountpoint", value: "/var/lib/scylla", mode: "equals" }],
			},
		})
		expect(() => decode(spec)).not.toThrow()
	}
	{
		// breaks metrics down by a resource attribute instead of falling back to service
		const spec = buildRawSpec(
			params({
				source: "metrics",
				metric_name: "k8s.pod.cpu.usage",
				metric_type: "gauge",
				group_by: "resource_attribute",
				attribute_key: "deployment.environment.name",
			}),
			resolved({ metric: "avg", groupBy: "resource_attribute", attributeScope: "resource" }),
		)
		expect(spec).toMatchObject({
			groupBy: "resource_attribute",
			filters: { groupByResourceAttributeKey: "deployment.environment.name" },
		})
		expect(() => decode(spec)).not.toThrow()
	}
	{
		// groups a logs timeseries by a log attribute or a resource attribute
		const attribute = buildRawSpec(
			params({
				source: "logs",
				kind: "timeseries",
				group_by: "attribute",
				attribute_key: "http.route",
			}),
			resolved(),
		)
		expect(attribute).toMatchObject({
			kind: "timeseries",
			groupBy: ["attribute"],
			filters: { groupByAttributeKey: "http.route" },
		})
		expect(() => decode(attribute)).not.toThrow()
		const resource = buildRawSpec(
			params({
				source: "logs",
				kind: "timeseries",
				group_by: "attribute",
				attribute_key: "k8s.pod.name",
			}),
			resolved({ groupBy: "resource_attribute", attributeScope: "resource" }),
		)
		expect(resource).toMatchObject({
			groupBy: ["resource_attribute"],
			filters: { groupByResourceAttributeKey: "k8s.pod.name" },
		})
		expect(() => decode(resource)).not.toThrow()
	}
	{
		// matches span_name as a substring when asked, and filters logs by attribute and environment
		expect(
			buildRawSpec(
				params({ group_by: "service", span_name: "reset" }),
				resolved({ groupBy: "service", spanNameContains: true }),
			),
		).toMatchObject({ filters: { spanName: "reset", matchModes: { spanName: "contains" } } })
		const logs = buildRawSpec(
			params({
				source: "logs",
				attribute_key: "code.file",
				attribute_value: "a.ts",
				environments: ["prod"],
			}),
			resolved({ groupBy: "service" }),
		)
		expect(logs).toMatchObject({
			filters: { environments: ["prod"], attributeFilters: [{ key: "code.file", value: "a.ts" }] },
		})
		expect(() => decode(logs)).not.toThrow()
	}
})

it("names a filter the source does not read, instead of answering without it", () => {
	const misplaced = (overrides: Partial<Params>) =>
		Option.getOrUndefined(misplacedFilter(params(overrides)))
	expect(misplaced({ source: "metrics", span_name: "GET /pay" })).toEqual({
		name: "span_name",
		sources: "traces",
	})
	expect(misplaced({ source: "product_events", environments: ["production"] })).toEqual({
		name: "environments",
		sources: "traces, logs, metrics",
	})
	expect(
		misplaced({ source: "traces", span_name: "GET /pay", environments: ["production"] }),
	).toBeUndefined()
	// Spelled out but off is not a filter.
	expect(misplaced({ source: "logs", root_spans_only: false, commit_shas: [] })).toBeUndefined()
})

it("product events", () => {
	{
		// filters on the event's session and reads a numeric prop for sum
		const spec = buildRawSpec(
			params({
				source: "product_events",
				metric: "sum",
				value_attribute: "amount",
				group_by: "utm_source",
				event_name: ["plan_started"],
				country: "DE",
				device_type: "mobile",
			}),
			resolved({ metric: "sum", groupBy: "utm_source" }),
		)
		expect(spec).toMatchObject({
			source: "product_events",
			metric: "sum",
			groupBy: "utm_source",
			filters: {
				eventNames: ["plan_started"],
				valueAttributeKey: "amount",
				country: "DE",
				deviceType: "mobile",
			},
		})
		expect(() => decode(spec)).not.toThrow()
	}
	{
		// leaves the value prop out of a count, which would not read it
		const spec = buildRawSpec(
			params({ source: "product_events", value_attribute: "amount", group_by: "event_name" }),
			resolved({ metric: "groups", groupBy: "event_name" }),
		)
		expect(spec).not.toHaveProperty("filters.valueAttributeKey")
		expect(() => decode(spec)).not.toThrow()
	}
})

describe("attribute_filters", () => {
	it("keeps a product event filter on the one map events have, whatever scope was asked", () => {
		const spec = buildRawSpec(
			params({
				source: "product_events",
				group_by: "event_name",
				attribute_key: "plan",
				attribute_value: "pro",
				attribute_scope: "resource",
			}),
			resolved({ groupBy: "event_name", attributeScope: "resource" }),
		)
		expect.soft(Schema.decodeUnknownSync(QuerySpec)(spec)).toMatchObject({
			filters: { attributeFilters: [{ key: "plan", value: "pro", mode: "equals" }] },
		})

		// reads the mode from what was sent
		const filters = engineAttributeFilters([
			{ key: "http.route", value: "/checkout" },
			{ key: "http.response.status_code", value: 500, mode: "gte", negated: true },
			{ key: "plan", values: ["pro", "team"] },
			{ key: " user.id ", scope: "resource" },
			{ key: "feature.flags", value: "new-checkout", mode: "has" },
		])
		expect
			.soft(Result.getOrThrow(filters))
			.toEqual([
				{ filter: { key: "http.route", mode: "equals", value: "/checkout" } },
				{ filter: { key: "http.response.status_code", mode: "gte", value: "500", negated: true } },
				{ filter: { key: "plan", mode: "in", values: ["pro", "team"] } },
				{ scope: "resource", filter: { key: "user.id", mode: "exists" } },
				{ filter: { key: "feature.flags", mode: "has", value: "new-checkout" } },
			])
	})

	it("refuses a condition that cannot run", () => {
		for (const [filters, reason] of [
			[[{ key: "http.route", mode: "contains" as const }], "mode=contains needs a `value`"],
			[[{ key: "tags", mode: "has" as const }], "mode=has needs a `value`"],
			[[{ key: "plan", mode: "in" as const }], "mode=in needs a non-empty `values` array"],
			[[{ key: "plan", values: [] }], "mode=in needs a non-empty `values` array"],
			[[{ key: "plan", value: "pro", values: ["team"] }], "not both"],
			[[{ key: "plan", mode: "exists" as const, value: "pro" }], "mode=exists takes no `value`"],
			[[{ key: "plan", mode: "contains" as const, values: ["pro"] }], "`values` is for mode=in"],
			[[{ key: "http.response.status_code", mode: "gte" as const, value: "5xx" }], "is not one"],
			[[{ key: "  ", value: "x" }], "empty `key`"],
			[
				Array.from({ length: 9 }, (_, index) => ({ key: `k${index}`, value: "v" })),
				"at most 8 conditions",
			],
		] as const) {
			const result = engineAttributeFilters(filters)
			expect.soft(Result.isFailure(result) ? result.failure : "accepted", reason).toContain(reason)
		}
	})
})

describe("logAttributeKeys", () => {
	const scopeOf = (
		key: string,
		recordKeys: Option.Option<ReadonlyArray<string>>,
		resourceKeys: ReadonlyArray<string>,
	) => {
		const known = Effect.runSync(logAttributeKeys(recordKeys, Effect.succeed(resourceKeys)))
		return pickAttributeScope(key, known.primary, known.resource)
	}

	it("puts a key the log records lack on the resource, for a service that sends no traces", () => {
		expect(scopeOf("host.name", Option.some(["http.route", "user.id"]), [])).toBe("resource")
		expect(scopeOf("http.route", Option.some(["http.route", "user.id"]), [])).toBe("span")
	})
})

it("tells a measured zero from a span name that matched nothing", () => {
	const series = (values: ReadonlyArray<Record<string, number>>) => ({
		kind: "timeseries" as const,
		data: values.map((value, index) => ({ bucket: `2026-01-01T00:0${index}:00.000Z`, series: value })),
	})
	expect(matchedNoRows(series([{ all: 0 }, {}]))).toBe(false)
	expect(matchedNoRows(series([{}, {}]))).toBe(true)
	expect(matchedNoRows({ kind: "breakdown", data: [] })).toBe(true)
})

describe("renderQueryData", () => {
	const chart = (overrides: Partial<Parameters<typeof renderQueryData>[0]>) =>
		renderToolDoc(
			renderQueryData({
				timeRange: { start: "2026-01-01 00:00:00", end: "2026-01-01 06:00:00" },
				kind: "breakdown",
				metric: "count",
				unit: "number",
				queryContext: { source: "logs" },
				result: { kind: "breakdown", data: [{ name: "api", value: 1 }] },
				...overrides,
			}),
		)

	it("keeps the chart's filters in the call it suggests", () => {
		const filters = [{ key: "http.route", value: "/pay", mode: "equals" }]
		const logs = chart({
			queryContext: {
				source: "logs",
				serviceName: "api",
				environments: ["production"],
				severity: "ERROR",
				attributeFilters: filters,
			},
		})
		expect(logs).toContain('environment="production" severity="ERROR"')
		expect(logs).toContain("http.route")
		const traces = chart({
			queryContext: { source: "traces", rootSpansOnly: true, attributeFilters: filters },
		})
		expect(traces).toContain("root_only=true")
		expect(traces).toContain("attribute_filters=")
	})

	it("opens the failing traces of an error chart, and the logs of the top service", () => {
		expect(chart({ metric: "error_rate", queryContext: { source: "traces" } })).toContain(
			"has_error=true",
		)
		expect(chart({ queryContext: { source: "traces", errorsOnly: true } })).toContain("has_error=true")
		expect(chart({ queryContext: { source: "traces" } })).not.toContain("has_error")
		// A failed child span can sit under an entry span that succeeded.
		expect(chart({ metric: "error_rate", queryContext: { source: "traces" } })).toContain(
			"span_level=true",
		)
		expect(
			chart({ metric: "error_rate", queryContext: { source: "traces", rootSpansOnly: true } }),
		).not.toContain("span_level")
		expect(chart({ groupBy: "service", queryContext: { source: "logs" } })).toContain('service="')
	})

	it("says when a breakdown stopped at its limit", () => {
		expect(chart({ queryContext: { source: "logs", limit: 1 } })).toContain(
			"Showing 1 groups, the `limit`; raise it (up to 100) for more.",
		)
		expect(chart({ queryContext: { source: "logs", limit: 2 } })).not.toContain("Showing")
	})
})
