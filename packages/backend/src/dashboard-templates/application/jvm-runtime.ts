import {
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

// Names and instruments are sourced in `@maple/domain/runtime-metrics`. Each widget reads the
// current `jvm.*` name and the `process.runtime.jvm.*` name Java agent 1.x sends for it.
//
// Every level here except CPU is an UpDownCounter: a non-monotonic Sum, read from the sum table.
// Each series is averaged over the bucket and the series are then added. Summing the samples
// instead reads N times high once a bucket holds N export intervals.
const level = (metricName: string, whereClause: string): MetricCandidate => ({
	metricName,
	metricType: "sum",
	isMonotonic: false,
	spaceAggregation: "sum",
	whereClause,
})

function widgets(serviceName?: string): WidgetDef[] {
	const where = serviceWhereClause(serviceName)
	// Memory is reported per pool and per type (heap, non_heap): keep heap, add its pools.
	const heap = combineWhere(where, `attr.jvm.memory.type = "heap"`)
	const heapOlder = combineWhere(where, `attr.type = "heap"`)
	const groupBy = ["service.name", "resource.service.instance.id"]
	return [
		{
			id: "heap-used",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "jvm-heap-used",
				groupBy,
				candidates: [
					level("jvm.memory.used", heap),
					level("process.runtime.jvm.memory.usage", heapOlder),
				],
			}),
			display: { title: "JVM Heap Used", ...CHART_DISPLAY_LINE, unit: "bytes" },
			layout: { x: 0, y: 0, w: 6, h: 6 },
		},
		{
			id: "heap-committed",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "jvm-heap-committed",
				groupBy,
				candidates: [
					level("jvm.memory.committed", heap),
					level("process.runtime.jvm.memory.committed", heapOlder),
				],
			}),
			display: { title: "JVM Heap Committed", ...CHART_DISPLAY_LINE, unit: "bytes" },
			layout: { x: 6, y: 0, w: 6, h: 6 },
		},
		{
			// The worst pause per bucket: max over the histogram's Max column.
			id: "gc-pause",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "jvm-gc-duration",
				groupBy,
				candidates: [
					{
						metricName: "jvm.gc.duration",
						metricType: "histogram",
						aggregation: "max",
						whereClause: where,
					},
					{
						metricName: "process.runtime.jvm.gc.duration",
						metricType: "histogram",
						aggregation: "max",
						whereClause: where,
					},
				],
			}),
			display: { title: "GC Pause Time (Max)", ...CHART_DISPLAY_LINE, unit: "duration_s" },
			layout: { x: 0, y: 6, w: 6, h: 6 },
		},
		{
			id: "thread-count",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "jvm-thread-count",
				groupBy,
				candidates: [
					level("jvm.thread.count", where),
					level("process.runtime.jvm.threads.count", where),
				],
			}),
			display: { title: "Threads", ...CHART_DISPLAY_LINE, unit: "number" },
			layout: { x: 6, y: 6, w: 6, h: 6 },
		},
		{
			id: "classes-loaded",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "jvm-classes-loaded",
				groupBy,
				candidates: [
					level("jvm.class.count", where),
					level("process.runtime.jvm.classes.current_loaded", where),
				],
			}),
			display: { title: "Classes Loaded", ...CHART_DISPLAY_LINE, unit: "number" },
			layout: { x: 0, y: 12, w: 6, h: 6 },
		},
		{
			id: "cpu-utilization",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "jvm-cpu-utilization",
				groupBy,
				candidates: [
					{ metricName: "jvm.cpu.recent_utilization", metricType: "gauge", whereClause: where },
					{
						metricName: "process.runtime.jvm.cpu.utilization",
						metricType: "gauge",
						whereClause: where,
					},
				],
			}),
			display: { title: "Process CPU Utilization", ...CHART_DISPLAY_LINE, unit: "percent" },
			layout: { x: 6, y: 12, w: 6, h: 6 },
		},
	]
}

export const jvmRuntimeTemplate: TemplateDefinition = {
	id: templateId(RUNTIMES.jvm.templateId),
	name: "JVM Runtime",
	description: "Heap, garbage collection pauses, threads, loaded classes and CPU for JVM services.",
	category: "application",
	tags: ["jvm", "runtime"],
	requirement: {
		kind: "metrics",
		missing: "no runtime metrics",
		label: "OpenTelemetry JVM instrumentation",
		collector: "the OpenTelemetry Java agent",
		setupLabel: "the Java agent",
		hint: "Attach it to your JVM and every widget fills in on its own.",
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
			name: serviceName ? `${serviceName}: JVM Runtime` : "JVM Runtime",
			description: "JVM runtime metrics: heap, garbage collection, threads, classes and CPU.",
			tags: ["jvm"],
			widgets: widgets(serviceName),
		})
	},
}
