import { escapeClickHouseString } from "@maple-dev/effect-orm/sql"
import { quoteWhereValue } from "@maple/domain/where-clause"
import {
	CHART_DISPLAY_AREA,
	CHART_DISPLAY_BAR,
	CHART_DISPLAY_LINE,
	buildPortableDashboard,
	metricsTimeseries,
	paramKey,
	paramValue,
	templateId,
} from "@maple/dashboard-templates/helpers"
import type { TemplateDefinition, WidgetDef } from "@maple/dashboard-templates/types"
import { sqlWidget } from "../sql-widget"

// Edge metrics land under ServiceName `cloudflare/{zoneName}` (the CloudflareAnalyticsService
// poller); Workers invocation metrics under `cloudflare-worker/{scriptName}`. Counters are
// delta sums (one increment per 5-min bucket), so `sum` — not rate/increase — is the right
// aggregation; percentiles are gauges keyed by the `quantile` attribute.
function zoneWhere(zoneName?: string): string {
	return zoneName ? `service.name = ${quoteWhereValue(`cloudflare/${zoneName}`)}` : ""
}

/** The requests the HTTP widgets read, for SQL: the query builder has no ratio over several cache statuses. */
function requestsSql(zoneName?: string): string {
	const zone = zoneName ? ` AND ServiceName = '${escapeClickHouseString(`cloudflare/${zoneName}`)}'` : ""
	return `$__orgFilter AND $__timeFilter(TimeUnix) AND MetricName = 'cloudflare.http.requests'${zone}`
}

const CACHE_SQL = `Attributes['cache.status']`
/** The same two sets as the Cloudflare infrastructure page: what the edge served, over what it could have cached. */
const CACHE_HIT_RATE_SQL = `sumIf(Value, ${CACHE_SQL} IN ('hit', 'stale', 'revalidated', 'updating')) / nullIf(sumIf(Value, ${CACHE_SQL} NOT IN ('', 'none', 'dynamic', 'bypass', 'unknown')), 0)`
const ERROR_RATE_SQL = `sumIf(Value, Attributes['http.status_class'] = '5xx') / nullIf(sum(Value), 0)`

/** A single-metric stat: reduce one query-builder series to one number. */
function metricStat(opts: {
	id: string
	name: string
	metricName: string
	where: string
	aggregate: "sum" | "avg"
	unit: string
	title: string
	layout: WidgetDef["layout"]
}): WidgetDef {
	return {
		id: opts.id,
		visualization: "stat",
		dataSource: {
			...metricsTimeseries({
				id: opts.id,
				name: opts.name,
				metricName: opts.metricName,
				metricType: "sum",
				aggregation: "sum",
				whereClause: opts.where,
			}),
			transform: { reduceToValue: { field: opts.name, aggregate: opts.aggregate } },
		},
		display: { title: opts.title, unit: opts.unit },
		layout: opts.layout,
	}
}

function widgets(zoneName?: string): WidgetDef[] {
	const where = zoneWhere(zoneName)
	const requests = requestsSql(zoneName)
	return [
		metricStat({
			id: "kpi-requests",
			name: "Requests",
			metricName: "cloudflare.http.requests",
			where,
			aggregate: "sum",
			unit: "number",
			title: "Total Requests",
			layout: { x: 0, y: 0, w: 3, h: 2 },
		}),
		sqlWidget({
			id: "kpi-cache-hit-rate",
			visualization: "stat",
			sql: `SELECT ${CACHE_HIT_RATE_SQL} AS value FROM metrics_sum WHERE ${requests}`,
			display: { title: "Edge Cache Hit Rate", unit: "percent" },
			layout: { x: 3, y: 0, w: 3, h: 2 },
		}),
		sqlWidget({
			id: "kpi-error-rate",
			visualization: "stat",
			sql: `SELECT ${ERROR_RATE_SQL} AS value FROM metrics_sum WHERE ${requests}`,
			display: { title: "5xx Error Rate", unit: "percent" },
			layout: { x: 6, y: 0, w: 3, h: 2 },
		}),
		metricStat({
			id: "kpi-bytes",
			name: "Bytes",
			metricName: "cloudflare.http.bytes",
			where,
			aggregate: "sum",
			unit: "bytes",
			title: "Bandwidth Served",
			layout: { x: 9, y: 0, w: 3, h: 2 },
		}),

		{
			id: "requests-by-status",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "cf-requests-status",
				name: "Requests",
				metricName: "cloudflare.http.requests",
				metricType: "sum",
				aggregation: "sum",
				whereClause: where,
				groupBy: ["attr.http.status_class"],
			}),
			display: { title: "Edge Requests by Status", ...CHART_DISPLAY_AREA, unit: "number" },
			layout: { x: 0, y: 2, w: 6, h: 6 },
		},
		{
			id: "requests-by-cache-status",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "cf-requests-cache",
				name: "Requests",
				metricName: "cloudflare.http.requests",
				metricType: "sum",
				aggregation: "sum",
				whereClause: where,
				groupBy: ["attr.cache.status"],
			}),
			display: { title: "Requests by Cache Status", ...CHART_DISPLAY_AREA, unit: "number" },
			layout: { x: 6, y: 2, w: 6, h: 6 },
		},
		sqlWidget({
			id: "cache-hit-rate",
			visualization: "chart",
			sql: `SELECT $__timeGroup(TimeUnix) AS bucket, ${CACHE_HIT_RATE_SQL} AS hit_rate FROM metrics_sum WHERE ${requests} GROUP BY bucket ORDER BY bucket`,
			display: { title: "Edge Cache Hit Rate", ...CHART_DISPLAY_LINE, unit: "percent" },
			layout: { x: 0, y: 8, w: 6, h: 6 },
		}),
		sqlWidget({
			id: "error-rate",
			visualization: "chart",
			sql: `SELECT $__timeGroup(TimeUnix) AS bucket, ${ERROR_RATE_SQL} AS error_rate FROM metrics_sum WHERE ${requests} GROUP BY bucket ORDER BY bucket`,
			display: { title: "5xx Error Rate", ...CHART_DISPLAY_LINE, unit: "percent" },
			layout: { x: 6, y: 8, w: 6, h: 6 },
		}),

		{
			id: "edge-ttfb",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "cf-edge-ttfb",
				name: "Edge TTFB",
				metricName: "cloudflare.http.edge.ttfb",
				metricType: "gauge",
				whereClause: where,
				groupBy: ["attr.quantile"],
			}),
			display: { title: "Edge TTFB (p50/p95/p99)", ...CHART_DISPLAY_LINE, unit: "duration_ms" },
			layout: { x: 0, y: 14, w: 6, h: 6 },
		},
		{
			id: "origin-duration",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "cf-origin-duration",
				name: "Origin Response Duration",
				metricName: "cloudflare.http.origin.duration",
				metricType: "gauge",
				whereClause: where,
				groupBy: ["attr.quantile"],
			}),
			display: {
				title: "Origin Response Duration (p50/p95/p99)",
				...CHART_DISPLAY_LINE,
				unit: "duration_ms",
			},
			layout: { x: 6, y: 14, w: 6, h: 6 },
		},

		{
			id: "bytes-served",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "cf-bytes",
				name: "Bytes Served",
				metricName: "cloudflare.http.bytes",
				metricType: "sum",
				aggregation: "sum",
				whereClause: where,
				groupBy: ["attr.cache.status"],
			}),
			display: { title: "Bytes Served by Cache Status", ...CHART_DISPLAY_AREA, unit: "bytes" },
			layout: { x: 0, y: 20, w: 6, h: 6 },
		},
		{
			id: "worker-requests",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "cf-worker-requests",
				name: "Worker Requests",
				metricName: "cloudflare.worker.requests",
				metricType: "sum",
				aggregation: "sum",
				groupBy: ["resource.service.name"],
			}),
			display: { title: "Worker Invocations by Script", ...CHART_DISPLAY_AREA, unit: "number" },
			layout: { x: 6, y: 20, w: 6, h: 6 },
		},
		{
			id: "worker-errors",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "cf-worker-errors",
				name: "Worker Errors",
				metricName: "cloudflare.worker.errors",
				metricType: "sum",
				aggregation: "sum",
				groupBy: ["resource.service.name"],
			}),
			display: { title: "Worker Errors by Script", ...CHART_DISPLAY_BAR, unit: "number" },
			layout: { x: 0, y: 26, w: 6, h: 6 },
		},
		{
			id: "worker-cpu",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "cf-worker-cpu",
				name: "Worker CPU p99",
				metricName: "cloudflare.worker.cpu_time",
				metricType: "gauge",
				whereClause: `attr.quantile = "0.99"`,
				groupBy: ["resource.service.name"],
			}),
			display: { title: "Worker CPU Time p99 by Script", ...CHART_DISPLAY_LINE, unit: "duration_ms" },
			layout: { x: 6, y: 26, w: 6, h: 6 },
		},
	]
}

export const cloudflareTemplate: TemplateDefinition = {
	id: templateId("cloudflare"),
	name: "Cloudflare Edge",
	description:
		"Edge traffic from the Cloudflare integration — total requests, cache hit rate, 5xx error rate and bandwidth KPIs, plus requests by status/cache, TTFB and origin latency percentiles, and Workers invocations, errors, and CPU.",
	category: "infrastructure",
	tags: ["cloudflare", "edge", "cdn"],
	requirement: {
		kind: "integration",
		label: "Cloudflare integration connected with analytics permissions",
		collector: "the Cloudflare integration with analytics scope",
		setupLabel: "the Cloudflare integration",
		hint: "Connect it with analytics permissions and every widget fills in on its own.",
	},
	requiredMetricPrefixes: ["cloudflare."],
	parameters: [
		{
			key: paramKey("zone_name"),
			label: "Zone",
			description: "Optional — scope the HTTP widgets to a single Cloudflare zone.",
			required: false,
			placeholder: "example.com",
		},
	],
	build: (params) => {
		const zoneName = paramValue(params, "zone_name")
		return buildPortableDashboard({
			name: zoneName ? `${zoneName} — Cloudflare Edge` : "Cloudflare Edge",
			description:
				"Cloudflare edge analytics — traffic, cache hit rate, error rate, latency percentiles, and Workers.",
			tags: ["cloudflare"],
			timeRange: "24h",
			widgets: widgets(zoneName),
		})
	},
}
