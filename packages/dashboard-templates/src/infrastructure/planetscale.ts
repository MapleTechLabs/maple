import {
	CHART_DISPLAY_AREA,
	CHART_DISPLAY_LINE,
	buildPortableDashboard,
	combineWhere,
	metricsTimeseries,
	paramKey,
	paramValue,
	templateId,
} from "@maple/dashboard-templates/helpers"
import type { TemplateDefinition, WidgetDef } from "@maple/dashboard-templates/types"
import { quoteWhereValue } from "@maple/domain/where-clause"

// PlanetScale branch metrics arrive via the scraper (the integration's managed
// scrape target) with PlanetScale's own Prometheus metric names, all gauges.
// The http_sd discovery labels ride along as point attributes, so widgets group
// and filter on PlanetScale's canonical `_name` discovery labels. Connection totals average each
// series over the bucket, then add the series: summing the samples counts one per scrape.
function databaseWhere(database?: string): string {
	return database ? `attr.planetscale_database_name = ${quoteWhereValue(database)}` : ""
}

function gaugeChart(opts: {
	id: string
	name: string
	metricName: string
	title: string
	unit: string
	where: string
	aggregation?: string
	display?: WidgetDef["display"]
	layout: WidgetDef["layout"]
}): WidgetDef {
	return {
		id: opts.id,
		visualization: "chart",
		dataSource: metricsTimeseries({
			id: opts.id,
			name: opts.name,
			metricName: opts.metricName,
			metricType: "gauge",
			aggregation: opts.aggregation ?? "max",
			whereClause: opts.where,
			groupBy: ["attr.planetscale_database_name"],
		}),
		display: { title: opts.title, ...(opts.display ?? CHART_DISPLAY_LINE), unit: opts.unit },
		layout: opts.layout,
	}
}

function widgets(database?: string): WidgetDef[] {
	const where = databaseWhere(database)
	return [
		{
			id: "connections",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "connections",
				name: "Connections",
				metricName: "planetscale_edge_active_connections",
				metricType: "gauge",
				spaceAggregation: "sum",
				whereClause: where,
				groupBy: ["attr.planetscale_database_name"],
			}),
			display: { title: "Active Connections (MySQL)", ...CHART_DISPLAY_AREA, unit: "number" },
			layout: { x: 0, y: 0, w: 6, h: 6 },
		},
		{
			id: "connections-postgres",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "connections-postgres",
				name: "Connections",
				metricName: "planetscale_edge_postgres_active_connections",
				metricType: "gauge",
				spaceAggregation: "sum",
				whereClause: where,
				groupBy: ["attr.planetscale_database_name"],
			}),
			display: { title: "Active Connections (Postgres)", ...CHART_DISPLAY_AREA, unit: "number" },
			layout: { x: 6, y: 0, w: 6, h: 6 },
		},
		// PlanetScale reports these two as 0–100 percentages (see `PlanetScaleDatabaseStatsOutput`
		// in @maple/query-engine-integrations), so they take `percent_100`. The plain `percent` unit
		// is a 0–1 ratio that multiplies by 100 at display: under it, 85% CPU rendered as "8500.0%".
		gaugeChart({
			id: "cpu",
			name: "CPU",
			metricName: "planetscale_pods_cpu_util_percentages",
			title: "Pod CPU Utilization (max)",
			unit: "percent_100",
			where,
			layout: { x: 0, y: 6, w: 6, h: 6 },
		}),
		gaugeChart({
			id: "memory",
			name: "Memory",
			metricName: "planetscale_pods_mem_util_percentages",
			title: "Pod Memory Utilization (max)",
			unit: "percent_100",
			where,
			layout: { x: 6, y: 6, w: 6, h: 6 },
		}),
		gaugeChart({
			id: "replica-lag-mysql",
			name: "Replica lag",
			metricName: "planetscale_mysql_replica_lag_seconds",
			title: "Replica Lag (MySQL)",
			unit: "duration_s",
			where,
			layout: { x: 0, y: 12, w: 6, h: 6 },
		}),
		gaugeChart({
			id: "replica-lag-postgres",
			name: "Replica lag",
			metricName: "planetscale_postgres_replica_lag_seconds",
			title: "Replica Lag (Postgres)",
			unit: "duration_s",
			where,
			layout: { x: 6, y: 12, w: 6, h: 6 },
		}),
		{
			id: "queries-by-branch",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "queries-by-branch",
				name: "Connections by branch",
				metricName: "planetscale_edge_active_connections",
				metricType: "gauge",
				spaceAggregation: "sum",
				whereClause: combineWhere(where),
				groupBy: ["attr.planetscale_branch_name"],
			}),
			display: { title: "Connections by Branch", ...CHART_DISPLAY_AREA, unit: "number" },
			layout: { x: 0, y: 18, w: 6, h: 6 },
		},
		gaugeChart({
			id: "storage-available",
			name: "Storage available",
			metricName: "planetscale_volume_available_bytes",
			title: "Volume Available (Postgres)",
			unit: "bytes",
			where,
			aggregation: "min",
			layout: { x: 6, y: 18, w: 6, h: 6 },
		}),
		{
			id: "connections-api",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "connections-api",
				name: "Connections",
				metricName: "planetscale_api_connections",
				metricType: "gauge",
				spaceAggregation: "sum",
				whereClause: where,
				groupBy: ["attr.planetscale_database_name"],
			}),
			display: { title: "Connections (metrics API)", ...CHART_DISPLAY_AREA, unit: "number" },
			layout: { x: 0, y: 24, w: 12, h: 6 },
		},
	]
}

export const planetscaleTemplate: TemplateDefinition = {
	id: templateId("planetscale"),
	name: "PlanetScale Databases",
	description:
		"Database health from the PlanetScale integration: active connections, pod CPU/memory utilization, replication lag, and per-branch breakdowns from the branch metrics.",
	category: "infrastructure",
	tags: ["planetscale", "database", "mysql", "postgres"],
	requirement: {
		kind: "integration",
		label: "PlanetScale integration connected (or a planetscale scrape target)",
		collector: "the PlanetScale integration, or a planetscale scrape target",
		setupLabel: "the PlanetScale integration",
		hint: "Connect it and every widget fills in on its own.",
	},
	requiredMetricPrefixes: ["planetscale_"],
	parameters: [
		{
			key: paramKey("database"),
			label: "Database",
			description: "Optional — scope every widget to a single PlanetScale database.",
			required: false,
			placeholder: "my-database",
		},
	],
	build: (params) => {
		const database = paramValue(params, "database")
		return buildPortableDashboard({
			name: database ? `${database} — PlanetScale` : "PlanetScale Databases",
			description:
				"PlanetScale branch metrics — connections, CPU, memory, replication lag, and storage.",
			tags: ["planetscale"],
			timeRange: "24h",
			widgets: widgets(database),
		})
	},
}
