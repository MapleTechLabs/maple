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
	it.effect("a metrics builder alert groups by resource and datapoint keys together", () =>
		Effect.gen(function* () {
			const plan = yield* compileRulePlan(builderRule(["resource.k8s.namespace.name", "attr.job"]))
			expect(plan.query).toMatchObject({
				source: "metrics",
				groupBy: ["resource_attribute", "attribute"],
				filters: {
					groupByResourceAttributeKeys: ["k8s.namespace.name"],
					groupByAttributeKeys: ["job"],
				},
			})
		}),
	)
	it.effect("a builder alert evaluates every group, whatever series cap its chart had", () =>
		Effect.gen(function* () {
			const rule = builderRule(["resource.k8s.namespace.name"])
			const plan = yield* compileRulePlan({
				...rule,
				queryBuilderDraft: { ...rule.queryBuilderDraft, seriesLimit: "5" },
			})
			expect(plan.query).toMatchObject({ source: "metrics", groupBy: ["resource_attribute"] })
			expect(JSON.parse(JSON.stringify(plan.query))).not.toHaveProperty("seriesLimit")
		}),
	)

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

	it.effect("a trace signal alert refuses a second resource key", () =>
		Effect.gen(function* () {
			const error = yield* compileRulePlan(
				traceRule(["resource.host.name", "resource.k8s.pod.name"]),
			).pipe(Effect.flip)
			expect(error.message).toContain("single resource.* key")
		}),
	)

	it.effect("a logs builder alert groups by a log attribute", () =>
		Effect.gen(function* () {
			const rule = builderRule(["attr.tenantId"])
			const plan = yield* compileRulePlan({
				...rule,
				queryBuilderDraft: {
					id: "q",
					name: "A",
					dataSource: "logs" as const,
					aggregation: "count",
					whereClause: 'severity = "ERROR"',
					addOns: rule.queryBuilderDraft.addOns,
					groupBy: ["attr.tenantId"],
				},
			})
			expect(plan.query).toMatchObject({
				source: "logs",
				groupBy: ["attribute"],
				filters: { severity: "ERROR", groupByAttributeKey: "tenantId" },
			})
		}),
	)
})
