/** Service map rows for the Local service map's tests and baselines. */
import * as Num from "effect/Number"
import type { LocalServiceMapData } from "./data"

const edge = (sourceService: string, targetService: string, callCount = 30, errorCount = 0) => ({
	sourceService,
	targetService,
	callCount,
	estimatedCallCount: callCount,
	errorCount,
	errorRate: callCount > 0 ? Num.divideUnsafe(errorCount, callCount) : 0,
	avgDurationMs: 12,
	maxDurationMs: 40,
	hasSampling: false,
	samplingWeight: 1,
})

const overview = (serviceName: string, throughput: number) => ({
	serviceName,
	serviceNamespace: "",
	environment: "production",
	commits: [],
	p50LatencyMs: 8,
	p95LatencyMs: 40,
	p99LatencyMs: 120,
	errorRate: 0.01,
	throughput,
	tracedThroughput: throughput,
	hasSampling: false,
	samplingWeight: 1,
	spanCount: Num.round(Num.multiply(throughput, 3600), 0),
})

const empty = {
	edges: [],
	dbEdges: [],
	overviews: [],
	platforms: new Map(),
	runtimes: new Map(),
	identities: new Map(),
} satisfies LocalServiceMapData

export const FIXTURE_MAP: LocalServiceMapData = {
	...empty,
	edges: [edge("storefront", "checkout-api", 120, 2), edge("checkout-api", "payments", 40)],
	dbEdges: [
		{
			sourceService: "checkout-api",
			dbSystem: "postgresql",
			dbNamespace: "orders",
			callCount: 80,
			estimatedCallCount: 80,
			errorCount: 1,
			errorRate: Num.divideUnsafe(1, 80),
			avgDurationMs: 3,
			maxDurationMs: 30,
			p95DurationMs: 9,
			hasSampling: false,
			samplingWeight: 1,
		},
	],
	overviews: [overview("storefront", 2), overview("checkout-api", 1.5), overview("payments", 0.4)],
	platforms: new Map([["storefront", "web" as const]]),
	runtimes: new Map([["checkout-api", "bun"]]),
}

/** Services, but none called another. */
export const FIXTURE_EDGELESS: LocalServiceMapData = {
	...empty,
	overviews: [overview("storefront", 2), overview("worker", 0.1)],
}

export const FIXTURE_EMPTY: LocalServiceMapData = empty
