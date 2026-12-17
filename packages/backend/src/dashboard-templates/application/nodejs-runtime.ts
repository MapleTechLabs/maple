import {
	CHART_DISPLAY_BAR,
	CHART_DISPLAY_LINE,
	buildPortableDashboard,
	metricsTimeseries,
	metricNamesRead,
	metricsTimeseriesAnyOf,
	paramKey,
	paramValue,
	serviceWhereClause,
	templateId,
} from "@maple/backend/dashboard-templates/helpers"
import { RUNTIMES } from "@maple/domain/runtime-metrics"
import type { TemplateDefinition, WidgetDef } from "@maple/backend/dashboard-templates/types"

// Names and instruments are sourced in `@maple/domain/runtime-metrics`. Current instrumentation
// (@opentelemetry/instrumentation-runtime-node) sends `nodejs.*` and `v8js.*`; where an older
// name has the same unit, the widget reads both and draws whichever the service sends.
function widgets(serviceName?: string): WidgetDef[] {
	const whereClause = serviceWhereClause(serviceName)
	const groupBy = ["service.name", "resource.service.instance.id"]
	return [
		{
			// The delay gauges are already reduced per export interval, so the worst of them is
			// the reading. The older lag gauges are in ms and ns and cannot share this axis.
			id: "event-loop-delay",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "node-eventloop-delay",
				name: "Event Loop Delay",
				metricName: "nodejs.eventloop.delay.max",
				metricType: "gauge",
				aggregation: "max",
				whereClause,
				groupBy,
			}),
			display: { title: "Event Loop Delay (Max)", ...CHART_DISPLAY_LINE, unit: "duration_s" },
			layout: { x: 0, y: 0, w: 6, h: 6 },
		},
		{
			// Renamed in instrumentation-runtime-node 0.9.0.
			id: "event-loop-utilization",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "node-eventloop-utilization",
				groupBy,
				candidates: [
					{ metricName: "nodejs.eventloop.utilization", metricType: "gauge", whereClause },
					{ metricName: "nodejs.event_loop.utilization", metricType: "gauge", whereClause },
				],
			}),
			display: { title: "Event Loop Utilization", ...CHART_DISPLAY_LINE, unit: "percent" },
			layout: { x: 6, y: 0, w: 6, h: 6 },
		},
		{
			// One series per V8 heap space: average each over the bucket, then add the spaces.
			id: "heap-used",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "node-heap-used",
				groupBy,
				candidates: [
					{
						metricName: "v8js.memory.heap.used",
						metricType: "gauge",
						spaceAggregation: "sum",
						whereClause,
					},
					{
						metricName: "process.runtime.nodejs.memory.heap.used",
						metricType: "gauge",
						spaceAggregation: "sum",
						whereClause,
					},
				],
			}),
			display: { title: "Heap Used", ...CHART_DISPLAY_LINE, unit: "bytes" },
			layout: { x: 0, y: 6, w: 6, h: 6 },
		},
		{
			id: "gc-pause",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "node-gc-duration",
				name: "GC Pause",
				metricName: "v8js.gc.duration",
				metricType: "histogram",
				aggregation: "max",
				whereClause,
				groupBy,
			}),
			display: { title: "GC Pause Time (Max)", ...CHART_DISPLAY_LINE, unit: "duration_s" },
			layout: { x: 6, y: 6, w: 6, h: 6 },
		},
		{
			// Collections per bucket: the histogram's observation count, or an older counter's increase.
			id: "gc-count",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "node-gc-count",
				groupBy,
				candidates: [
					{
						metricName: "v8js.gc.duration",
						metricType: "histogram",
						aggregation: "count",
						whereClause,
					},
					{
						metricName: "process.runtime.nodejs.memory.gc.count",
						metricType: "sum",
						aggregation: "increase",
						isMonotonic: true,
						whereClause,
					},
					{
						metricName: "process.runtime.nodejs.gc.count",
						metricType: "sum",
						aggregation: "increase",
						isMonotonic: true,
						whereClause,
					},
				],
			}),
			display: { title: "Garbage Collections", ...CHART_DISPLAY_BAR, unit: "number" },
			layout: { x: 0, y: 12, w: 6, h: 6 },
		},
		{
			// One series per resource type (timers, sockets, file handles): add them per instance.
			id: "active-resources",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "node-active-resources",
				groupBy,
				candidates: [
					{
						metricName: "v8js.resource.active",
						metricType: "gauge",
						spaceAggregation: "sum",
						whereClause,
					},
					{
						metricName: "process.runtime.nodejs.handles",
						metricType: "gauge",
						spaceAggregation: "sum",
						whereClause,
					},
				],
			}),
			display: { title: "Active Resources", ...CHART_DISPLAY_LINE, unit: "number" },
			layout: { x: 6, y: 12, w: 6, h: 6 },
		},
	]
}

export const nodejsRuntimeTemplate: TemplateDefinition = {
	id: templateId(RUNTIMES.nodejs.templateId),
	name: "Node.js Runtime",
	description: "Event loop delay and utilization, V8 heap, garbage collection and active resources.",
	category: "application",
	tags: ["nodejs", "runtime"],
	requirement: {
		kind: "metrics",
		missing: "no runtime metrics",
		label: "OpenTelemetry Node.js runtime instrumentation",
		collector: "@opentelemetry/instrumentation-runtime-node",
		setupLabel: "the Node.js runtime instrumentation",
		hint: "It is part of @opentelemetry/auto-instrumentations-node, and every widget fills in on its own.",
	},
	anyOfMetricPrefixes: metricNamesRead(widgets()),
	parameters: [
		{
			key: paramKey("service_name"),
			label: "Service name",
			description: "Optional: scope to a single service.",
			required: false,
			placeholder: "api-gateway",
		},
	],
	build: (params) => {
		const serviceName = paramValue(params, "service_name")
		return buildPortableDashboard({
			name: serviceName ? `${serviceName}: Node.js Runtime` : "Node.js Runtime",
			description: "Node.js runtime metrics: event loop, heap, garbage collection and resources.",
			tags: ["nodejs"],
			widgets: widgets(serviceName),
		})
	},
}
