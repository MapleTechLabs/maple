import { expect, it } from "vitest"
import { ruleReadFamilies } from "./alert-rule-read-families"

const draft = (dataSource: "traces" | "logs" | "metrics" | "product_events") => ({
	id: "q",
	name: "A",
	dataSource,
	aggregation: "count",
})

it("ruleReadFamilies", () => {
	// routes trace signals to traces
	for (const signalType of ["error_rate", "p95_latency", "p99_latency", "apdex", "throughput"] as const) {
		expect.soft(ruleReadFamilies({ signalType }), String(signalType)).toEqual(["traces"])
	}

	// routes builder drafts to their source
	for (const source of ["traces", "logs", "metrics"] as const) {
		expect
			.soft(
				ruleReadFamilies({ signalType: "builder_query", queryBuilderDraft: draft(source) }),
				String(source),
			)
			.toEqual([source])
	}

	// skips signals that need no query
	for (const signalType of ["anomaly", "uptime", "slo_burn_rate", "audit"] as const) {
		expect.soft(ruleReadFamilies({ signalType }), String(signalType)).toEqual([])
	}
})
