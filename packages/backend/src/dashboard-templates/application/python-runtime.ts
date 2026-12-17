import {
	CHART_DISPLAY_BAR,
	CHART_DISPLAY_LINE,
	buildPortableDashboard,
	combineWhere,
	metricNamesRead,
	metricsTimeseriesAnyOf,
	paramKey,
	paramValue,
	serviceWhereClause,
	templateId,
} from "@maple/backend/dashboard-templates/helpers"
import type { MetricCandidate } from "@maple/backend/dashboard-templates/helpers"
import { RUNTIMES } from "@maple/domain/runtime-metrics"
import type { TemplateDefinition, WidgetDef } from "@maple/backend/dashboard-templates/types"

// Names and instruments are sourced in `@maple/domain/runtime-metrics`. The conventions list
// only the `cpython.gc.*` counters; memory, threads and CPU exist only under the instrumentation's
// own `process.runtime.cpython.*` names, so no widget here has a second name to read.
const level = (metricName: string, whereClause: string): MetricCandidate => ({
	metricName,
	metricType: "sum",
	isMonotonic: false,
	spaceAggregation: "sum",
	whereClause,
})
const counter = (aggregation: "increase", metricName: string, whereClause: string): MetricCandidate => ({
	metricName,
	metricType: "sum",
	isMonotonic: true,
	aggregation,
	whereClause,
})

function widgets(serviceName?: string): WidgetDef[] {
	const whereClause = serviceWhereClause(serviceName)
	const groupBy = ["service.name", "resource.service.instance.id"]
	return [
		{
			// Reported per type (rss, vms): keep resident memory.
			id: "memory-rss",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "python-memory-rss",
				groupBy,
				candidates: [
					level("process.runtime.cpython.memory", combineWhere(whereClause, `attr.type = "rss"`)),
				],
			}),
			display: { title: "Memory (RSS)", ...CHART_DISPLAY_LINE, unit: "bytes" },
			layout: { x: 0, y: 0, w: 6, h: 6 },
		},
		{
			// A share of one core, so a process busy on two cores reads 200%.
			id: "cpu-utilization",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "python-cpu-utilization",
				groupBy,
				candidates: [
					{
						metricName: "process.runtime.cpython.cpu.utilization",
						metricType: "gauge",
						whereClause,
					},
				],
			}),
			display: { title: "Process CPU Utilization", ...CHART_DISPLAY_LINE, unit: "percent" },
			layout: { x: 6, y: 0, w: 6, h: 6 },
		},
		{
			id: "threads",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "python-threads",
				groupBy,
				candidates: [level("process.runtime.cpython.thread_count", whereClause)],
			}),
			display: { title: "Threads", ...CHART_DISPLAY_LINE, unit: "number" },
			layout: { x: 0, y: 6, w: 6, h: 6 },
		},
		{
			id: "gc-collections",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "python-gc-collections",
				groupBy,
				candidates: [counter("increase", "cpython.gc.collections", whereClause)],
			}),
			display: { title: "GC Collections", ...CHART_DISPLAY_BAR, unit: "number" },
			layout: { x: 6, y: 6, w: 6, h: 6 },
		},
		{
			id: "gc-collected-objects",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "python-gc-collected",
				groupBy,
				candidates: [counter("increase", "cpython.gc.collected_objects", whereClause)],
			}),
			display: { title: "Objects Collected", ...CHART_DISPLAY_BAR, unit: "number" },
			layout: { x: 0, y: 12, w: 6, h: 6 },
		},
		{
			// Objects the collector found unreachable and could not free: above zero is a leak.
			id: "gc-uncollectable-objects",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "python-gc-uncollectable",
				groupBy,
				candidates: [counter("increase", "cpython.gc.uncollectable_objects", whereClause)],
			}),
			display: { title: "Uncollectable Objects", ...CHART_DISPLAY_BAR, unit: "number" },
			layout: { x: 6, y: 12, w: 6, h: 6 },
		},
	]
}

export const pythonRuntimeTemplate: TemplateDefinition = {
	id: templateId(RUNTIMES.python.templateId),
	name: "Python Runtime",
	description: "Memory, CPU, threads and garbage collection for CPython services.",
	category: "application",
	tags: ["python", "runtime"],
	requirement: {
		kind: "metrics",
		missing: "no runtime metrics",
		label: "OpenTelemetry Python system metrics instrumentation",
		collector: "opentelemetry-instrumentation-system-metrics",
		setupLabel: "the Python system metrics instrumentation",
		hint: "Install it beside the SDK and every widget fills in on its own.",
	},
	anyOfMetricPrefixes: metricNamesRead(widgets()),
	parameters: [
		{
			key: paramKey("service_name"),
			label: "Service name",
			description: "Optional: scope to a single service.",
			required: false,
			placeholder: "checkout-api",
		},
	],
	build: (params) => {
		const serviceName = paramValue(params, "service_name")
		return buildPortableDashboard({
			name: serviceName ? `${serviceName}: Python Runtime` : "Python Runtime",
			description: "CPython runtime metrics: memory, CPU, threads and garbage collection.",
			tags: ["python"],
			widgets: widgets(serviceName),
		})
	},
}
