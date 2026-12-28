import { quoteWhereValue } from "@maple/domain/where-clause"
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

// Host identity (`host.name`) lives on ResourceAttributes — the metrics
// query-builder reaches it via the `resource.` prefix. Datapoint keys are the
// receiver's (`attr.state`, `attr.direction`, `attr.mountpoint`); the query engine
// also reads their semconv spellings (`cpu.mode`, `system.memory.state`, ...).
function hostWhere(hostName?: string): string {
	return hostName ? `resource.host.name = ${quoteWhereValue(hostName)}` : ""
}

function widgets(hostName?: string): WidgetDef[] {
	const where = hostWhere(hostName)
	const groupBy = ["resource.host.name"]
	return [
		{
			id: "cpu",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "host-cpu",
				name: "CPU Utilization",
				metricName: "system.cpu.utilization",
				metricType: "gauge",
				whereClause: combineWhere(where),
				groupBy: ["attr.state"],
			}),
			display: { title: "CPU by State", ...CHART_DISPLAY_AREA, unit: "percent" },
			layout: { x: 0, y: 0, w: 6, h: 6 },
		},
		{
			id: "memory",
			visualization: "chart",
			dataSource: metricsTimeseries({
				// A non-monotonic Sum, not a Gauge — `metricType` picks the warehouse table, so
				// `gauge` here read `metrics_gauge` and rendered an empty widget.
				id: "host-memory",
				name: "Memory",
				metricName: "system.memory.usage",
				metricType: "sum",
				aggregation: "avg",
				isMonotonic: false,
				whereClause: where,
				groupBy: ["attr.state"],
			}),
			display: { title: "Memory by State", ...CHART_DISPLAY_AREA, unit: "bytes" },
			layout: { x: 6, y: 0, w: 6, h: 6 },
		},
		{
			id: "disk-io",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "host-disk-io",
				name: "Disk I/O",
				metricName: "system.disk.io",
				metricType: "sum",
				aggregation: "rate",
				isMonotonic: true,
				whereClause: where,
				groupBy: ["attr.direction"],
			}),
			display: { title: "Disk I/O", ...CHART_DISPLAY_AREA, unit: "bytes" },
			layout: { x: 0, y: 6, w: 6, h: 6 },
		},
		{
			id: "network",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "host-network",
				name: "Network",
				metricName: "system.network.io",
				metricType: "sum",
				aggregation: "rate",
				isMonotonic: true,
				whereClause: where,
				groupBy: ["attr.direction"],
			}),
			display: { title: "Network I/O", ...CHART_DISPLAY_AREA, unit: "bytes" },
			layout: { x: 6, y: 6, w: 6, h: 6 },
		},
		{
			id: "load-average",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "host-load",
				name: "Load Average",
				metricName: "system.cpu.load_average.1m",
				metricType: "gauge",
				whereClause: where,
				groupBy,
			}),
			display: { title: "Load Average (1m)", ...CHART_DISPLAY_LINE, unit: "number" },
			layout: { x: 0, y: 12, w: 6, h: 6 },
		},
		{
			id: "filesystem",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "host-fs",
				name: "Filesystem",
				metricName: "system.filesystem.utilization",
				metricType: "gauge",
				// The hostmetrics receiver sets no state; collectors that split by state
				// would otherwise average used/free/reserved per mount.
				whereClause: combineWhere(where, `(attr.state = "used" OR attr.state !exists)`),
				// Averaged over hosts, one full disk among many disappears.
				groupBy: ["resource.host.name", "attr.mountpoint"],
			}),
			display: { title: "Filesystem Utilization", ...CHART_DISPLAY_LINE, unit: "percent" },
			layout: { x: 6, y: 12, w: 6, h: 6 },
		},
	]
}

export const hostMetricsTemplate: TemplateDefinition = {
	id: templateId("host-metrics"),
	name: "Host Metrics",
	description:
		"CPU, memory, disk I/O and network across your hosts, with load average and filesystem usage per host.",
	category: "infrastructure",
	tags: ["host", "infra"],
	requirement: {
		kind: "metrics",
		label: "OpenTelemetry hostmetricsreceiver",
		collector: "the OpenTelemetry hostmetricsreceiver",
		setupLabel: "the host metrics receiver",
		hint: "Run it on each host. CPU and filesystem utilization are off by default: enable system.cpu.utilization and system.filesystem.utilization.",
	},
	requiredMetricPrefixes: ["system."],
	parameters: [
		{
			key: paramKey("host_name"),
			label: "Host name",
			description: "Optional — scope to a single host.",
			required: false,
			placeholder: "web-01",
		},
	],
	build: (params) => {
		const hostName = paramValue(params, "host_name")
		return buildPortableDashboard({
			name: hostName ? `${hostName} — Host Metrics` : "Host Metrics",
			description: "Host metrics — CPU, memory, disk, network, load, and filesystem.",
			tags: ["host"],
			widgets: widgets(hostName),
		})
	},
}
