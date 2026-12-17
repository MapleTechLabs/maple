import { quoteWhereValue } from "@maple/domain/where-clause"
import {
	CHART_DISPLAY_AREA,
	CHART_DISPLAY_BAR,
	CHART_DISPLAY_LINE,
	buildPortableDashboard,
	combineWhere,
	metricsTimeseries,
	paramKey,
	paramValue,
	templateId,
} from "@maple/backend/dashboard-templates/helpers"
import type { TemplateDefinition, WidgetDef } from "@maple/backend/dashboard-templates/types"

function widgets(namespace?: string): WidgetDef[] {
	// Pod/namespace identity lives on ResourceAttributes — the metrics
	// query-builder reaches it via the `resource.` prefix.
	const where = combineWhere(namespace ? `resource.k8s.namespace.name = ${quoteWhereValue(namespace)}` : "")
	const groupBy = ["resource.k8s.pod.name"]
	return [
		{
			id: "pod-cpu",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "k8s-pod-cpu",
				name: "Pod CPU",
				metricName: "k8s.pod.cpu.usage",
				metricType: "gauge",
				whereClause: where,
				groupBy,
			}),
			display: { title: "Pod CPU Usage (cores)", ...CHART_DISPLAY_LINE, unit: "number" },
			layout: { x: 0, y: 0, w: 6, h: 6 },
		},
		{
			id: "pod-memory",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "k8s-pod-memory",
				name: "Pod Memory",
				metricName: "k8s.pod.memory.usage",
				metricType: "gauge",
				whereClause: where,
				groupBy,
			}),
			display: { title: "Pod Memory Usage", ...CHART_DISPLAY_LINE, unit: "bytes" },
			layout: { x: 6, y: 0, w: 6, h: 6 },
		},
		{
			id: "container-restarts",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "k8s-restarts",
				name: "Restarts",
				metricName: "k8s.container.restarts",
				metricType: "gauge",
				whereClause: where,
				groupBy,
			}),
			display: { title: "Container Restarts", ...CHART_DISPLAY_BAR, unit: "number" },
			layout: { x: 0, y: 6, w: 6, h: 6 },
		},
		{
			id: "network-io",
			visualization: "chart",
			dataSource: metricsTimeseries({
				id: "k8s-pod-network",
				name: "Network I/O",
				metricName: "k8s.pod.network.io",
				metricType: "sum",
				aggregation: "rate",
				isMonotonic: true,
				whereClause: where,
				groupBy: ["attr.direction"],
			}),
			display: { title: "Pod Network I/O", ...CHART_DISPLAY_AREA, unit: "bytes" },
			layout: { x: 6, y: 6, w: 6, h: 6 },
		},
	]
}

export const kubernetesPodTemplate: TemplateDefinition = {
	id: templateId("kubernetes-pod"),
	name: "Kubernetes Pods",
	description: "Per-pod CPU, memory, container restarts, and network I/O.",
	category: "infrastructure",
	tags: ["kubernetes", "k8s", "pods"],
	requirement: {
		kind: "metrics",
		label: "OpenTelemetry kubeletstatsreceiver and k8sclusterreceiver",
		collector: "the OpenTelemetry kubeletstats and k8scluster receivers",
		setupLabel: "the kubeletstats receiver",
		hint: "Run both against your cluster and every widget fills in on its own.",
	},
	requiredMetricPrefixes: ["k8s.pod."],
	parameters: [
		{
			key: paramKey("namespace"),
			label: "Namespace",
			description: "Optional — scope to a single namespace.",
			required: false,
			placeholder: "default",
		},
	],
	build: (params) => {
		const namespace = paramValue(params, "namespace")
		return buildPortableDashboard({
			name: namespace ? `${namespace} — Pods` : "Kubernetes Pods",
			description: "Per-pod resource usage — CPU, memory, restarts, and network.",
			tags: ["kubernetes", "pods"],
			widgets: widgets(namespace),
		})
	},
}
