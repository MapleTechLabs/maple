/** A service catalog for the Local services pages' tests and baselines. */
import type { ServiceCatalogEntry } from "../../../page/services/model"

const entry = (serviceName: string, extra: Partial<ServiceCatalogEntry> = {}): ServiceCatalogEntry => ({
	serviceName,
	serviceNamespaces: [],
	deploymentEnvironments: ["production"],
	spanCount: 12_400,
	errorCount: 0,
	errorRate: 0,
	p50LatencyMs: 12.4,
	p95LatencyMs: 88,
	p99LatencyMs: 240,
	logCount: 3_200,
	...extra,
})

export const FIXTURE_CATALOG: ReadonlyArray<ServiceCatalogEntry> = [
	entry("checkout", {
		serviceNamespaces: ["shop"],
		errorCount: 124,
		errorRate: 0.01,
		p95LatencyMs: 1_480,
	}),
	entry("payments", {
		serviceNamespaces: ["shop", "billing"],
		deploymentEnvironments: ["production", "staging"],
	}),
	entry("web", { deploymentEnvironments: ["staging"], logCount: 0, p50LatencyMs: 0.4 }),
]
