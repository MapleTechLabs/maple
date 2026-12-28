import { quoteWhereValue } from "@maple/domain/where-clause"
import { Array as Arr } from "effect"
import {
	CHART_DISPLAY_AREA,
	CHART_DISPLAY_LINE,
	buildPortableDashboard,
	combineWhere,
	makeQueryBuilderTimeseriesDataSource,
	makeQueryDraft,
	metricsTimeseries,
	paramKey,
	paramValue,
	serviceWhereClause,
	templateId,
} from "@maple/dashboard-templates/helpers"
import type { TemplateDefinition, WidgetDef } from "@maple/dashboard-templates/types"

/** A formula adds its groups together, so each operation gets its own pair and its own line. */
const OPERATIONS = [
	{ operation: "read", time: "A", count: "B" },
	{ operation: "write", time: "C", count: "D" },
	{ operation: "command", time: "E", count: "F" },
]

const averageLatency = (where: string) => {
	const total = (name: string, operation: string, metricName: string) => ({
		...makeQueryDraft({
			id: `mongo-op-latency-${name}`,
			name,
			dataSource: "metrics",
			aggregation: "rate",
			isMonotonic: true,
			whereClause: combineWhere(where, `attr.operation = ${quoteWhereValue(operation)}`),
			metricName,
			metricType: "sum",
		}),
		hidden: true,
	})
	return makeQueryBuilderTimeseriesDataSource(
		Arr.flatMap(OPERATIONS, ({ operation, time, count }) => [
			total(time, operation, "mongodb.operation.latency.time"),
			total(count, operation, "mongodb.operation.latency.count"),
		]),
		Arr.map(OPERATIONS, ({ operation, time, count }) => ({
			id: `mongo-op-latency-${operation}`,
			name: operation,
			expression: `${time} / ${count}`,
			legend: operation,
		})),
	)
}

function widgets(serviceName?: string): WidgetDef[] {
	const where = serviceWhereClause(serviceName)
	const groupBy = ["attr.operation"]
	return [
		{
			id: "ops-by-type",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "mongo-ops",
				name: "Operations / sec",
				metricName: "mongodb.operation.count",
				metricType: "sum",
				aggregation: "rate",
				isMonotonic: true,
				whereClause: where,
				groupBy,
			}),
			display: { title: "Operations by Type", ...CHART_DISPLAY_AREA, unit: "number" },
			layout: { x: 0, y: 0, w: 6, h: 6 },
		},
		{
			// Non-monotonic Sum, not a Gauge — and it carries `active`, `available` and `current`
			// on the same metric, so without the split this charted their meaningless total.
			id: "active-connections",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "mongo-connections",
				name: "Connections",
				metricName: "mongodb.connection.count",
				metricType: "sum",
				aggregation: "avg",
				isMonotonic: false,
				whereClause: where,
				groupBy: ["attr.type"],
			}),
			display: { title: "Connections by Type", ...CHART_DISPLAY_LINE, unit: "number" },
			layout: { x: 6, y: 0, w: 6, h: 6 },
		},
		{
			id: "document-ops",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "mongo-doc-ops",
				name: "Document Ops",
				metricName: "mongodb.document.operation.count",
				metricType: "sum",
				aggregation: "rate",
				isMonotonic: true,
				whereClause: where,
				groupBy,
			}),
			display: { title: "Document Operations / sec", ...CHART_DISPLAY_AREA, unit: "number" },
			layout: { x: 0, y: 6, w: 6, h: 6 },
		},
		{
			id: "cache-hits",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "mongo-cache",
				name: "Cache Hits",
				metricName: "mongodb.cache.operations",
				metricType: "sum",
				aggregation: "rate",
				isMonotonic: true,
				whereClause: where,
				groupBy: ["attr.type"],
			}),
			display: { title: "Cache Hits/Misses", ...CHART_DISPLAY_AREA, unit: "number" },
			layout: { x: 6, y: 6, w: 6, h: 6 },
		},
		{
			// Was `mongodb.replication.lag`, which the mongodbreceiver has never emitted — the
			// widget could only ever render empty. Both latency metrics are running totals
			// (microseconds, operations), so the average is one rate over the other.
			id: "operation-latency",
			visualization: "chart",
			dataSource: averageLatency(where),
			display: { title: "Operation Latency by Type", ...CHART_DISPLAY_LINE, unit: "duration_us" },
			layout: { x: 0, y: 12, w: 12, h: 6 },
		},
	]
}

export const mongodbTemplate: TemplateDefinition = {
	id: templateId("mongodb-overview"),
	name: "MongoDB Overview",
	description: "Operations by type, connections, document ops, cache hits, and operation latency.",
	category: "database",
	tags: ["mongodb", "database"],
	requirement: {
		kind: "metrics",
		label: "OpenTelemetry mongodbreceiver",
		collector: "the OpenTelemetry mongodbreceiver",
		setupLabel: "the MongoDB receiver",
		hint: "Point it at your MongoDB deployments. Operation latency needs Collector 0.164.0 or later and is off by default: enable mongodb.operation.latency.time and mongodb.operation.latency.count.",
	},
	requiredMetricPrefixes: ["mongodb."],
	parameters: [
		{
			key: paramKey("service_name"),
			label: "Service name",
			description: "Optional — scope to a specific MongoDB instance.",
			required: false,
			placeholder: "mongodb-primary",
		},
	],
	build: (params) => {
		const serviceName = paramValue(params, "service_name")
		return buildPortableDashboard({
			name: serviceName ? `${serviceName} — MongoDB` : "MongoDB Overview",
			description:
				"MongoDB health — ops, connections, document throughput, cache, and operation latency.",
			tags: ["mongodb"],
			widgets: widgets(serviceName),
		})
	},
}
