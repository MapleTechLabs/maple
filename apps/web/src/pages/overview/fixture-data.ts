/** The overview's fixture answers, shared by its parity baselines, Story tests and lab entry. */
import { parseWarehouseDateTime } from "@maple/query-client"
import type { V2AnomalyServiceCount } from "@maple/domain/http/v2"
import type { FixedMetricRow } from "@maple/views/charts/chart-spec"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { Number as Num, Array as Arr } from "effect"
import type { HealthIncident } from "../../kit/service-health"
import type { HealthSnapshot, OverviewFacets, OverviewPoint, RefinementPoint, Usage } from "./data"

export const OVERVIEW_NOW = parseWarehouseDateTime("2026-10-01 12:00:00")
export const OVERVIEW_TIME_ZONE = "UTC"

export const FACETS: OverviewFacets = {
	environments: ["production", "staging"],
	services: ["checkout-api", "search-api", "billing-worker"],
}

export const SNAPSHOT: ReadonlyArray<HealthSnapshot> = [
	{
		serviceName: "checkout-api",
		environment: "production",
		errorRate: 0.041,
		p95LatencyMs: 820,
		throughput: 42.5,
	},
	{
		serviceName: "search-api",
		environment: "production",
		errorRate: 0.004,
		p95LatencyMs: 140,
		throughput: 120,
	},
	{
		serviceName: "billing-worker",
		environment: "production",
		errorRate: 0,
		p95LatencyMs: 35,
		throughput: 3.2,
	},
]

export const ANOMALIES: ReadonlyArray<V2AnomalyServiceCount> = [
	{
		object: "anomaly_service_count",
		service_name: "search-api",
		deployment_env: "production",
		signal_type: "latency_p95",
		severity: "warning",
		incident_count: 1,
		last_triggered_at: "2026-10-01T11:40:00.000Z",
	},
]

export const CHECKOUT_RULE = "0199a001-0000-7000-8000-000000000001"
export const SEARCH_RULE = "0199a001-0000-7000-8000-000000000002"
export const LATENCY_RULE = "0199a001-0000-7000-8000-000000000003"
export const ANOMALY_RULE = "0199a001-0000-7000-8000-000000000004"
export const RULE_IDS = [CHECKOUT_RULE, SEARCH_RULE, LATENCY_RULE, ANOMALY_RULE]

export const incident = (
	fields: Partial<HealthIncident> & Pick<HealthIncident, "ruleId" | "ruleName">,
): HealthIncident => ({
	status: "open",
	groupKey: "checkout-api",
	severity: "critical",
	signalType: "error_rate",
	...fields,
})

export const FIRING: ReadonlyArray<HealthIncident> = [
	incident({ ruleId: CHECKOUT_RULE, ruleName: "Checkout errors" }),
]

export const MANY_FIRING: ReadonlyArray<HealthIncident> = [
	incident({
		ruleId: SEARCH_RULE,
		ruleName: "Search error rate",
		severity: "warning",
		groupKey: "search-api",
	}),
	incident({
		ruleId: LATENCY_RULE,
		ruleName: "API latency",
		severity: "warning",
		groupKey: "search-api",
		signalType: "p95_latency",
	}),
	incident({
		ruleId: LATENCY_RULE,
		ruleName: "API latency",
		severity: "warning",
		groupKey: "checkout-api",
		signalType: "p95_latency",
	}),
	incident({ ruleId: CHECKOUT_RULE, ruleName: "Checkout errors", severity: "warning" }),
	incident({
		ruleId: ANOMALY_RULE,
		ruleName: "Latency anomaly",
		severity: "warning",
		signalType: "anomaly",
	}),
]

export const ANOMALY_ONLY: ReadonlyArray<HealthIncident> = [
	incident({
		ruleId: ANOMALY_RULE,
		ruleName: "Latency anomaly",
		severity: "warning",
		signalType: "anomaly",
	}),
]

export const USAGE: Usage = {
	totals: { logs: 1_204_311, traces: 382_904, metrics: 96_120 },
	previous: { logs: 1_000_000, traces: 401_000, metrics: 96_120 },
}

const BUCKETS = ["2026-10-01 09:00:00", "2026-10-01 10:00:00", "2026-10-01 11:00:00"]

export const overviewPoint = (bucket: string, index: number, hasSampling = false): OverviewPoint => ({
	bucket,
	throughput: Num.sum(100, Num.multiply(index, 20)),
	tracedThroughput: Num.sum(100, Num.multiply(index, 20)),
	hasSampling,
	samplingWeight: hasSampling ? 4 : 1,
	errorRate: Num.multiply(0.01, Num.increment(index)),
	p50LatencyMs: Num.sum(20, index),
	p95LatencyMs: Num.sum(80, Num.multiply(index, 5)),
	p99LatencyMs: Num.sum(120, Num.multiply(index, 10)),
	apdexScore: 0.95,
	totalCount: Num.sum(100, Num.multiply(index, 20)),
	partial: false,
})

export const SERIES: ReadonlyArray<OverviewPoint> = Arr.map(BUCKETS, (bucket, index) =>
	overviewPoint(bucket, index),
)
export const SAMPLED_SERIES: ReadonlyArray<OverviewPoint> = Arr.map(BUCKETS, (bucket, index) =>
	overviewPoint(bucket, index, true),
)
export const REFINEMENT: ReadonlyArray<RefinementPoint> = Arr.map(BUCKETS, (bucket, index) => ({
	bucket,
	throughput: Num.sum(400, Num.multiply(index, 80)),
}))

export const LOG_SERIES: ReadonlyArray<FixedMetricRow> = Arr.map(BUCKETS, (bucket, index) => ({
	bucket,
	throughput: Num.sum(2000, Num.multiply(index, 300)),
}))

export const PRESENT: SignalPresences = {
	traces: { status: "present", lastSeenMs: Num.subtract(OVERVIEW_NOW, 60_000) },
	logs: { status: "present", lastSeenMs: Num.subtract(OVERVIEW_NOW, 60_000) },
}

export const ABSENT: SignalPresences = {
	traces: { status: "absent", lastSeenMs: null },
	logs: { status: "absent", lastSeenMs: null },
}

/** The setup card's ingest keys. */
export const SETUP_KEYS = { publicKey: "maple_pk_lab_public_0123", privateKey: "maple_sk_lab_private_4567" }
