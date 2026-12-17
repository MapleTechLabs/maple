import {
	CHART_DISPLAY_AREA,
	CHART_DISPLAY_BAR,
	CHART_DISPLAY_LINE,
	buildPortableDashboard,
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

// Names and instruments are sourced in `@maple/domain/runtime-metrics`. .NET 9 and later send
// `dotnet.*` from the built-in System.Runtime meter; OpenTelemetry.Instrumentation.Runtime sends
// `process.runtime.dotnet.*` on earlier runtimes. A widget reads both where the two share a unit.
const level = (metricName: string, whereClause: string): MetricCandidate => ({
	metricName,
	metricType: "sum",
	isMonotonic: false,
	spaceAggregation: "sum",
	whereClause,
})
const counter = (
	aggregation: "rate" | "increase",
	metricName: string,
	whereClause: string,
): MetricCandidate => ({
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
			// One series per heap generation, as of the last collection: add them.
			id: "gc-heap-size",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "dotnet-gc-heap-size",
				groupBy,
				candidates: [
					level("dotnet.gc.last_collection.heap.size", whereClause),
					level("process.runtime.dotnet.gc.heap.size", whereClause),
				],
			}),
			display: { title: "GC Heap Size", ...CHART_DISPLAY_LINE, unit: "bytes" },
			layout: { x: 0, y: 0, w: 6, h: 6 },
		},
		{
			id: "gc-committed-memory",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "dotnet-gc-committed",
				groupBy,
				candidates: [
					level("dotnet.gc.last_collection.memory.committed_size", whereClause),
					level("process.runtime.dotnet.gc.committed_memory.size", whereClause),
				],
			}),
			display: { title: "GC Committed Memory", ...CHART_DISPLAY_LINE, unit: "bytes" },
			layout: { x: 6, y: 0, w: 6, h: 6 },
		},
		{
			id: "gc-collections",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "dotnet-gc-collections",
				groupBy,
				candidates: [
					counter("increase", "dotnet.gc.collections", whereClause),
					counter("increase", "process.runtime.dotnet.gc.collections.count", whereClause),
				],
			}),
			display: { title: "GC Collections", ...CHART_DISPLAY_BAR, unit: "number" },
			layout: { x: 0, y: 6, w: 6, h: 6 },
		},
		{
			// Seconds paused per second: the share of time spent in collection. The older counter is in
			// nanoseconds and is left to the service page, which can scale it.
			id: "gc-pause-share",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "dotnet-gc-pause-time",
				groupBy,
				candidates: [counter("rate", "dotnet.gc.pause.time", whereClause)],
			}),
			display: { title: "Time Paused in GC", ...CHART_DISPLAY_LINE, unit: "percent" },
			layout: { x: 6, y: 6, w: 6, h: 6 },
		},
		{
			id: "allocation-rate",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "dotnet-gc-allocated",
				groupBy,
				candidates: [
					counter("rate", "dotnet.gc.heap.total_allocated", whereClause),
					counter("rate", "process.runtime.dotnet.gc.allocations.size", whereClause),
				],
			}),
			display: { title: "Heap Allocated (per second)", ...CHART_DISPLAY_AREA, unit: "bytes" },
			layout: { x: 0, y: 12, w: 6, h: 6 },
		},
		{
			id: "exceptions",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "dotnet-exceptions",
				groupBy,
				candidates: [
					counter("increase", "dotnet.exceptions", whereClause),
					counter("increase", "process.runtime.dotnet.exceptions.count", whereClause),
				],
			}),
			display: { title: "Exceptions Thrown", ...CHART_DISPLAY_BAR, unit: "number" },
			layout: { x: 6, y: 12, w: 6, h: 6 },
		},
		{
			id: "thread-pool-threads",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "dotnet-thread-pool-threads",
				groupBy,
				candidates: [
					level("dotnet.thread_pool.thread.count", whereClause),
					level("process.runtime.dotnet.thread_pool.threads.count", whereClause),
				],
			}),
			display: { title: "Thread Pool Threads", ...CHART_DISPLAY_LINE, unit: "number" },
			layout: { x: 0, y: 18, w: 6, h: 6 },
		},
		{
			// Work items waiting for a thread: a queue that stays above zero is thread pool starvation.
			id: "thread-pool-queue",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "dotnet-thread-pool-queue",
				groupBy,
				candidates: [
					level("dotnet.thread_pool.queue.length", whereClause),
					level("process.runtime.dotnet.thread_pool.queue.length", whereClause),
				],
			}),
			display: { title: "Thread Pool Queue Length", ...CHART_DISPLAY_LINE, unit: "number" },
			layout: { x: 6, y: 18, w: 6, h: 6 },
		},
	]
}

export const dotnetRuntimeTemplate: TemplateDefinition = {
	id: templateId(RUNTIMES.dotnet.templateId),
	name: ".NET Runtime",
	description: "GC heap, collections and pause time, allocation rate, exceptions and the thread pool.",
	category: "application",
	tags: ["dotnet", "runtime"],
	requirement: {
		kind: "metrics",
		missing: "no runtime metrics",
		label: "OpenTelemetry .NET runtime instrumentation",
		collector: "OpenTelemetry.Instrumentation.Runtime",
		setupLabel: "the .NET runtime instrumentation",
		hint: "Call AddRuntimeInstrumentation() on the meter provider and every widget fills in on its own.",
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
			name: serviceName ? `${serviceName}: .NET Runtime` : ".NET Runtime",
			description: ".NET runtime metrics: GC heap, collections, allocation and the thread pool.",
			tags: ["dotnet"],
			widgets: widgets(serviceName),
		})
	},
}
