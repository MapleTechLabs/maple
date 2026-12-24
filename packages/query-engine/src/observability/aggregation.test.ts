import { assert, describe, it } from "@effect/vitest"
import { aggregateServiceRows } from "./aggregation"

const row = (fields: Partial<Parameters<typeof aggregateServiceRows>[0][number]>) => ({
	serviceName: "ingest",
	serviceNamespace: "",
	environment: "production",
	throughput: 0,
	spanCount: 0,
	errorCount: 0,
	estimatedSpanCount: 0,
	estimatedErrorCount: 0,
	p50LatencyMs: 0,
	p95LatencyMs: 0,
	p99LatencyMs: 0,
	commits: [],
	firstSeen: "2026-12-24 00:00:00",
	...fields,
})

describe("aggregateServiceRows", () => {
	it("counts the requests a sampled service served, and what is stored where nothing was weighted", () => {
		const sampled = row({ spanCount: 10, errorCount: 1, estimatedSpanCount: 100, estimatedErrorCount: 1 })
		const unweighted = row({ environment: "staging", spanCount: 50, errorCount: 2 })
		const total = aggregateServiceRows([sampled, unweighted])
		assert.strictEqual(total.throughput, 150)
		assert.strictEqual(total.errorCount, 3)
	})
})
