import { describe, expect, it } from "vitest"

import type { QueryBuilderQueryDraftPayload } from "@maple/query-model"
import type { QueryBuilderDataSource } from "@maple/query-model"
import {
	buildBreakdownQuerySpec,
	buildTimeseriesQuerySpec,
	CUMULATIVE_SUM_NOTE,
	formatFiltersAsWhereClause,
	getMetricsAggregations,
	GROUP_BY_TOKENS,
	resetAggregationForMetricType,
	resolveGroupBy,
} from "./model"
import { Array as Arr, Exit, Schema, String as Str } from "effect"
import {
	QueryEngineExecuteRequest,
	TRACES_NUMERIC_ATTRIBUTE_KEY_MAX_LENGTH,
} from "@maple/domain/query-engine"

// Minimal traces draft factory — only the fields the builder reads matter; the
// rest satisfy the payload shape.
function tracesDraft(overrides: Partial<QueryBuilderQueryDraftPayload> = {}): QueryBuilderQueryDraftPayload {
	return {
		id: "q1",
		name: "A",
		enabled: true,
		hidden: false,
		dataSource: "traces",
		aggregation: "count",
		whereClause: "",
		stepInterval: "",
		orderByDirection: "desc",
		addOns: { groupBy: false, having: false, orderBy: false, limit: false, legend: false },
		groupBy: [],
		having: "",
		orderBy: "",
		limit: "",
		legend: "",
		...overrides,
	}
}

function attrFilters(whereClause: string) {
	const result = buildTimeseriesQuerySpec(tracesDraft({ whereClause }))
	const filters = (result.query as { filters?: { attributeFilters?: unknown[] } } | null)?.filters
	return { warnings: result.warnings, attributeFilters: filters?.attributeFilters ?? [], filters }
}

it("buildTimeseriesQuerySpec where-clause → attribute filters", () => {
	{
		// auto-prefixes a bare attribute key instead of silently dropping it
		const { warnings, attributeFilters } = attrFilters('query.context = "tracesList"')
		expect.soft(warnings).toEqual([])
		expect.soft(attributeFilters).toEqual([{ key: "query.context", mode: "equals", value: "tracesList" }])
	}

	// maps exists / !exists with no value
	expect
		.soft(attrFilters("db.system exists").attributeFilters)
		.toEqual([{ key: "db.system", mode: "exists" }])
	expect
		.soft(attrFilters("db.system !exists").attributeFilters)
		.toEqual([{ key: "db.system", mode: "exists", negated: true }])

	{
		// keeps recognized structured keys bare (no attr prefix)
		const { attributeFilters, filters } = attrFilters('service.name = "api"')
		expect.soft(attributeFilters).toEqual([])
		expect.soft((filters as { serviceName?: string }).serviceName).toBe("api")
	}
	{
		// warns (blocking) when the 5 attr-filter cap is exceeded
		const clause = Arr.join(["a = 1", "b = 2", "c = 3", "d = 4", "e = 5", "f = 6"], " AND ")
		const { warnings, attributeFilters } = attrFilters(clause)
		expect.soft(attributeFilters).toHaveLength(5)
		expect.soft(Arr.some(warnings, (w) => Str.includes("Maximum of 5 attr.* filters")(w))).toBe(true)
	}
})

describe("traces structured keys honor the operator", () => {
	function tracesFilters(whereClause: string) {
		const result = buildTimeseriesQuerySpec(tracesDraft({ whereClause }))
		return {
			warnings: result.warnings,
			filters: (result.query as { filters?: Record<string, unknown> } | null)?.filters,
		}
	}

	it("drops a stale match mode when a later = replaces the value", () => {
		{
			const { filters } = tracesFilters('service.name contains "check" AND service.name = "api"')
			expect.soft(filters).toEqual({ serviceName: "api" })
		}
		{
			// keeps attribute key case as typed on attr.*, resource.* and bare keys
			const { filters } = tracesFilters(
				'attr.userId = "u1" AND resource.K8s.Pod = "p" AND tenantId exists',
			)
			expect.soft(filters).toEqual({
				attributeFilters: [
					{ key: "userId", mode: "equals", value: "u1" },
					{ key: "tenantId", mode: "exists" },
				],
				resourceAttributeFilters: [{ key: "K8s.Pod", mode: "equals", value: "p" }],
			})
		}
		{
			// round-trips span fields and the attributes named like them
			const whereClause =
				'span.kind = "Client" AND attr.span.kind = "custom" AND attr.attr.status.code = "x" AND attr.attr.plain = "y"'
			const { filters } = tracesFilters(whereClause)
			const formatted = formatFiltersAsWhereClause({ filters })
			expect.soft(formatted).toBe(whereClause)
			expect.soft(tracesFilters(formatted).filters).toEqual(filters)
		}
	})
})

describe("logs where clauses", () => {
	function logsFilters(whereClause: string) {
		const result = buildTimeseriesQuerySpec(tracesDraft({ dataSource: "logs", whereClause }))
		return {
			warnings: result.warnings,
			filters: (result.query as { filters?: Record<string, unknown> } | null)?.filters,
		}
	}

	it("warns on an operator a column cannot take", () => {
		const { warnings, filters } = logsFilters('service.name contains "api" AND severity > "WARN"')
		expect.soft(filters).toBeUndefined()
		expect
			.soft(warnings)
			.toEqual([
				"Logs filter service.name supports only = and !=; ignoring contains",
				"Logs filter severity supports only = and !=; ignoring >",
			])

		// still warns on unknown keys
		expect
			.soft(logsFilters('http.route = "/"').warnings)
			.toEqual(["Unsupported logs filter ignored: http.route"])

		// keeps the first body clause and warns about the second
		expect.soft(logsFilters('body contains "timeout" AND message contains "retry"')).toEqual({
			warnings: ["Only one body filter supported; ignoring message contains retry"],
			filters: { search: "timeout" },
		})
	})
})

describe("buildTimeseriesQuerySpec series limit", () => {
	function seriesLimitOf(overrides: Partial<QueryBuilderQueryDraftPayload>) {
		const result = buildTimeseriesQuerySpec(tracesDraft(overrides))
		return {
			warnings: result.warnings,
			seriesLimit: (result.query as { seriesLimit?: number } | null)?.seriesLimit,
		}
	}

	it("warns and disables the cap for a non-positive or non-integer value", () => {
		const zero = seriesLimitOf({ seriesLimit: "0" })
		expect(zero.seriesLimit).toBeUndefined()
		expect(Arr.some(zero.warnings, (w) => Str.includes("series limit")(w))).toBe(true)

		expect(seriesLimitOf({ seriesLimit: "-3" }).seriesLimit).toBeUndefined()
		expect(seriesLimitOf({ seriesLimit: "abc" }).seriesLimit).toBeUndefined()
	})
})

describe("group-by token aliases (MAP-49)", () => {
	const breakdownDraft = (overrides: Partial<QueryBuilderQueryDraftPayload> = {}) =>
		tracesDraft({
			addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
			groupBy: ["service.name"],
			...overrides,
		})

	it("names the group-bys a breakdown leaves out", () => {
		const result = buildBreakdownQuerySpec(breakdownDraft({ groupBy: ["service.name", "span.name"] }))
		expect(result.query).toMatchObject({ groupBy: "service" })
		expect(result.warnings).toEqual(["A breakdown groups by one field; ignoring span.name"])
		expect(buildBreakdownQuerySpec(breakdownDraft()).warnings).toEqual([])
		// `all` means no grouping, so the field after it is the one that stands
		const all = buildBreakdownQuerySpec(breakdownDraft({ groupBy: ["all", "service.name", "span.name"] }))
		expect(all.query).toMatchObject({ groupBy: "service" })
		expect(all.warnings).toEqual(["A breakdown groups by one field; ignoring span.name"])
		// two spellings of the field that stands are not left out
		const aliased = buildBreakdownQuerySpec(
			breakdownDraft({ groupBy: ["service.name", "service", "span.name"] }),
		)
		expect(aliased.warnings).toEqual(["A breakdown groups by one field; ignoring span.name"])
		// every attribute key is read together, as one group
		const attributes = buildBreakdownQuerySpec(
			breakdownDraft({ groupBy: ["attr.a", "attr.b", "service.name"] }),
		)
		expect(attributes.query).toMatchObject({
			groupBy: "attribute",
			filters: { groupByAttributeKeys: ["a", "b"] },
		})
		expect(attributes.warnings).toEqual(["A breakdown groups by one field; ignoring service.name"])
	})

	it("still rejects unknown tokens", () => {
		const result = buildBreakdownQuerySpec(breakdownDraft({ groupBy: ["not_a_column"] }))
		expect(result.query).toBeNull()
	})
})

describe("metrics resource.* support", () => {
	function metricsDraft(
		overrides: Partial<QueryBuilderQueryDraftPayload> = {},
	): QueryBuilderQueryDraftPayload {
		return tracesDraft({
			dataSource: "metrics",
			aggregation: "avg",
			metricName: "system.cpu.utilization",
			metricType: "gauge",
			isMonotonic: false,
			signalSource: "default",
			...overrides,
		})
	}

	function metricsFiltersOf(overrides: Partial<QueryBuilderQueryDraftPayload>) {
		const result = buildTimeseriesQuerySpec(metricsDraft(overrides))
		return {
			result,
			warnings: result.warnings,
			groupBy: (result.query as { groupBy?: string[] } | null)?.groupBy,
			filters: (result.query as { filters?: Record<string, unknown> } | null)?.filters,
		}
	}

	it("warns instead of turning != on service.name into an exact match", () => {
		{
			const { warnings, filters } = metricsFiltersOf({ whereClause: 'service.name != "api"' })
			expect.soft(filters?.serviceName).toBeUndefined()
			expect.soft(warnings).toEqual(["Metrics filter service.name supports only =; ignoring !="])
		}
		{
			// keeps attribute key case as typed
			const { filters } = metricsFiltersOf({
				whereClause: 'attr.Route = "/" AND resource.Host.Name = "h"',
			})
			expect.soft(filters?.attributeFilters).toEqual([{ key: "Route", mode: "equals", value: "/" }])
			expect
				.soft(filters?.resourceAttributeFilters)
				.toEqual([{ key: "Host.Name", mode: "equals", value: "h" }])
		}
		{
			// omits resourceAttributeFilters entirely when no resource.* clause is present
			const { filters } = metricsFiltersOf({ whereClause: 'service.name = "api"' })
			expect.soft(filters).not.toHaveProperty("resourceAttributeFilters")
			expect.soft(filters?.serviceName).toBe("api")
		}
		{
			// lowers deployment environments into the metrics filter
			const { warnings, filters } = metricsFiltersOf({
				whereClause: 'deployment.environment = "production,staging"',
			})
			expect.soft(warnings).toEqual([])
			expect.soft(filters?.environments).toEqual(["production", "staging"])
		}
		{
			// drops a metrics OR group that mixes in a named dimension
			const { warnings, filters } = metricsFiltersOf({
				whereClause: '(attr.state = "user" OR service.name = "api")',
			})
			expect.soft(filters).not.toHaveProperty("attributeFilters")
			expect.soft(Arr.some(warnings, (w) => Str.includes("Metrics OR group ignored")(w))).toBe(true)
		}
		{
			// warns when the 5 resource-filter cap is exceeded
			const clause = Arr.join(
				Arr.map(["a", "b", "c", "d", "e", "f"], (k) => `resource.${k} = "1"`),
				" AND ",
			)
			const { warnings, filters } = metricsFiltersOf({ whereClause: clause })
			expect.soft(filters?.resourceAttributeFilters).toHaveLength(5)
			expect
				.soft(Arr.some(warnings, (w) => Str.includes("Maximum of 5 resource.* filters")(w)))
				.toBe(true)
		}
		{
			// combines attr.*, resource.* and service.name group-bys
			const { warnings, groupBy, filters } = metricsFiltersOf({
				addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
				groupBy: ["service.name", "attr.state", "resource.host.name"],
			})
			expect.soft(warnings).toEqual([])
			expect.soft(groupBy).toEqual(["service", "attribute", "resource_attribute"])
			expect.soft(filters?.groupByAttributeKeys).toEqual(["state"])
			expect.soft(filters?.groupByResourceAttributeKeys).toEqual(["host.name"])
		}
	})

	it("warns about and drops group-by keys past the cap", () => {
		{
			const { warnings, filters } = metricsFiltersOf({
				addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
				groupBy: ["attr.a", "attr.b", "attr.c", "attr.d", "resource.e", "resource.f"],
			})
			expect.soft(filters?.groupByAttributeKeys).toEqual(["a", "b", "c", "d"])
			expect.soft(filters?.groupByResourceAttributeKeys).toEqual(["e"])
			expect
				.soft(warnings)
				.toEqual(["Metrics queries group by at most 5 attribute keys; ignoring resource.f"])
		}
		{
			// spends the key budget in the order the draft lists its fields
			const { filters, warnings } = metricsFiltersOf({
				addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
				groupBy: ["resource.r1", "resource.r2", "attr.a", "attr.b", "attr.c", "attr.d"],
			})
			expect.soft(filters?.groupByResourceAttributeKeys).toEqual(["r1", "r2"])
			expect.soft(filters?.groupByAttributeKeys).toEqual(["a", "b", "c"])
			expect
				.soft(warnings)
				.toEqual(["Metrics queries group by at most 5 attribute keys; ignoring attr.d"])
		}
		{
			// a histogram draft asking for latest is refused, not saved to fail later
			const result = buildTimeseriesQuerySpec(
				metricsDraft({ metricType: "histogram", aggregation: "latest" }),
			)
			expect.soft(result.query).toBeNull()
			expect.soft(result.error).toContain("latest")
		}
		{
			// a counter seen as cumulative only keeps sum listed, marked, and never picks it
			const cumulative = getMetricsAggregations("sum", true, ["cumulative"])
			expect.soft(Arr.map(cumulative, (option) => option.value)).toEqual(["rate", "increase", "sum"])
			expect
				.soft(Arr.filter(cumulative, (option) => option.note !== undefined))
				.toEqual([{ label: "sum", value: "sum", note: "not meaningful", title: CUMULATIVE_SUM_NOTE }])
			// A metric picked while `sum` was the aggregation moves to rate; a sound pick stays.
			expect.soft(resetAggregationForMetricType("sum", "sum", true, ["cumulative"])).toBe("rate")
			expect
				.soft(resetAggregationForMetricType("increase", "sum", true, ["cumulative"]))
				.toBe("increase")
		}
		{
			// sum stays unmarked where it means something or the temporality is unknown
			const unmarked = [
				getMetricsAggregations("sum", true, ["delta"]),
				getMetricsAggregations("sum", true, ["delta", "cumulative"]),
				getMetricsAggregations("sum", true, []),
				getMetricsAggregations("sum", true),
				// An UpDownCounter and a gauge sum across series: cumulative says nothing against it.
				getMetricsAggregations("sum", false, ["cumulative"]),
				getMetricsAggregations("gauge", false, ["cumulative"]),
			]
			for (const options of unmarked) {
				expect.soft(Arr.filter(options, (option) => option.note !== undefined)).toEqual([])
			}
			expect.soft(resetAggregationForMetricType("sum", "sum", true, ["delta"])).toBe("sum")
			expect.soft(resetAggregationForMetricType("sum", "sum", true)).toBe("sum")
		}
		{
			// resource.* group-by drives breakdown specs
			const result = buildBreakdownQuerySpec(
				metricsDraft({
					addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
					groupBy: ["resource.host.name"],
				}),
			)
			expect.soft(result.error).toBeNull()
			expect.soft(result.warnings).toEqual([])
			expect.soft((result.query as { groupBy?: string } | null)?.groupBy).toBe("resource_attribute")
		}
	})
})

describe("has_error tri-state (MAP-49)", () => {
	const errorsOnlyOf = (whereClause: string) => {
		const result = buildTimeseriesQuerySpec(tracesDraft({ whereClause }))
		return (result.query as { filters?: { errorsOnly?: boolean } } | null)?.filters?.errorsOnly
	}

	it("has_error = true → errorsOnly: true", () => {
		expect.soft(errorsOnlyOf("has_error = true")).toBe(true)

		// has_error = false survives as errorsOnly: false (not dropped)
		expect.soft(errorsOnlyOf("has_error = false")).toBe(false)

		// absent clause leaves errorsOnly unset
		expect.soft(errorsOnlyOf("")).toBeUndefined()
	})
})

describe("group-by resolution", () => {
	const draftFor = (
		dataSource: QueryBuilderDataSource,
		groupBy: ReadonlyArray<string>,
	): QueryBuilderQueryDraftPayload => {
		const base = {
			...tracesDraft(),
			dataSource,
			addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
			groupBy: [...groupBy],
		}
		if (dataSource === "logs") return { ...base, aggregation: "count" }
		if (dataSource === "metrics") {
			return {
				...base,
				aggregation: "avg",
				metricName: "http.server.duration",
				metricType: "gauge",
			}
		}
		return base
	}

	it("a prefix the source has no group column for is named, not reported as an unknown token", () => {
		const result = buildTimeseriesQuerySpec(draftFor("logs", ["person.plan"]))
		expect.soft(Arr.join(result.warnings, " ")).toContain("logs source does not support person.*")

		// builder and resolveGroupBy agree on the canonical token for every alias
		for (const source of ["traces", "logs", "metrics", "product_events"] as const) {
			const { literals, prefixes } = GROUP_BY_TOKENS[source]
			for (const token of [...literals, ...Arr.map(prefixes, (prefix) => `${prefix}myKey`)]) {
				const built = buildTimeseriesQuerySpec(draftFor(source, [token]))
				const resolved = resolveGroupBy(source, [token])
				const label = `${source}: ${token}`
				expect.soft(resolved.tokens, label).toHaveLength(1)
				expect.soft(built.query, label).toMatchObject({ groupBy: resolved.tokens })
			}
		}
	})
})

it("aggregation validation", () => {
	{
		// bare p95 on traces is rejected, and the error names valueField
		const result = buildTimeseriesQuerySpec(tracesDraft({ aggregation: "p95" }))
		expect.soft(result.error).toContain("valueField")
	}
	{
		// bare p95 on traces is accepted once valueField names a numeric attribute
		const result = buildTimeseriesQuerySpec(
			tracesDraft({ aggregation: "p95", valueField: "attr.result.rowCount" }),
		)
		expect.soft(result.error).toBeNull()
	}
	{
		// a valueField key over the request limit fails in the builder; one at the limit decodes
		const build = (length: number) =>
			buildTimeseriesQuerySpec(
				tracesDraft({ aggregation: "sum", valueField: `attr.${Str.repeat(length)("x")}` }),
			)
		expect.soft(build(TRACES_NUMERIC_ATTRIBUTE_KEY_MAX_LENGTH + 1).error).toContain("limit")
		const atLimit = build(TRACES_NUMERIC_ATTRIBUTE_KEY_MAX_LENGTH)
		expect.soft(atLimit.error).toBeNull()
		const decoded = Schema.decodeUnknownExit(QueryEngineExecuteRequest)({
			startTime: "2026-11-19 00:00:00",
			endTime: "2026-11-19 01:00:00",
			query: atLimit.query,
		})
		expect.soft(Exit.isSuccess(decoded)).toBe(true)
	}
	{
		// a trace aggregation on metrics is rejected and the error lists the valid set
		const result = buildTimeseriesQuerySpec({
			...tracesDraft(),
			dataSource: "metrics",
			aggregation: "p95_duration",
			metricName: "http.server.duration",
			metricType: "gauge",
		})
		expect.soft(result.error).toContain("Unsupported metrics aggregation")
		expect.soft(result.error).toContain("rate")
	}
	{
		// p95 on a histogram metric lowers to the percentile
		const result = buildTimeseriesQuerySpec({
			...tracesDraft(),
			dataSource: "metrics",
			aggregation: "p95",
			metricName: "http.server.duration",
			metricType: "histogram",
		})
		expect.soft(result.error).toBeNull()
		expect.soft(result.query).toMatchObject({ source: "metrics", metric: "p95" })
	}
	{
		// a percentile on an exponential histogram builds a metrics percentile query
		const result = buildTimeseriesQuerySpec({
			...tracesDraft(),
			dataSource: "metrics",
			aggregation: "p95",
			metricName: "db.client.operation.duration",
			metricType: "exponential_histogram",
		})
		expect.soft(result.error).toBeNull()
		expect.soft(result.query).toMatchObject({
			source: "metrics",
			metric: "p95",
			filters: { metricType: "exponential_histogram" },
		})
	}
	{
		// a percentile is built for the histogram type the where clause settles on
		const draft = (metricType: "histogram" | "exponential_histogram", clauseType: string) =>
			buildTimeseriesQuerySpec({
				...tracesDraft(),
				dataSource: "metrics",
				aggregation: "p95",
				metricName: "http.server.duration",
				metricType,
				whereClause: `metric.type = ${clauseType}`,
			})
		expect.soft(draft("histogram", "exponential_histogram").query).toMatchObject({
			metric: "p95",
			filters: { metricType: "exponential_histogram" },
		})
		expect.soft(draft("exponential_histogram", "histogram").query).toMatchObject({
			metric: "p95",
			filters: { metricType: "histogram" },
		})
	}

	// both kinds of histogram offer percentiles and neither offers latest
	expect.soft(Arr.map(getMetricsAggregations("gauge"), (option) => option.value)).toContain("latest")
	for (const metricType of ["histogram", "exponential_histogram"] as const) {
		const offered = Arr.map(getMetricsAggregations(metricType), (o) => o.value)
		expect.soft(offered).toEqual(expect.arrayContaining(["avg", "p50", "p75", "p90", "p95", "p99"]))
		expect.soft(offered).not.toContain("latest")
	}
})

describe("product_events drafts", () => {
	const draft = (overrides: Partial<QueryBuilderQueryDraftPayload> = {}) =>
		({ ...tracesDraft(), dataSource: "product_events", ...overrides }) as QueryBuilderQueryDraftPayload

	const filtersOf = (whereClause: string) => {
		const result = buildTimeseriesQuerySpec(draft({ whereClause }))
		return {
			warnings: result.warnings,
			filters: (result.query as { filters?: Record<string, unknown> } | null)?.filters,
		}
	}

	it("excludes every value of repeated != filters", () => {
		expect(filtersOf('event.name != "a" AND event.name != "b, c"').filters).toEqual({
			excludedEventNames: ["a", "b", "c"],
		})
	})

	it("lowers row columns to list filters and != to the excluded list", () => {
		{
			const { filters, warnings } = filtersOf(
				'event.name = "signup_completed, plan_started" AND host != "localhost" AND service.name = "maple-api"',
			)
			expect.soft(warnings).toEqual([])
			expect.soft(filters).toEqual({
				eventNames: ["signup_completed", "plan_started"],
				excludedHosts: ["localhost"],
				serviceNames: ["maple-api"],
			})
		}
		{
			// lowers session dimensions to the semi-join fields
			const { filters } = filtersOf(
				'country = "DE" AND utm.source = "twitter" AND visitor.type = "new"',
			)
			expect.soft(filters).toEqual({ country: "DE", utmSource: "twitter", visitorType: "new" })
		}
		{
			// treats bare and attr.-prefixed keys as track() props
			const { filters } = filtersOf('plan = "startup" AND attr.seats > 5')
			expect.soft(filters?.attributeFilters).toEqual([
				{ key: "plan", mode: "equals", value: "startup" },
				{ key: "seats", mode: "gt", value: "5" },
			])
		}
		{
			// reads person.* and account.* as the user's and the account's properties
			const { filters } = filtersOf('person.plan = "pro" AND account.seats > 10 AND plan = "startup"')
			expect.soft(filters?.userPropertyFilters).toEqual([{ key: "plan", mode: "equals", value: "pro" }])
			expect.soft(filters?.groupPropertyFilters).toEqual([{ key: "seats", mode: "gt", value: "10" }])
			expect
				.soft(filters?.attributeFilters)
				.toEqual([{ key: "plan", mode: "equals", value: "startup" }])
		}
		{
			// groups by a user property and an account property
			const result = buildTimeseriesQuerySpec(
				draft({
					addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
					groupBy: ["person.plan", "account.tier", "person.role"],
				}),
			)
			expect.soft(result.error).toBeNull()
			expect.soft(result.query).toMatchObject({
				groupBy: ["user_property", "group_property"],
				filters: { groupByUserPropertyKey: "plan", groupByGroupPropertyKey: "tier" },
			})
			expect.soft(Arr.join(result.warnings, " ")).toContain("single person.* group by")
		}
		{
			// carries a single attr.* group-by key on the filters
			const result = buildTimeseriesQuerySpec(
				draft({
					addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
					groupBy: ["event.name", "attr.plan"],
				}),
			)
			expect.soft(result.error).toBeNull()
			expect.soft(result.query).toMatchObject({
				source: "product_events",
				metric: "count",
				groupBy: ["event_name", "attribute"],
				filters: { groupByAttributeKey: "plan" },
			})
		}
		{
			// rejects an aggregation from another source
			const result = buildTimeseriesQuerySpec(draft({ aggregation: "p95_duration" }))
			expect.soft(result.error).toContain("Unsupported product events aggregation")
			expect.soft(result.error).toContain("persons")
		}
	})

	it("builds a breakdown from the first real group-by", () => {
		const result = buildBreakdownQuerySpec(
			draft({
				aggregation: "sessions",
				addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
				groupBy: ["page.path"],
			}),
		)
		expect(result.query).toMatchObject({
			kind: "breakdown",
			source: "product_events",
			metric: "sessions",
			groupBy: "page_path",
		})
	})
})

describe("product_events clause edge cases", () => {
	const draft = (overrides: Partial<QueryBuilderQueryDraftPayload> = {}) =>
		({ ...tracesDraft(), dataSource: "product_events", ...overrides }) as QueryBuilderQueryDraftPayload

	it("keeps the case of prop keys in filters and group-bys", () => {
		{
			const result = buildTimeseriesQuerySpec(
				draft({
					whereClause: 'attr.planTier = "pro" AND Channel = "cli"',
					addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
					groupBy: ["attr.planTier"],
				}),
			)
			expect.soft(result.query).toMatchObject({
				filters: {
					groupByAttributeKey: "planTier",
					attributeFilters: [
						{ key: "planTier", mode: "equals", value: "pro" },
						{ key: "Channel", mode: "equals", value: "cli" },
					],
				},
			})
		}
		{
			// slices the prop key at the prefix even when lowercasing changes its length
			const result = buildTimeseriesQuerySpec(
				draft({
					addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
					groupBy: ["attr.İstanbul"],
				}),
			)
			expect.soft(result.query).toMatchObject({ filters: { groupByAttributeKey: "İstanbul" } })
		}
		{
			// rejects != on visitor.type instead of selecting the negated value
			const result = buildTimeseriesQuerySpec(draft({ whereClause: 'visitor.type != "new"' }))
			expect.soft(result.query).toMatchObject({ filters: undefined })
			expect.soft(Arr.join(result.warnings, " ")).toContain("supports only =")
		}
	})
})

it("buildTimeseriesQuerySpec span fields and array membership", () => {
	{
		// keys a span's kind and status under their exact spelling, with every attribute operator
		const { warnings, attributeFilters } = attrFilters(
			'Span.Kind = client AND status.code != Ok AND status.message contains "timeout"',
		)
		expect.soft(warnings).toEqual([])
		expect.soft(attributeFilters).toEqual([
			{ key: "span.kind", mode: "equals", value: "client" },
			{ key: "status.code", mode: "equals", value: "Ok", negated: true },
			{ key: "status.message", mode: "contains", value: "timeout" },
		])
	}
	{
		// keeps an attribute named like a span field under its attr. key, and an upper-case one as typed
		const { warnings, attributeFilters } = attrFilters(
			'attr.span.kind = "Client" AND attr.Status.Code = "E42" AND attr.user.id = "u1"',
		)
		expect.soft(warnings).toEqual([])
		expect.soft(attributeFilters).toEqual([
			{ key: "attr.span.kind", mode: "equals", value: "Client" },
			{ key: "Status.Code", mode: "equals", value: "E42" },
			{ key: "user.id", mode: "equals", value: "u1" },
		])
	}
	{
		// lowers has and !has on span and resource attributes
		const { warnings, attributeFilters, filters } = attrFilters(
			'attr.tags has "blue" AND feature.flags !has beta AND resource.host.ip has "10.0.0.1"',
		)
		expect.soft(warnings).toEqual([])
		expect.soft(attributeFilters).toEqual([
			{ key: "tags", mode: "has", value: "blue" },
			{ key: "feature.flags", mode: "has", value: "beta", negated: true },
		])
		expect.soft(filters).toMatchObject({
			resourceAttributeFilters: [{ key: "host.ip", mode: "has", value: "10.0.0.1" }],
		})
	}
	{
		// rejects has on a column-backed dimension
		const { warnings, attributeFilters } = attrFilters('service.name has "api"')
		expect.soft(attributeFilters).toEqual([])
		expect.soft(Arr.join(warnings, " ")).toContain("supports only =, != and contains; ignoring has")
	}
})

it("buildTimeseriesQuerySpec where-clause OR groups", () => {
	{
		// lowers a span-attribute group onto one filter with or alternatives
		const { warnings, attributeFilters } = attrFilters(
			'(messaging.destination.name = "kafka" OR messaging.destination.name !exists) AND db.system = "x"',
		)
		expect.soft(warnings).toEqual([])
		expect.soft(attributeFilters).toEqual([
			{ key: "db.system", mode: "equals", value: "x" },
			{
				key: "messaging.destination.name",
				mode: "equals",
				value: "kafka",
				or: [{ key: "messaging.destination.name", mode: "exists", negated: true }],
			},
		])
	}
	{
		// keeps a resource-attribute group on the resource map
		const { warnings, filters } = attrFilters(
			'(resource.k8s.namespace.name = "a" OR resource.k8s.namespace.name = "b")',
		)
		expect.soft(warnings).toEqual([])
		expect.soft(filters).toMatchObject({
			resourceAttributeFilters: [
				{ key: "k8s.namespace.name", value: "a", or: [{ key: "k8s.namespace.name", value: "b" }] },
			],
		})
	}

	// drops a group that ORs a named dimension or mixes maps, with a warning
	for (const whereClause of [
		'(service.name = "api" OR http.route = "/x")',
		'(attr.a = "1" OR resource.b = "2")',
	]) {
		const { warnings, attributeFilters } = attrFilters(whereClause)
		expect.soft(attributeFilters).toEqual([])
		expect.soft(warnings).toHaveLength(1)
		expect.soft(warnings[0]).toContain("OR group ignored")
	}
	{
		// applies groups to logs and metrics and reports them as unsupported elsewhere
		const logs = buildTimeseriesQuerySpec(
			tracesDraft({ dataSource: "logs", whereClause: '(attr.a = "1" OR attr.b = "2")' }),
		)
		expect.soft(logs.warnings).toEqual([])
		expect.soft(logs.query).toMatchObject({
			filters: { attributeFilters: [{ key: "a", value: "1", or: [{ key: "b", value: "2" }] }] },
		})

		const metrics = buildTimeseriesQuerySpec(
			tracesDraft({
				dataSource: "metrics",
				metricName: "http.server.request.duration",
				aggregation: "avg",
				whereClause: '(attr.a = "1" OR attr.b = "2")',
			}),
		)
		expect.soft(metrics.warnings).toEqual([])
		expect.soft(metrics.query).toMatchObject({
			filters: { attributeFilters: [{ key: "a", value: "1", or: [{ key: "b", value: "2" }] }] },
		})

		const productEvents = buildTimeseriesQuerySpec(
			tracesDraft({
				dataSource: "product_events",
				aggregation: "count",
				whereClause: '(event.kind = "a" OR event.kind = "b")',
			}),
		)
		expect
			.soft(productEvents.warnings)
			.toContain('Unsupported clause syntax ignored: (event.kind = "a" OR event.kind = "b")')
	}
	{
		// round-trips a group through formatFiltersAsWhereClause
		const formatted = formatFiltersAsWhereClause({
			filters: {
				attributeFilters: [
					{
						key: "a",
						mode: "equals",
						value: "1",
						or: [{ key: "b", mode: "exists", negated: true }],
					},
				],
			},
		})
		expect.soft(formatted).toBe('(attr.a = "1" OR attr.b !exists)')
		expect
			.soft(attrFilters(formatted).attributeFilters)
			.toEqual([
				{ key: "a", mode: "equals", value: "1", or: [{ key: "b", mode: "exists", negated: true }] },
			])
	}
})

describe("traces group by attr.<key>", () => {
	it("keeps the case of the attribute key", () => {
		const { query } = buildTimeseriesQuerySpec(
			tracesDraft({
				addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
				groupBy: ["attr.userId"],
			}),
		)
		expect(query).toMatchObject({ filters: { groupByAttributeKeys: ["userId"] } })
		expect(resolveGroupBy("metrics", ["ATTR.tenantId"]).attributeKeys).toEqual(["tenantId"])
	})
})

// The builder is the only way a dashboard widget, a `builder_query` alert rule or an MCP tool reaches
// the engine, so each option below was missing from all three while the engine already had it.
describe("query builder parity with the query engine", () => {
	const groupByOn = { groupBy: true, having: false, orderBy: false, limit: false, legend: false }

	const logsDraft = (overrides: Partial<QueryBuilderQueryDraftPayload> = {}) =>
		tracesDraft({ dataSource: "logs", addOns: groupByOn, ...overrides })

	it("traces group by resource.<key>", () => {
		{
			// keeps span attribute keys beside the resource key
			const result = buildTimeseriesQuerySpec(
				tracesDraft({ addOns: groupByOn, groupBy: ["attr.http.route", "resource.host.name"] }),
			)
			expect.soft(result.warnings).toEqual([])
			expect.soft(result.query).toMatchObject({
				groupBy: ["attribute"],
				filters: { groupByAttributeKeys: ["http.route"], groupByResourceAttributeKey: "host.name" },
			})
		}
		{
			// keeps the first resource key and says which one it dropped
			const result = buildTimeseriesQuerySpec(
				tracesDraft({ addOns: groupByOn, groupBy: ["resource.host.name", "resource.k8s.pod.name"] }),
			)
			expect.soft(result.query).toMatchObject({ filters: { groupByResourceAttributeKey: "host.name" } })
			expect.soft(Arr.join(result.warnings, " ")).toContain("resource.k8s.pod.name")
		}
		{
			// resolves for a traces alert rule too
			const resolved = resolveGroupBy("traces", ["resource.k8s.pod.name"])
			expect.soft(resolved).toMatchObject({
				tokens: ["attribute"],
				resourceAttributeKeys: ["k8s.pod.name"],
				warnings: [],
			})
		}
	})

	describe("traces apdex", () => {
		it("is not a numeric attribute aggregation", () => {
			const result = buildTimeseriesQuerySpec(
				tracesDraft({ aggregation: "apdex", valueField: "attr.result.rowCount" }),
			)
			expect(result.error).toContain("Numeric-attribute aggregation")
		})
	})

	it("logs group by attr.<key> and resource.<key>", () => {
		{
			// keeps the first key of a kind and says which one it dropped
			const result = buildTimeseriesQuerySpec(logsDraft({ groupBy: ["attr.a", "attr.b"] }))
			expect.soft(result.query).toMatchObject({
				groupBy: ["attribute"],
				filters: { groupByAttributeKey: "a" },
			})
			expect.soft(Arr.join(result.warnings, " ")).toContain("attr.b")
		}
		{
			// warns when a breakdown drops the second attribute key
			const result = buildBreakdownQuerySpec(
				logsDraft({ groupBy: ["attr.http.route", "resource.host.name"] }),
			)
			expect.soft(result.query).toMatchObject({ kind: "breakdown", groupBy: "attribute" })
			expect.soft(Arr.join(result.warnings, " ")).toContain("ignoring resource.host.name")
			const reversed = buildBreakdownQuerySpec(
				logsDraft({ groupBy: ["resource.host.name", "attr.http.route"] }),
			)
			expect.soft(reversed.query).toMatchObject({ groupBy: "resource_attribute" })
			expect.soft(Arr.join(reversed.warnings, " ")).toContain("ignoring attr.http.route")
			const single = buildBreakdownQuerySpec(logsDraft({ groupBy: ["attr.http.route"] }))
			expect.soft(single.warnings).toEqual([])
		}
		{
			// keeps the where clause filters beside the group key
			const result = buildTimeseriesQuerySpec(
				logsDraft({ whereClause: 'severity = "ERROR"', groupBy: ["attr.http.route"] }),
			)
			expect.soft(result.query).toMatchObject({
				filters: { severity: "ERROR", groupByAttributeKey: "http.route" },
			})
		}
	})
})
