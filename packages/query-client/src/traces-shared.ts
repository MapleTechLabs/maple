// Browser-safe trace constants shared between the UI (performance hints) and the CH DSL queries.

import type { TracesMetric } from "@maple/domain/query-engine"

export type MetricNeed = "count" | "avg_duration" | "quantiles" | "error_rate" | "apdex"

export const METRIC_NEEDS: Record<TracesMetric, MetricNeed[]> = {
	count: ["count"],
	avg_duration: ["count", "avg_duration"],
	p50_duration: ["count", "quantiles"],
	p95_duration: ["count", "quantiles"],
	p99_duration: ["count", "quantiles"],
	error_rate: ["count", "error_rate"],
	apdex: ["count", "apdex"],
} satisfies Record<TracesMetric, MetricNeed[]>

// trace_list_mv column mappings (used by performance-hints UI)

export const TRACE_LIST_MV_ATTR_MAP: Record<string, string> = {
	"http.method": "HttpMethod",
	"http.request.method": "HttpMethod",
	"http.route": "HttpRoute",
	"url.path": "HttpRoute",
	"http.target": "HttpRoute",
	"http.status_code": "HttpStatusCode",
	"http.response.status_code": "HttpStatusCode",
} satisfies Record<string, string>

export const TRACE_LIST_MV_RESOURCE_MAP: Record<string, string> = {
	"deployment.environment": "DeploymentEnv",
	"deployment.environment.name": "DeploymentEnv",
} satisfies Record<string, string>
