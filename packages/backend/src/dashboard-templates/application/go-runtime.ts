import {
	CHART_DISPLAY_AREA,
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
import type { MetricCandidate } from "@maple/backend/dashboard-templates/helpers"
import { RUNTIMES } from "@maple/domain/runtime-metrics"
import type { TemplateDefinition, WidgetDef } from "@maple/backend/dashboard-templates/types"

// Names and instruments are sourced in `@maple/domain/runtime-metrics`. The contrib runtime
// instrumentation sends `go.*`; until 0.62.0 it sent `process.runtime.go.*` by default, and a
// widget reads both where the two share a unit. The older pause histogram is in nanoseconds
// and is left to the service page, which can scale it.
const level = (metricName: string, whereClause: string): MetricCandidate => ({
	metricName,
	metricType: "sum",
	isMonotonic: false,
	spaceAggregation: "sum",
	whereClause,
})
const increase = (metricName: string, whereClause: string): MetricCandidate => ({
	metricName,
	metricType: "sum",
	isMonotonic: true,
	aggregation: "increase",
	whereClause,
})

function widgets(serviceName?: string): WidgetDef[] {
	const whereClause = serviceWhereClause(serviceName)
	const groupBy = ["service.name", "resource.service.instance.id"]
	return [
		{
			// `go.memory.used` is one series per memory type (stack, other): add them. The older
			// name is the heap alone.
			id: "memory-used",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "go-memory-used",
				groupBy,
				candidates: [
					level("go.memory.used", whereClause),
					level("process.runtime.go.mem.heap_alloc", whereClause),
				],
			}),
			display: { title: "Memory Used", ...CHART_DISPLAY_LINE, unit: "bytes" },
			layout: { x: 0, y: 0, w: 6, h: 6 },
		},
		{
			id: "goroutines",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "go-goroutines",
				groupBy,
				candidates: [
					level("go.goroutine.count", whereClause),
					level("process.runtime.go.goroutines", whereClause),
				],
			}),
			display: { title: "Goroutines", ...CHART_DISPLAY_LINE, unit: "number" },
			layout: { x: 6, y: 0, w: 6, h: 6 },
		},
		{
			id: "allocation-rate",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "go-memory-allocated",
				name: "Allocated",
				metricName: "go.memory.allocated",
				metricType: "sum",
				aggregation: "rate",
				isMonotonic: true,
				whereClause,
				groupBy,
			}),
			display: { title: "Heap Allocated (per second)", ...CHART_DISPLAY_AREA, unit: "bytes" },
			layout: { x: 0, y: 6, w: 6, h: 6 },
		},
		{
			// The heap size the collector aims for; memory used climbing to it starts a cycle.
			id: "gc-heap-goal",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "go-gc-goal",
				name: "GC Heap Goal",
				metricName: "go.memory.gc.goal",
				metricType: "sum",
				isMonotonic: false,
				whereClause,
				groupBy,
			}),
			display: { title: "GC Heap Goal", ...CHART_DISPLAY_LINE, unit: "bytes" },
			layout: { x: 6, y: 6, w: 6, h: 6 },
		},
		{
			id: "gc-cycles",
			visualization: "chart",
			dataSource: metricsTimeseriesAnyOf({
				id: "go-gc-cycles",
				groupBy,
				candidates: [
					increase("go.memory.gc.cycles", whereClause),
					increase("process.runtime.go.gc.count", whereClause),
				],
			}),
			display: { title: "GC Cycles", ...CHART_DISPLAY_BAR, unit: "number" },
			layout: { x: 0, y: 12, w: 6, h: 6 },
		},
		{
			// The runtime's histogram arrives as buckets with no max: the percentile is the
			// worst-case reading its data supports.
			id: "gc-pause",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "go-gc-pause",
				name: "GC Pause",
				metricName: "go.memory.gc.pause.duration",
				metricType: "histogram",
				aggregation: "p99",
				whereClause,
				groupBy,
			}),
			display: { title: "GC Pause Time (p99)", ...CHART_DISPLAY_LINE, unit: "duration_s" },
			layout: { x: 6, y: 12, w: 6, h: 6 },
		},
	]
}

export const goRuntimeTemplate: TemplateDefinition = {
	id: templateId(RUNTIMES.go.templateId),
	name: "Go Runtime",
	description: "Memory, goroutines, allocation rate and garbage collection for Go services.",
	category: "application",
	tags: ["go", "runtime"],
	requirement: {
		kind: "metrics",
		missing: "no runtime metrics",
		label: "OpenTelemetry Go runtime instrumentation",
		collector: "go.opentelemetry.io/contrib/instrumentation/runtime",
		setupLabel: "the Go runtime instrumentation",
		hint: "GC cycles and pause time are opt-in: list go.memory.gc.cycles and go.memory.gc.pause.duration in OTEL_GO_X_RUNTIME_METRICS_OPTIN. Pause time also needs the runtime producer on the metric reader: metric.WithProducer(runtime.NewProducer()).",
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
			name: serviceName ? `${serviceName}: Go Runtime` : "Go Runtime",
			description: "Go runtime metrics: memory, goroutines, allocation and garbage collection.",
			tags: ["go"],
			widgets: widgets(serviceName),
		})
	},
}
