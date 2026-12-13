/** The services list's fixture data: rows, series, facets, health inputs and commits, for its tests and lab. */
import type { V2AnomalyServiceCount } from "@maple/domain/http/v2"
import { Number as Num, Array as Arr, Record as Rec, String as Str } from "effect"
import type { HealthIncident } from "../../kit/service-health"
import type { CommitSummary, LatencyBaseline, ServiceRow, ServicesFacets, Sparklines } from "./list-data"

/** The fixture clock (2026-10-01 12:00 UTC) and the window a URL without its own range resolves to. */
export const SERVICES_NOW = Date.UTC(2026, 9, 1, 12)
export const SERVICES_WINDOW = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" }

export const SHA_EXPRESS = Str.repeat(40)("b")
export const SHA_RETRY = Str.repeat(40)("a")
export const SHA_UNRESOLVED = Str.repeat(40)("c")

export const serviceRow = (
	serviceName: string,
	environment = "production",
	serviceNamespace = "",
	overrides: Partial<ServiceRow> = {},
): ServiceRow => ({
	serviceName,
	serviceNamespace,
	environment,
	commits: [],
	p50LatencyMs: 10,
	p95LatencyMs: 20,
	p99LatencyMs: 30,
	errorRate: 0,
	throughput: 1,
	tracedThroughput: 1,
	hasSampling: false,
	samplingWeight: 1,
	spanCount: 100,
	...overrides,
})

const commit = (
	commitSha: string,
	percentage: number,
	firstSeen: string,
	spanCount = 1000,
	errorCount = 0,
) => ({
	commitSha,
	spanCount,
	percentage,
	errorCount,
	firstSeen,
})

/** Two environments, no namespaces. */
export const PLAIN_ROWS: ReadonlyArray<ServiceRow> = [
	serviceRow("checkout"),
	serviceRow("cart", "staging", "", { errorRate: 0.02, p95LatencyMs: 240 }),
]

/** Namespaced rows with every cell variant: deploys, a rollout, errors since, sampling, an unnamed service. */
export const RICH_ROWS: ReadonlyArray<ServiceRow> = [
	serviceRow("checkout-api", "production", "shop", {
		p95LatencyMs: 180,
		errorRate: 0.031,
		throughput: 42.5,
		commits: [commit(SHA_EXPRESS, 100, "2026-10-01 08:00:00")],
	}),
	serviceRow("cart-api", "production", "shop", {
		hasSampling: true,
		samplingWeight: 10,
		throughput: 120,
		tracedThroughput: 12,
		commits: [
			commit(SHA_RETRY, 70, "2026-10-01 06:00:00", 700),
			commit(SHA_EXPRESS, 30, "2026-10-01 09:00:00", 300),
		],
	}),
	serviceRow("search-api", "staging", "shop", {
		p95LatencyMs: 400,
		commits: [
			commit(SHA_RETRY, 50, "2026-09-30 20:00:00", 1000, 1),
			commit(SHA_UNRESOLVED, 50, "2026-10-01 10:00:00", 1000, 80),
		],
	}),
	serviceRow("billing-worker", "production", "", {
		commits: [commit("v1.4.2", 100, "2026-10-01 04:00:00")],
	}),
	serviceRow("unknown_service:node", "development", ""),
]

const BUCKETS = Arr.map(
	Arr.range(0, 5),
	(hour) => `2026-10-01 ${Str.padStart(2, "0")(String(Num.multiply(hour, 2)))}:00:00`,
)

/** One series per service, zero error rate except where the row has errors. */
export const sparklinesFor = (rows: ReadonlyArray<ServiceRow>): Sparklines =>
	Rec.fromEntries(
		Arr.map(rows, (row, index) => [
			row.serviceName,
			{
				buckets: BUCKETS,
				throughput: Arr.map(BUCKETS, (_, point) =>
					Num.multiply(Num.multiply(Num.increment(index), Num.increment(point)), 0.5),
				),
				errorRate: Arr.map(BUCKETS, (_, point) =>
					row.errorRate > 0 && point === 3 ? Num.multiply(row.errorRate, 2) : 0,
				),
			},
		]),
	)

export const PLAIN_FACETS: ServicesFacets = {
	environments: [
		{ name: "production", count: 10 },
		{ name: "staging", count: 4 },
	],
	namespaces: [],
	commitShas: [],
}

export const RICH_FACETS: ServicesFacets = {
	environments: [
		{ name: "production", count: 30 },
		{ name: "staging", count: 10 },
		{ name: "development", count: 2 },
	],
	namespaces: [{ name: "shop", count: 3 }],
	commitShas: [
		{ name: SHA_UNRESOLVED, count: 900 },
		{ name: SHA_RETRY, count: 500 },
		{ name: SHA_EXPRESS, count: 100 },
		{ name: "v1.4.2", count: 50 },
	],
}

export const COMMIT_SUMMARIES = {
	[SHA_RETRY]: {
		provider: "github",
		subject: "fix: retry checkout",
		committedAt: Date.UTC(2026, 8, 30, 19),
	},
	[SHA_EXPRESS]: {
		provider: "github",
		subject: "feat: express pay",
		committedAt: Date.UTC(2026, 9, 1, 7),
	},
} satisfies Readonly<Record<string, CommitSummary>>

/** An open critical alert on checkout-api: it reads unhealthy. */
export const INCIDENTS: ReadonlyArray<HealthIncident> = [
	{
		ruleId: "0199a001-0000-7000-8000-000000000001",
		ruleName: "Checkout errors",
		status: "open",
		groupKey: "checkout-api",
		severity: "critical",
		signalType: "error_rate",
	},
]

/** A latency anomaly on search-api in staging: it reads degraded. */
export const ANOMALIES: ReadonlyArray<V2AnomalyServiceCount> = [
	{
		object: "anomaly_service_count",
		service_name: "search-api",
		deployment_env: "staging",
		signal_type: "latency_p95",
		severity: "warning",
		incident_count: 1,
		last_triggered_at: "2026-10-01T11:40:00.000Z",
	},
]

/** search-api's p95 was 200 ms over the last week: +100% now. */
export const BASELINES: ReadonlyArray<LatencyBaseline> = [
	{
		serviceName: "search-api",
		serviceNamespace: "shop",
		environment: "staging",
		baselineP95LatencyMs: 200,
		baselineSpanCount: 5000,
	},
	{
		serviceName: "checkout-api",
		serviceNamespace: "shop",
		environment: "production",
		baselineP95LatencyMs: 140,
		baselineSpanCount: 5000,
	},
]
