/** The dashboard templates page's states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import { V2DashboardTemplate, V2DashboardTemplatePreview } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import { Schema } from "effect"
import { NOW } from "../../../page/kit/alert-test-rows"
import { ENGINEER, READER } from "./list-states"

export const TEMPLATES_NOW = NOW

const decodeTemplate = Schema.decodeUnknownSync(Schema.toType(V2DashboardTemplate))

const template = (fields: Record<string, unknown>) =>
	decodeTemplate({
		object: "dashboard_template",
		tags: [],
		requirements: [],
		requirement: null,
		requiredMetricPrefixes: [],
		parameters: [],
		preview: [],
		...fields,
	})

const SERVICE_HEALTH = template({
	id: "service-health",
	name: "Service Health",
	description: "Throughput, errors and latency for one service.",
	category: "application",
	tags: ["red"],
	requirements: ["Traces from your services"],
	requirement: { kind: "telemetry", label: "Traces from your services", collector: "Maple's SDKs" },
	preview: [
		{ x: 0, y: 0, w: 6, h: 4, kind: "line", title: "Throughput" },
		{ x: 6, y: 0, w: 6, h: 4, kind: "line", title: "Error rate" },
		{ x: 0, y: 4, w: 4, h: 2, kind: "stat", title: "P95" },
		{ x: 4, y: 4, w: 8, h: 4, kind: "table", title: "Slowest routes" },
	],
})

const POSTGRES = template({
	id: "postgres",
	name: "PostgreSQL",
	description: "Connections, transactions and replication lag.",
	category: "database",
	requirements: ["PostgreSQL metrics"],
	requirement: {
		kind: "metrics",
		label: "PostgreSQL metrics",
		collector: "the OpenTelemetry Collector",
		setupLabel: "the PostgreSQL receiver",
	},
	requiredMetricPrefixes: ["postgresql."],
	preview: [{ x: 0, y: 0, w: 12, h: 4, kind: "area", title: "Connections" }],
})

const GCP = template({
	id: "gcp",
	name: "Google Cloud",
	description: "Spans and logs for one Google Cloud project.",
	category: "infrastructure",
	parameters: [
		{
			key: "project",
			label: "Project",
			description: "The project id.",
			required: true,
			placeholder: "acme-prod",
		},
		{ key: "region", label: "Region", description: "", required: false },
	],
	preview: [{ x: 0, y: 0, w: 12, h: 4, kind: "bar", title: "Spans by service" }],
})

const BLANK = template({
	id: "blank",
	name: "Blank dashboard",
	description: "An empty canvas.",
	category: "application",
})

export const TEMPLATES: ReadonlyArray<V2DashboardTemplate> = [SERVICE_HEALTH, POSTGRES, GCP, BLANK]

/** The metric names readiness reads: the org sends no PostgreSQL metrics. */
export const METRICS = [{ metricName: "http.server.duration", lastSeen: "2026-10-01T11:00:00.000Z" }]

const decodePreview = Schema.decodeUnknownSync(Schema.toType(V2DashboardTemplatePreview))

const query = (id: string, name: string) => ({
	id,
	name,
	dataSource: "traces",
	aggregation: "count",
	whereClause: "",
	addOns: { groupBy: false, having: false, orderBy: false, limit: false, legend: false },
	groupBy: [],
})

/** Service Health's build: a chart and a stat, each asking the warehouse once. */
export const PREVIEW = decodePreview({
	object: "dashboard_template_preview",
	name: "Service Health",
	timeRange: { type: "relative", value: "6h" },
	widgets: [
		{
			id: "throughput",
			visualization: "chart",
			dataSource: { kind: "query", resultShape: "timeseries", queries: [query("q", "Spans")] },
			display: { title: "Throughput" },
			layout: { x: 0, y: 0, w: 6, h: 4 },
		},
		{
			id: "errors",
			visualization: "stat",
			dataSource: {
				kind: "query",
				resultShape: "timeseries",
				queries: [query("e", "Errors")],
				transform: { reduceToValue: { field: "Errors", aggregate: "sum" } },
			},
			display: { title: "Errors" },
			layout: { x: 6, y: 0, w: 3, h: 2 },
		},
	],
	variables: [],
})

export type TemplatesCase = Readonly<{
	/** The templates read; absent while it loads. */
	templates?: ReadonlyArray<V2DashboardTemplate> | "failed"
	/** The readiness read; absent while it loads (readiness fails open). */
	metrics?: typeof METRICS
	grants?: ReadonlyArray<Policy.Permission>
	/** The selected template (`?template=`). */
	template?: string
	/** The preview: armed and loading, answered (its tiles loading), or tiles failed. */
	preview?: "loading" | "answered" | "tiles-failed"
	query?: string
	filter?: "all" | "ready" | "needs-setup"
	parameters?: Readonly<Record<string, string>>
	isCreating?: boolean
	isBelowLg?: boolean
}>

const LISTED = { templates: TEMPLATES, metrics: METRICS } as const

export const TEMPLATES_STATES: ReadonlyArray<readonly [string, TemplatesCase]> = [
	["loading", {}],
	["failed", { templates: "failed" }],
	["list-readiness-loading", { templates: TEMPLATES }],
	["list", LISTED],
	["list-reader", { ...LISTED, grants: READER }],
	["filter-ready", { ...LISTED, filter: "ready" }],
	["filter-needs-setup", { ...LISTED, filter: "needs-setup" }],
	["search", { ...LISTED, query: "post" }],
	["search-miss", { ...LISTED, query: "zzz" }],
	["selected", { ...LISTED, template: "service-health" }],
	["selected-reader", { ...LISTED, template: "service-health", grants: READER }],
	["selected-needs-setup", { ...LISTED, template: "postgres" }],
	["preview-loading", { ...LISTED, template: "service-health", preview: "loading" }],
	["preview", { ...LISTED, template: "service-health", preview: "answered" }],
	["preview-tiles-failed", { ...LISTED, template: "service-health", preview: "tiles-failed" }],
	["parameters-missing", { ...LISTED, template: "gcp" }],
	["parameters-filled", { ...LISTED, template: "gcp", parameters: { project: "acme-prod" } }],
	["creating", { ...LISTED, template: "service-health", isCreating: true }],
	["sheet", { ...LISTED, template: "service-health", isBelowLg: true }],
]

export { ENGINEER }
