import { McpInvalidInputError, McpQueryError, type McpToolRegistrar } from "./types"
import { Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import { CreateDashboardOutput } from "@maple/mcp-outputs"
import { quoteWhereValue } from "@maple/domain/where-clause"
import { CurrentMcpTenant } from "../tenant"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import {
	DashboardTemplateParameterKey,
	PortableDashboardDocument,
	WIDGET_UNIT_TOKENS,
	defaultWidgetLayout,
	findNextPosition,
} from "@maple/domain/http"
import {
	DASHBOARD_TEMPLATES,
	getTemplate,
	unspellableTemplateParameters,
	unspellableTemplateParametersMessage,
} from "@maple/dashboard-templates"
import {
	convertGrafanaDashboardToPortable,
	isGrafanaDashboardJson,
} from "@maple/backend-observability/dashboards/grafana-dashboard-import"
import { convertPersesDashboardToPortable } from "@maple/backend-observability/dashboards/perses-dashboard-import"
import { QUERY_BUILDER_DATA_SOURCES, QUERY_BUILDER_METRIC_TYPES } from "@maple/query-model"
import { GROUP_BY_TOKENS } from "@maple/query-engine/query-builder"
import {
	collectBlockingBuilderWarnings,
	inspectWidgetsAfterMutation,
	validationDoc,
} from "../lib/inspect-widget"
import {
	chartDisplayForMetric,
	makeQueryBuilderBreakdownDataSource,
	makeQueryBuilderTimeseriesDataSource,
	makeQueryDraft,
} from "@maple/dashboard-templates/helpers"
import type { TemplateParameterValues, WidgetDef } from "@maple/dashboard-templates"
import { validateDashboardTimeRange } from "../lib/resolve-dashboard-time-range"
import { MAX_LIST_RANGE_SECONDS, MAX_QUERY_RANGE_SECONDS, formatRangeSeconds } from "@maple/query-engine"
import { makeRouteDataSource, sanitizeDashboardSections } from "@maple/widgets/dashboard"
import { collectDocumentRenderWarnings } from "../lib/validate-widget-renderability"
import {
	optionalJsonText,
	requireRawSqlPermission,
	toDashboardRow,
	toMcpDashboardError,
} from "../lib/dashboard-mutations"
import * as P from "../lib/params"
import { dashboardPage } from "../lib/dashboard-page"
import { doc } from "../lib/tool-doc"

const TOOL = "create_dashboard"

const decodePortableDashboard = Schema.decodeUnknownEffect(PortableDashboardDocument)
const decodeParamKey = Schema.decodeUnknownSync(DashboardTemplateParameterKey)

/** The kinds `simpleSpecToWidget` actually knows how to build. */
const SIMPLE_SPEC_VISUALIZATIONS = ["chart", "stat", "table", "list"] as const

/**
 * One simplified widget spec. The closed sets are checked by the schema: an unrecognised
 * `metric_type` used to be silently coerced to `gauge`, which aggregates a counter wrong, and a
 * `pie` here was persisted with a timeseries data source it cannot draw.
 */
const SimpleWidgetSpec = Schema.Struct({
	title: Schema.String,
	visualization: Schema.optionalKey(Schema.Literals(SIMPLE_SPEC_VISUALIZATIONS)),
	source: Schema.Literals(QUERY_BUILDER_DATA_SOURCES),
	metric: Schema.optionalKey(Schema.String),
	metric_name: Schema.optionalKey(Schema.String),
	metric_type: Schema.optionalKey(Schema.Literals(QUERY_BUILDER_METRIC_TYPES)),
	service: Schema.optionalKey(Schema.String),
	/** Retired spelling of `service`, still accepted; `service` wins when both are set. */
	service_name: Schema.optionalKey(Schema.String),
	group_by: Schema.optionalKey(Schema.String),
	/** A whereClause in the query-builder grammar, AND-ed with `service`. */
	where: Schema.optionalKey(Schema.String),
	unit: Schema.optionalKey(Schema.Literals(WIDGET_UNIT_TOKENS)),
})
type SimpleWidgetSpec = typeof SimpleWidgetSpec.Type

function inferUnit(metric: string): string {
	if (["avg_duration", "p50_duration", "p95_duration", "p99_duration"].includes(metric))
		return "duration_ms"
	if (metric === "error_rate") return "percent"
	return "number"
}

/** The group-by tokens the query builder offers per source (`GROUP_BY_OPTIONS` in `@maple/query-engine`). */
const VALID_GROUP_BY: Record<string, readonly string[]> = {
	traces: ["service.name", "span.name", "status.code", "http.method", "none"],
	logs: ["service.name", "severity", "none"],
	metrics: ["service.name", "none"],
	product_events: [
		"event.name",
		"event.kind",
		"source",
		"host",
		"page.path",
		"service.name",
		"group.id",
		"none",
	],
} satisfies Record<string, readonly string[]>

/** Whether the query builder groups this source by `attr.<key>` or `resource.<key>` (host.name, k8s.pod.name). */
const groupsByPrefix = (source: string, prefix: "attr." | "resource."): boolean =>
	Arr.some(
		QUERY_BUILDER_DATA_SOURCES,
		(known) => known === source && Arr.some(GROUP_BY_TOKENS[known].prefixes, (p: string) => p === prefix),
	)

/** query_data's group_by spellings, accepted here too so one vocabulary works in both tools. */
const QUERY_DATA_GROUP_BY_ALIASES: ReadonlyMap<string, string> = new Map([
	["service", "service.name"],
	["span_name", "span.name"],
	["status_code", "status.code"],
	["http_method", "http.method"],
	["event_name", "event.name"],
	["kind", "event.kind"],
	["page_path", "page.path"],
	["group", "group.id"],
])

/** The builder token for a query_data alias valid on this source; otherwise the input unchanged. */
export function normalizeGroupBy(rawGroupBy: string, source: string): string {
	const alias = QUERY_DATA_GROUP_BY_ALIASES.get(rawGroupBy)
	return alias !== undefined && (VALID_GROUP_BY[source] ?? []).includes(alias) ? alias : rawGroupBy
}

function validateGroupBy(rawGroupBy: string, source: string, widgetTitle: string): string | null {
	const validOptions = VALID_GROUP_BY[source] ?? []
	const allowsAttr = groupsByPrefix(source, "attr.")

	if (validOptions.includes(rawGroupBy)) return null
	if (allowsAttr && Str.startsWith("attr.")(rawGroupBy) && rawGroupBy.length > 5) return null
	const allowsResource = groupsByPrefix(source, "resource.")
	if (allowsResource && Str.startsWith("resource.")(rawGroupBy) && rawGroupBy.length > 9) return null

	const optsList = [
		...validOptions,
		...(allowsAttr ? ["attr.<key>"] : []),
		...(allowsResource ? ["resource.<key>"] : []),
	]
	return `Widget "${widgetTitle}": invalid group_by "${rawGroupBy}" for source=${source}. Valid: ${Arr.join(optsList, ", ")}. ${allowsAttr ? "Example: attr.signal" : ""}`
}

function simpleSpecToWidget(
	spec: SimpleWidgetSpec,
	id: string,
	layout: { x: number; y: number; w: number; h: number },
): WidgetDef | string {
	const viz = spec.visualization ?? "chart"
	const source = spec.source

	const dataSource = source

	if (dataSource === "metrics" && (!spec.metric_name || !spec.metric_type)) {
		return `Widget "${spec.title}": source=metrics requires metric_name and metric_type. Use list_metrics to discover.`
	}
	const metricType = spec.metric_type

	const metric = spec.metric ?? (source === "metrics" ? "avg" : "count")
	const service = spec.service ?? spec.service_name
	const extraWhere = spec.where?.trim() ?? ""
	const where = Arr.join(
		Arr.filter(
			[service ? `service.name = ${quoteWhereValue(service)}` : "", extraWhere],
			(clause) => clause !== "",
		),
		" AND ",
	)

	let groupBy: string[]
	if (spec.group_by) {
		const normalized = normalizeGroupBy(spec.group_by, source)
		const validationError = validateGroupBy(normalized, source, spec.title)
		if (validationError) return validationError
		groupBy = [normalized]
	} else {
		groupBy = viz === "stat" ? [] : ["service.name"]
	}

	const queryDraft = makeQueryDraft({
		id: `q-${id}`,
		name: spec.title,
		dataSource,
		aggregation: metric,
		whereClause: where,
		groupBy,
		...Option.match(Option.fromUndefinedOr(spec.metric_name), {
			onNone: () => undefined,
			onSome: (metric_name) => ({ metricName: metric_name }),
		}),
		...Option.match(Option.fromUndefinedOr(metricType), {
			onNone: () => undefined,
			onSome: (metricType) => ({ metricType }),
		}),
	})

	const unit = spec.unit ?? inferUnit(metric)
	const display: Record<string, unknown> = { title: spec.title, unit } satisfies Record<string, unknown>

	if (viz === "table") {
		if (groupBy.length === 0 || groupBy[0] === "none") {
			return `Widget "${spec.title}": table visualization requires a group_by field (e.g. service.name, span.name).`
		}
		const ds = makeQueryBuilderBreakdownDataSource([queryDraft])
		return {
			id,
			visualization: viz,
			dataSource: ds,
			display: {
				title: spec.title,
				columns: [
					{
						field: "name",
						header:
							groupBy[0]
								?.replace(".", " ")
								.replace(/\b\w/g, (c: string) => Str.toUpperCase(c)) ?? "Name",
					},
					{ field: "value", header: spec.title, unit, align: "right" },
				],
			},
			layout,
		}
	}

	if (viz === "list") {
		if (extraWhere !== "") {
			return `Widget "${spec.title}": where is not supported on list widgets; use service, or a chart/table.`
		}
		if (source === "logs") {
			return {
				id,
				visualization: viz,
				dataSource: makeRouteDataSource("list_logs", {
					...(service ? { service } : undefined),
					limit: 10,
				}),
				display: { title: spec.title, listDataSource: "logs", listLimit: 10 },
				layout,
			}
		}
		return {
			id,
			visualization: viz,
			dataSource: makeRouteDataSource("list_traces", {
				...(service ? { service } : undefined),
				limit: 10,
			}),
			display: { title: spec.title, listDataSource: "traces", listLimit: 10 },
			layout,
		}
	}

	if (viz === "stat") {
		// Same endpoint and query draft as every other kind here. This used to
		// build the legacy `custom_timeseries` shape with its own filter bag and a
		// `flattenSeries` step, so an agent-made stat was the one widget on a
		// dashboard that did not go through the query builder — and so the only one
		// `collectBlockingBuilderWarnings` could never inspect.
		//
		// A timeseries query source returns wide rows (`{ bucket, <series>:
		// value }`), which `reduceToValue` reads directly — no flattening. Naming
		// the series after the widget title is a best effort; `resolveField` falls
		// back to the first numeric column, which for a single-query stat is the
		// only series.
		return {
			id,
			visualization: viz,
			dataSource: {
				...makeQueryBuilderTimeseriesDataSource([queryDraft]),
				// The number of a count is the total of the period, not the average of its steps.
				transform: {
					reduceToValue: { field: spec.title, aggregate: metric === "count" ? "sum" : "avg" },
				},
			},
			display,
			layout,
		}
	}

	const ds = makeQueryBuilderTimeseriesDataSource([queryDraft])
	Object.assign(display, chartDisplayForMetric(metric))

	return {
		id,
		visualization: viz,
		dataSource: ds,
		display,
		layout,
	}
}

/**
 * Grid rectangles for a run of simplified specs.
 *
 * Placement is the shared `findNextPosition`, so this agrees with the web store,
 * the MCP widget tools and the Perses importer instead of being a fourth
 * algorithm. What stays local is the *width* policy, which is genuinely this
 * tool's own: stats are quarter-width so a row of them reads as a strip of KPIs,
 * everything else is full-bleed because a simplified spec carries no layout
 * intent to honour.
 */
function computeAutoLayout(
	specs: ReadonlyArray<SimpleWidgetSpec>,
): Array<{ x: number; y: number; w: number; h: number }> {
	const placed: Array<{ layout: { x: number; y: number; w: number; h: number } }> = []

	for (const spec of specs) {
		const viz = spec.visualization ?? "chart"
		const { h } = defaultWidgetLayout(viz)
		const w = viz === "stat" ? 4 : 12
		placed.push({ layout: { ...findNextPosition(placed, w), w, h } })
	}

	return Arr.map(placed, (widget) => widget.layout)
}

export function buildSimpleWidgets(specs: ReadonlyArray<SimpleWidgetSpec>): WidgetDef[] | string {
	const layouts = computeAutoLayout(specs)
	const widgets: WidgetDef[] = []
	const errors: string[] = []

	for (const [i, [spec, layout]] of Arr.zip(specs, layouts).entries()) {
		const result = simpleSpecToWidget(spec, `w${i}`, layout)
		if (typeof result === "string") {
			errors.push(result)
		} else {
			widgets.push(result)
		}
	}

	return errors.length > 0 ? Arr.join(errors, "\n") : widgets
}
const DEFAULT_TIME_RANGE = "1h"

const TEMPLATE_IDS = [...Arr.map(DASHBOARD_TEMPLATES, (t) => t.id), "custom"]

const invalid = (message: string, parameter?: string, example?: string) =>
	new McpInvalidInputError({
		message,
		...Option.match(Option.fromUndefinedOr(parameter), {
			onNone: () => undefined,
			onSome: (parameter) => ({ parameter }),
		}),
		...Option.match(Option.fromUndefinedOr(example), {
			onNone: () => undefined,
			onSome: (example) => ({ example }),
		}),
	})

/** A Grafana or Perses dashboard as a Maple document, with what the conversion changed. */
const convertImport = Effect.fn("McpTool.createDashboard.convertImport")(
	function* (input: Readonly<Record<string, unknown>>) {
		if (isGrafanaDashboardJson(input)) {
			const converted = yield* convertGrafanaDashboardToPortable(input)
			return { ...converted, source: "grafana_import" as const }
		}
		if (input.kind === "Dashboard") {
			const converted = yield* convertPersesDashboardToPortable(input)
			return { ...converted, stats: undefined, source: "perses_import" as const }
		}
		return yield* invalid(
			"import_json is neither a Grafana dashboard (panels or rows, or { dashboard, meta }) nor a Perses Dashboard resource.",
			"import_json",
		)
	},
	Effect.catchTag("@maple/http/errors/DashboardValidationError", (error) =>
		Effect.fail(toMcpDashboardError(TOOL)(error)),
	),
)

const SIMPLE_WIDGETS_EXAMPLE =
	'widgets=\'[{"title":"HTTP Duration","visualization":"chart","source":"metrics","metric":"avg","metric_name":"http.server.duration","metric_type":"histogram"}]\''

export function registerCreateDashboardTool(server: McpToolRegistrar) {
	const groupByDoc = (source: keyof typeof VALID_GROUP_BY) =>
		Arr.join(
			[
				...(VALID_GROUP_BY[source] ?? []),
				...(groupsByPrefix(source, "attr.") ? ["attr.<key>"] : []),
				...(groupsByPrefix(source, "resource.") ? ["resource.<key>"] : []),
			],
			"|",
		)

	const draftParameters = Schema.Struct({
		name: P.text("Dashboard name"),
		template: P.optionalOneOf(
			TEMPLATE_IDS,
			'Default service-health when neither widgets nor dashboard_json is given; dashboard_json alone selects custom. What each charts: describe_dashboard_schema section "templates".',
		),
		service: P.service("Scope template widgets to a specific service"),
		time_range: P.optionalText(
			`Dashboard window as relative shorthand: 15m, 6h, 24h, 7d, 2w, 3mo or "today". Up to ${formatRangeSeconds(MAX_QUERY_RANGE_SECONDS)} (default ${DEFAULT_TIME_RANGE}). List widgets (recent traces/logs) only render up to ${formatRangeSeconds(MAX_LIST_RANGE_SECONDS)} and ask the viewer to narrow a wider range.`,
		),
		description: P.optionalText("Dashboard description"),
		metric_name: P.optionalText(
			"Metric name for the metric-overview template (use list_metrics to discover). Example: http.server.duration",
		),
		metric_type: P.optionalOneOf(
			QUERY_BUILDER_METRIC_TYPES,
			"Metric type for the metric-overview template",
		),
		widgets: P.optionalJson(
			Schema.Array(SimpleWidgetSpec),
			`Simplified widget specs, one per widget: { title, visualization?: ${Arr.join(SIMPLE_SPEC_VISUALIZATIONS, "|")}, source: ${Arr.join(QUERY_BUILDER_DATA_SOURCES, "|")}, metric?, metric_name?, metric_type?, service?, group_by?, where?, unit?: ${Arr.join(WIDGET_UNIT_TOKENS, "|")} }. ` +
				`group_by is ${groupByDoc("traces")} for traces, ${groupByDoc("logs")} for logs, ${groupByDoc("metrics")} for metrics, ${groupByDoc("product_events")} for product_events (query_data spellings like service, span_name also work). ` +
				"table needs a group_by; list shows recent traces or logs. Charts default to group_by service.name. " +
				'where is a whereClause (describe_dashboard_schema "queries"), e.g. attr.state = "idle" to read one state of a per-state metric like system.cpu.utilization (unscoped it averages to about 1/states). ' +
				"unit percent expects a 0-1 fraction, percent_100 a 0-100 value.",
		),
		import_json: optionalJsonText(
			Schema.Record(Schema.String, Schema.Unknown),
			"A Grafana dashboard (bare, the { dashboard, meta } API envelope, or an export for sharing) or a Perses Dashboard resource, as JSON text. Grafana rows become sections, Prometheus targets PromQL widgets, and panels Maple cannot run notes; the result lists every warning. name, description and time_range override the imported ones when given.",
		),
		dashboard_json: optionalJsonText(
			PortableDashboardDocument,
			"The whole dashboard as JSON text, in the shape get_dashboard returns. Read describe_dashboard_schema first for the data-source kinds, units, aggregations and group-by tokens.",
		),
	})
	const prepare = Effect.fn("McpTool.prepareDashboard")(function* (params: typeof draftParameters.Type) {
		if (params.time_range) {
			const timeRangeError = validateDashboardTimeRange(params.time_range)
			if (timeRangeError) return yield* invalid(timeRangeError, "time_range")
		}

		const templateName =
			params.import_json === undefined
				? (params.template ??
					(params.widgets ? undefined : params.dashboard_json ? "custom" : "service-health"))
				: undefined

		let portable: PortableDashboardDocument
		let source: typeof CreateDashboardOutput.Type.source
		let imported:
			| { warnings: ReadonlyArray<string>; stats: typeof CreateDashboardOutput.Type.importStats }
			| undefined

		if (params.import_json !== undefined) {
			const converted = yield* convertImport(params.import_json)
			const name = Str.trim(params.name)
			portable = new PortableDashboardDocument({
				...converted.dashboard,
				...(name === "" ? undefined : { name }),
				...(params.description ? { description: params.description } : undefined),
				...(params.time_range
					? { timeRange: { type: "relative" as const, value: params.time_range } }
					: undefined),
			})
			source = converted.source
			imported = { warnings: converted.warnings, stats: converted.stats }
		} else if (templateName === "custom") {
			if (!params.dashboard_json) {
				return yield* invalid(
					"Provide dashboard_json for custom template, or use a different approach:\n\n" +
						"Simplified widgets example:\n" +
						`  ${SIMPLE_WIDGETS_EXAMPLE}\n\n` +
						`Templates: ${Arr.join(
							Arr.map(DASHBOARD_TEMPLATES, (t) => t.id),
							", ",
						)}\n\n` +
						"For full custom JSON, use get_dashboard on an existing dashboard to see the expected schema.",
					"dashboard_json",
				)
			}
			const name = Str.trim(params.name)
			portable = new PortableDashboardDocument({
				...params.dashboard_json,
				...(name === "" ? undefined : { name }),
				...(params.description ? { description: params.description } : undefined),
				...(params.time_range
					? { timeRange: { type: "relative" as const, value: params.time_range } }
					: undefined),
			})
			source = "dashboard_json"
		} else if (!templateName && params.widgets) {
			if (params.widgets.length === 0) {
				return yield* invalid(
					"widgets must be a non-empty JSON array.",
					"widgets",
					SIMPLE_WIDGETS_EXAMPLE,
				)
			}
			const result = buildSimpleWidgets(params.widgets)
			if (typeof result === "string") return yield* invalid(result, "widgets")

			// The same pre-persist gate the widget mutation tools run. A simplified spec
			// that silently dropped a clause (an unsupported group-by, an over-cap filter
			// set) was otherwise persisted and surfaced only as a confidently wrong chart.
			const blocking = yield* Effect.forEach(result, (widget) =>
				collectBlockingBuilderWarnings(widget.dataSource).pipe(
					Effect.map((warnings) =>
						Arr.map(warnings, (w) => `${widget.display.title ?? widget.id}: ${w}`),
					),
				),
			).pipe(Effect.map((all) => all.flat()))

			if (blocking.length > 0) {
				return yield* invalid(
					`These widgets would not query what they describe:\n${Arr.join(
						Arr.map(blocking, (w) => `  - ${w}`),
						"\n",
					)}`,
					"widgets",
				)
			}

			portable = yield* decodePortableDashboard({
				name: params.name,
				...(params.description ? { description: params.description } : undefined),
				timeRange: { type: "relative", value: params.time_range ?? DEFAULT_TIME_RANGE },
				widgets: result,
			}).pipe(
				Effect.mapError(
					(error) =>
						new McpQueryError({
							message: `Widget generation error: ${String(error)}`,
							pipeName: TOOL,
							cause: error,
						}),
				),
			)
			source = "widgets"
		} else if (templateName) {
			const template = getTemplate(templateName)
			if (!template) {
				return yield* invalid(
					`Unknown template "${templateName}". Available: ${Arr.join(
						Arr.map(DASHBOARD_TEMPLATES, (t) => t.id),
						", ",
					)}, custom`,
					"template",
				)
			}

			const templateParams: TemplateParameterValues = {}
			if (params.service) templateParams[decodeParamKey("service_name")] = params.service
			if (params.metric_name) templateParams[decodeParamKey("metric_name")] = params.metric_name
			if (params.metric_type) templateParams[decodeParamKey("metric_type")] = params.metric_type

			const missingRequired = Arr.map(
				Arr.filter(template.parameters, (p) => p.required && !templateParams[p.key]),
				(p) => (p.key === "service_name" ? "service" : p.key),
			)
			if (missingRequired.length > 0) {
				return yield* invalid(
					`Template "${template.id}" requires parameters: ${Arr.join(missingRequired, ", ")}. Pass them as tool args (e.g. metric_name, metric_type).`,
					missingRequired[0],
				)
			}

			// Refused, not built: the widgets would lose the filter and read every service.
			const unspellable = unspellableTemplateParameters(template, templateParams)
			if (unspellable.length > 0) {
				return yield* invalid(
					unspellableTemplateParametersMessage(unspellable),
					unspellable[0] === "service_name" ? "service" : unspellable[0],
				)
			}

			portable = yield* Effect.try({
				try: () => {
					const built = template.build(templateParams)
					const description = params.description ?? built.description
					// The whole build, so a template's sections and variables come along.
					return new PortableDashboardDocument({
						...built,
						name: params.name || built.name,
						...(description ? { description } : undefined),
						// An explicit time_range wins over the template's default.
						timeRange: params.time_range
							? { type: "relative" as const, value: params.time_range }
							: built.timeRange,
					})
				},
				catch: (error) =>
					new McpQueryError({
						message: `Template generation error: ${String(error)}`,
						pipeName: TOOL,
						cause: error,
					}),
			})
			source = "template"
		} else {
			return yield* invalid(
				"Provide a template, widgets, or dashboard_json.\n\n" +
					`Templates: ${Arr.join(
						Arr.map(DASHBOARD_TEMPLATES, (t) => t.id),
						", ",
					)}\n` +
					'Simplified widgets: widgets=\'[{"title":"...","source":"metrics","metric_name":"...","metric_type":"..."}]\'\n' +
					"Custom JSON: dashboard_json with full widget definitions",
			)
		}

		return { portable, source, templateName, imported }
	})

	server.define({
		name: "preview_dashboard",
		title: "Preview Dashboard",
		description:
			"Preview a proposed dashboard layout before saving. Accepts the same template, widgets, dashboard_json or import_json as create_dashboard. Returns widget definitions and warnings without running queries or writing anything.",
		parameters: draftParameters,
		aliases: P.SERVICE_ALIASES,
		hints: { readOnly: true },
		permission: "telemetry:read",
		untrustedOutput: true,
		phrases: ["Previewing a dashboard"],
		handler: Effect.fn("McpTool.previewDashboard")(function* (params) {
			const { portable: input, imported } = yield* prepare(params)
			const portable = sanitizeDashboardSections(input)
			return {
				draft: {
					name: portable.name,
					timeRange: portable.timeRange,
					...(portable.sections ? { sections: portable.sections } : undefined),
					widgets: portable.widgets,
				},
				warnings: [
					...(imported?.warnings ?? []),
					...collectDocumentRenderWarnings(portable.widgets, {
						variableNames: Arr.map(portable.variables ?? [], (v) => v.name),
					}),
				],
			}
		}),
		render: ({ draft, warnings }) => ({
			title: `Dashboard preview: ${draft.name}`,
			blocks: [
				doc.text("Layout only. No queries ran and nothing was saved."),
				doc.table(
					["Widget", "Visualization", "Position", "Size"],
					Arr.map(draft.widgets, (w) => [
						w.display.title ?? w.id,
						w.visualization,
						`${w.layout.x}, ${w.layout.y}`,
						`${w.layout.w} × ${w.layout.h}`,
					]),
				),
				...(warnings.length > 0 ? [doc.list(warnings)] : []),
			],
		}),
	})

	server.define({
		name: TOOL,
		title: "Create Dashboard",
		// Kept deliberately short: this is routing information, which of the three
		// modes to use, not a schema reference. The per-parameter descriptions carry
		// the shapes, and `describe_dashboard_schema` carries the full vocabulary.
		description:
			"Create a dashboard one of four ways: a `template`, simplified `widgets` specs, full `dashboard_json`, or `import_json` (a Grafana or Perses dashboard to convert). " +
			'Templates (service health, errors, HTTP, runtimes, databases, integrations) are listed by describe_dashboard_schema section "templates".' +
			"\n\nTemplates chart one service or host at a time. To compare entities in one chart (CPU per host, memory per pod), " +
			"use `widgets` on source=metrics with group_by `resource.host.name` / `resource.k8s.pod.name`; list_infra names the metrics." +
			"\n\nCreated widgets are inspected (up to 12) and returned with a verdict " +
			"(looks_healthy / suspicious / broken). Use inspect_chart_data beyond the cap, or validate=false to skip.",
		parameters: Schema.Struct({
			...draftParameters.fields,
			validate: P.optionalFlag("Pass false to skip the post-create inspection"),
		}),
		aliases: P.SERVICE_ALIASES,
		hints: { readOnly: false, destructive: false, idempotent: false },
		permission: "dashboards:edit",
		phrases: ["Creating a dashboard"],
		handler: Effect.fn("McpTool.createDashboard")(function* (params) {
			const { portable, source, templateName, imported } = yield* prepare(params)
			const tenant = yield* CurrentMcpTenant
			const persistence = yield* DashboardPersistenceService
			yield* requireRawSqlPermission(tenant.permissions, [], portable.widgets)

			const { document: dashboard } = yield* persistence
				.create(tenant.orgId, tenant.userId, portable)
				.pipe(Effect.mapError(toMcpDashboardError(TOOL)))

			const validation = yield* inspectWidgetsAfterMutation({
				tenant,
				dashboard,
				widgetIds: Arr.map(dashboard.widgets, (w) => w.id),
				validate: params.validate !== false,
			})

			return {
				dashboard: toDashboardRow(dashboard),
				...(validation.ran ? { validation } : undefined),
				source,
				...(source === "template" && templateName ? { template: templateName } : undefined),
				...Option.match(Option.fromUndefinedOr(imported), {
					onNone: () => undefined,
					onSome: (imported) => ({
						importWarnings: [...imported.warnings],
						...Option.match(Option.fromUndefinedOr(imported.stats), {
							onNone: () => undefined,
							onSome: (importStats) => ({ importStats }),
						}),
					}),
				}),
				// Advisory across every creation path, including `dashboard_json`.
				renderWarnings: collectDocumentRenderWarnings(dashboard.widgets, {
					variableNames: Arr.map(dashboard.variables ?? [], (v) => v.name),
				}),
			}
		}),
		render: (output) => {
			const validation =
				output.validation === undefined
					? { blocks: [], next: [] }
					: validationDoc(output.validation, { single: false, dashboardId: output.dashboard.id })
			return {
				title: "Dashboard Created",
				page: dashboardPage(["dashboards", output.dashboard.id]),
				blocks: [
					doc.fields([
						["ID", output.dashboard.id],
						["REST id", output.dashboard.publicId],
						["Name", output.dashboard.name],
						["Description", output.dashboard.description],
						["Widgets", output.dashboard.widgetCount],
						["Created", Str.slice(0, 19)(output.dashboard.createdAt)],
						["Template", output.template],
						[
							"Source",
							output.source === "widgets"
								? "simplified widget specs"
								: output.source === "grafana_import"
									? "Grafana import"
									: output.source === "perses_import"
										? "Perses import"
										: undefined,
						],
					]),
					...(output.importStats === undefined
						? []
						: [
								doc.fields([
									[
										"Panels converted",
										`${output.importStats.converted} of ${output.importStats.panels} (${output.importStats.placeholders} kept as notes)`,
									],
								]),
							]),
					...(output.importWarnings !== undefined && output.importWarnings.length > 0
						? [doc.heading("Import warnings"), doc.list(output.importWarnings)]
						: []),
					...(output.renderWarnings.length > 0
						? [doc.heading("Render warnings (saved anyway)"), doc.list(output.renderWarnings)]
						: []),
					...validation.blocks,
				],
				next: [
					...validation.next,
					...(output.validation?.capped === true
						? [
								doc.next(
									"get_dashboard",
									{ dashboard_id: output.dashboard.id },
									"list the widget ids to inspect beyond the cap",
								),
							]
						: []),
				],
			}
		},
	})
}
