import { paramKey } from "./helpers"
import { describe, expect, it } from "@effect/vitest"
import { Predicate, Schema, Array as Arr, Option, String as Str } from "effect"
import { QueryBuilderQueryDraftSchema } from "@maple/domain/http"
import { buildBreakdownQuerySpec, buildTimeseriesQuerySpec } from "@maple/query-engine/query-builder"
import type { BuildSpecResult } from "@maple/query-engine/query-builder"
import { DASHBOARD_TEMPLATES } from "./index"
import type { TemplateDefinition, TemplateParameterValues } from "./types"

// "Templates never rot" guard: every query-builder-backed widget in every
// dashboard template must decode as a valid query draft and lower to a QuerySpec
// with no warnings. The original bug (the Node.js/JVM runtime templates using
// `p95_duration` on a metrics query, which the engine rejects outright) shipped
// widgets that could never render, and nothing caught it.

const decodeQueryDraft = Schema.decodeUnknownSync(QueryBuilderQueryDraftSchema)

function sampleParams(template: TemplateDefinition): TemplateParameterValues {
	const values: TemplateParameterValues = {}
	for (const param of template.parameters) {
		if (param.required) {
			values[param.key] = param.placeholder ?? "sample"
		}
	}
	return values
}

// Optional params usually thread scoping filters (host_name, cluster_name,
// namespace, …) into where clauses. Building with every param filled ensures
// those clauses actually lower — an optional filter the engine ignores with a
// warning (e.g. an unsupported key) must fail the guard, not silently no-op.
function allParams(template: TemplateDefinition): TemplateParameterValues {
	const values: TemplateParameterValues = {}
	for (const param of template.parameters) {
		values[param.key] = param.placeholder ?? "sample"
	}
	return values
}

// v3 replaced the `custom_query_builder_*` endpoint names with `kind: "query"`
// plus a `resultShape`, so the spec builder is selected by shape.
function specBuilderFor(
	resultKind: string,
): ((query: Parameters<typeof buildTimeseriesQuerySpec>[0]) => BuildSpecResult) | null {
	if (resultKind === "timeseries") return buildTimeseriesQuerySpec
	if (resultKind === "breakdown") return buildBreakdownQuerySpec
	return null
}

describe("dashboard template query specs", () => {
	function expectTemplateLowers(
		template: TemplateDefinition,
		params: TemplateParameterValues,
		variant: string,
	) {
		let checked = 0
		const built = template.build(params)
		for (const widget of built.widgets) {
			const dataSource = widget.dataSource
			if (dataSource.kind !== "query") continue
			const buildSpec = specBuilderFor(dataSource.resultShape)
			if (!buildSpec) continue

			const rawQueries = dataSource.queries
			expect(Arr.isArray(rawQueries), `${template.id}/${widget.id}: queries`).toBe(true)
			if (!Arr.isArray(rawQueries)) continue
			expect(rawQueries.length, `${template.id}/${widget.id}`).toBeGreaterThan(0)

			for (const raw of rawQueries) {
				const query = decodeQueryDraft(raw)
				const result = buildSpec(query)
				const label = `${template.id}/${widget.id}/${query.name} (${variant})`
				expect(result.query, `${label}: ${result.error ?? ""}`).not.toBeNull()
				expect(result.warnings, label).toEqual([])
				checked++
			}
		}
		return checked
	}

	it("lowers every template with required and optional parameters", () => {
		let checked = 0
		for (const template of DASHBOARD_TEMPLATES) {
			checked += expectTemplateLowers(template, sampleParams(template), "required params")
			if (Arr.some(template.parameters, (p) => !p.required)) {
				expectTemplateLowers(template, allParams(template), "all params")
			}
		}
		// A renamed result shape must not silently skip the entire catalog.
		expect(checked).toBeGreaterThan(0)
	})

	// A gauge is sampled many times per bucket: summing or counting its samples reads N times high.
	it("never sums or counts the samples of a gauge", () => {
		for (const template of DASHBOARD_TEMPLATES) {
			for (const widget of template.build(allParams(template)).widgets) {
				if (widget.dataSource.kind !== "query") continue
				for (const query of Arr.map(widget.dataSource.queries, (raw) => decodeQueryDraft(raw))) {
					if (query.dataSource !== "metrics" || query.metricType !== "gauge") continue
					expect
						.soft(["sum", "count"], `${template.id}/${widget.id}/${query.name}`)
						.not.toContain(query.aggregation)
				}
			}
		}
	})

	// `unit` is an open string on the wire, so a misspelling doesn't fail validation — it falls
	// through `formatValueByUnit`'s `orElse` and silently renders a bare number. Templates shipped
	// `unit: "ms"` and `unit: "seconds"` for months, dropping the suffix off every latency readout.
	const KNOWN_UNITS = new Set([
		"none",
		"number",
		"percent",
		"percent_100",
		"duration_ns",
		"duration_us",
		"duration_ms",
		"duration_s",
		"bytes",
		"requests_per_sec",
		"short",
	])

	function* displayUnits(display: Record<string, unknown>): Generator<[string, string]> {
		if (typeof display.unit === "string") yield ["display.unit", display.unit]
		if (Arr.isArray(display.columns)) {
			for (const column of display.columns) {
				const entry = column as { unit?: unknown; field?: unknown }
				if (typeof entry.unit === "string") yield [`column ${String(entry.field)}`, entry.unit]
			}
		}
	}

	it("only uses units formatValueByUnit knows how to render", () => {
		for (const template of DASHBOARD_TEMPLATES) {
			for (const widget of template.build(allParams(template)).widgets) {
				for (const [where, unit] of displayUnits(widget.display)) {
					expect
						.soft(KNOWN_UNITS, `${template.id}/${widget.id}: ${where} = "${unit}"`)
						.toContain(unit)
				}
			}
		}

		// `percent` is the canonical 0–1 ratio and multiplies by 100 at display, so a formula that
		// already scales to 0–100 renders 100× high — the Cloudflare cache-hit and 5xx KPIs read
		// "8500.0%" until this was caught.
		// never pairs a *-100 formula with the 0–1 percent unit
		for (const template of DASHBOARD_TEMPLATES) {
			for (const widget of template.build(allParams(template)).widgets) {
				if (widget.display.unit !== "percent") continue
				const formulas = widget.dataSource.kind === "query" ? widget.dataSource.formulas : undefined
				if (!Arr.isArray(formulas)) continue
				for (const formula of formulas) {
					const expression =
						Predicate.hasProperty(formula, "expression") && Predicate.isString(formula.expression)
							? formula.expression
							: ""
					expect
						.soft(
							Str.replace(/\s+/g, "")(expression),
							`${template.id}/${widget.id}: "${expression}" under unit "percent"`,
						)
						.not.toMatch(/\*100$/)
				}
			}
		}
		{
			// uses PlanetScale's canonical discovery label keys
			const template = Option.getOrUndefined(
				Arr.findFirst(DASHBOARD_TEMPLATES, (candidate) => candidate.id === "planetscale"),
			)
			expect(template).toBeDefined()
			const encoded = JSON.stringify(template?.build({ [paramKey("database")]: "shop" }))
			expect(encoded).toContain("attr.planetscale_database_name")
			expect(encoded).toContain("attr.planetscale_branch_name")
			expect(encoded).not.toContain('"attr.planetscale_database"')
			expect(encoded).not.toContain('"attr.planetscale_branch"')
		}

		// The hostmetrics receiver sends utilization with no state; split shippers add state=used.
		{
			// reads host filesystem utilization with no state or the used state
			const template = Option.getOrUndefined(
				Arr.findFirst(DASHBOARD_TEMPLATES, (candidate) => candidate.id === "host-metrics"),
			)
			const widget = Option.getOrUndefined(
				Arr.findFirst(
					template?.build({}).widgets ?? [],
					(candidate) => candidate.id === "filesystem",
				),
			)
			const dataSource = widget?.dataSource
			const raw = dataSource?.kind === "query" ? dataSource.queries[0] : undefined
			const result = buildTimeseriesQuerySpec(decodeQueryDraft(raw))
			expect.soft(result.warnings).toEqual([])
			expect.soft(result.query).toMatchObject({
				filters: {
					attributeFilters: [
						{
							key: "state",
							mode: "equals",
							value: "used",
							or: [{ key: "state", mode: "exists", negated: true }],
						},
					],
				},
			})
		}
	})

	/** One widget's query drafts, built with no parameters. */
	const queriesOf = (templateId: string, widgetId: string) =>
		Option.match(
			Option.flatMap(
				Arr.findFirst(DASHBOARD_TEMPLATES, (candidate) => candidate.id === templateId),
				(template) =>
					Arr.findFirst(template.build({}).widgets, (candidate) => candidate.id === widgetId),
			),
			{
				onNone: () => [],
				onSome: ({ dataSource }) =>
					dataSource.kind === "query"
						? Arr.map(dataSource.queries, (raw) => decodeQueryDraft(raw))
						: [],
			},
		)
	it("averages MongoDB latency from its two running totals", () => {
		const queries = queriesOf("mongodb-overview", "operation-latency")
		expect(
			Arr.map(queries, (q) => [
				q.aggregation,
				q.dataSource === "metrics" ? q.metricType : "",
				q.whereClause,
			]),
		).toEqual(
			Arr.flatMap(["read", "write", "command"], (operation) => {
				const total = ["rate", "sum", `attr.operation = "${operation}"`]
				return [total, total]
			}),
		)
	})

	it("ranks only server spans as HTTP endpoints", () => {
		const where = Arr.map(
			["top-endpoints-throughput", "slowest-endpoints", "endpoint-error-rate"],
			(widget) => queriesOf("http-endpoints", widget)[0]?.whereClause,
		)
		expect(Arr.dedupe(where)).toEqual(['span.kind = "Server"'])
	})

	it("counts a gRPC call once, on the server that answered it", () => {
		expect(queriesOf("grpc-service", "top-methods")[0]?.whereClause).toBe(
			'span.kind = "Server" AND rpc.system.name = "grpc"',
		)
	})

	it("counts only the blocks Postgres read from disk", () => {
		const where = queriesOf("postgres-overview", "blocks-read")[0]?.whereClause ?? ""
		expect(Arr.map([...Str.matchAll(/"(\w+)"/g)(where)], ([, source]) => source)).toEqual([
			"heap_read",
			"idx_read",
			"toast_read",
			"tidx_read",
		])
	})

	it("adds a consumer group's lag up over its topics", () => {
		const [lag] = queriesOf("kafka-overview", "consumer-lag")
		expect(buildTimeseriesQuerySpec(decodeQueryDraft(lag)).query).toMatchObject({
			metric: "max",
			spaceAggregation: "sum",
		})
	})

	it("draws one line per host and mount for filesystem use", () => {
		expect(queriesOf("host-metrics", "filesystem")[0]?.groupBy).toEqual([
			"resource.host.name",
			"attr.mountpoint",
		])
	})
})
