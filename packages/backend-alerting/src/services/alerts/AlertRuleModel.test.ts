import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { compileRulePlan } from "./AlertRuleModel"

const builderRule = (groupBy: string[]) => ({
	signalType: "builder_query" as const,
	serviceName: null,
	environments: [],
	apdexThresholdMs: null,
	rawQuerySql: null,
	rawQueryReducer: null,
	comparator: "gt" as const,
	windowMinutes: 5,
	groupBy: null,
	alertOnNoData: false,
	queryBuilderDraft: {
		id: "q",
		name: "A",
		dataSource: "metrics" as const,
		aggregation: "avg",
		metricName: "kube_pod_restarts",
		metricType: "gauge" as const,
		whereClause: "",
		addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
		groupBy,
	},
})

describe("compileRulePlan", () => {
	const traceRule = (groupBy: string[]) => ({
		...builderRule([]),
		signalType: "error_rate" as const,
		queryBuilderDraft: null,
		groupBy,
	})

	it.effect("a trace signal alert groups by a resource attribute", () =>
		Effect.gen(function* () {
			const plan = yield* compileRulePlan(traceRule(["resource.k8s.pod.name"]))
			expect(plan.query).toMatchObject({
				source: "traces",
				groupBy: ["attribute"],
				filters: { groupByResourceAttributeKey: "k8s.pod.name" },
			})
		}),
	)

	// `rootSpansOnly` is the engine's entry-span filter (Server, Consumer, parentless), so a
	// worker or cron service is measured. `alert-preset-population.test.ts` runs it on chDB.
	it.effect.each(["error_rate", "p95_latency", "p99_latency", "throughput", "apdex"] as const)(
		"the %s preset reads the service's entry spans",
		(signalType) =>
			Effect.gen(function* () {
				const plan = yield* compileRulePlan({
					...traceRule([]),
					signalType,
					serviceName: "billing-worker",
				})
				expect(plan.query).toMatchObject({
					source: "traces",
					groupBy: ["none"],
					filters: { serviceName: "billing-worker", rootSpansOnly: true },
				})
				expect(plan.sampleCountStrategy).toBe("trace_count")
			}),
	)

	it.effect("a trace signal alert refuses a second resource key", () =>
		Effect.gen(function* () {
			const error = yield* compileRulePlan(
				traceRule(["resource.host.name", "resource.k8s.pod.name"]),
			).pipe(Effect.flip)
			expect(error.message).toContain("single resource.* key")
		}),
	)
})
