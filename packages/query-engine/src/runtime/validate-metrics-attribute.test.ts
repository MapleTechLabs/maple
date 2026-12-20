import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema, Array as Arr } from "effect"
import { MetricName } from "@maple/domain"
import { QueryEngineExecuteRequest, type MetricsTimeseriesQuery } from "@maple/domain/query-engine"
import { validateEvaluate, validateExecute } from "./validation"
import type { AlertEvaluateRequest } from "./ports"

const makeRequest = (query: MetricsTimeseriesQuery): AlertEvaluateRequest => ({
	startTime: "2026-04-01 00:00:00",
	endTime: "2026-04-01 01:00:00",
	source: { kind: "spec", query },
	reducer: "avg",
	sampleCountStrategy: "metric_data_points",
})

const baseFilters = {
	metricName: Schema.decodeSync(MetricName)("cpu.usage"),
	metricType: "gauge" as const,
}

it.effect("validateMetricsAttributeFilters", () =>
	Effect.gen(function* () {
		{
			// rejects groupBy=attribute when groupByAttributeKey is missing
			const error = yield* validateEvaluate(
				makeRequest({
					kind: "timeseries",
					source: "metrics",
					metric: "avg",
					groupBy: ["attribute"],
					filters: baseFilters,
				}),
			).pipe(Effect.flip)

			assert.strictEqual(error._tag, "@maple/http/errors/QueryEngineValidationError")
			if (error._tag === "@maple/http/errors/QueryEngineValidationError") {
				assert.include(
					Arr.join(error.details, "; "),
					"groupBy=attribute requires filters.groupByAttributeKey",
				)
			}
		}

		// accepts a percentile on either kind of histogram
		yield* Effect.forEach(["histogram", "exponential_histogram"] as const, (metricType) =>
			Effect.gen(function* () {
				const range = yield* validateEvaluate(
					makeRequest({
						kind: "timeseries",
						source: "metrics",
						metric: "p95",
						filters: { ...baseFilters, metricType },
					}),
				)
				assert.strictEqual(range.rangeSeconds, 3600)
			}),
		)

		{
			// accepts groupBy=attribute when groupByAttributeKey is present
			const range = yield* validateEvaluate(
				makeRequest({
					kind: "timeseries",
					source: "metrics",
					metric: "avg",
					groupBy: ["attribute"],
					filters: { ...baseFilters, groupByAttributeKey: "region" },
				}),
			)
			assert.strictEqual(range.rangeSeconds, 3600)
		}
		{
			// accepts groupBy=service without a key
			const range = yield* validateEvaluate(
				makeRequest({
					kind: "timeseries",
					source: "metrics",
					metric: "avg",
					groupBy: ["service"],
					filters: baseFilters,
				}),
			)
			assert.strictEqual(range.rangeSeconds, 3600)
		}
		{
			// rejects groupBy=resource_attribute when groupByResourceAttributeKey is missing
			const error = yield* validateEvaluate(
				makeRequest({
					kind: "timeseries",
					source: "metrics",
					metric: "avg",
					groupBy: ["resource_attribute"],
					filters: baseFilters,
				}),
			).pipe(Effect.flip)

			assert.strictEqual(error._tag, "@maple/http/errors/QueryEngineValidationError")
			if (error._tag === "@maple/http/errors/QueryEngineValidationError") {
				assert.include(
					Arr.join(error.details, "; "),
					"groupBy=resource_attribute requires filters.groupByResourceAttributeKey",
				)
			}
		}
		{
			// accepts groupBy=resource_attribute when groupByResourceAttributeKey is present
			const range = yield* validateEvaluate(
				makeRequest({
					kind: "timeseries",
					source: "metrics",
					metric: "avg",
					groupBy: ["resource_attribute"],
					filters: { ...baseFilters, groupByResourceAttributeKey: "host.name" },
				}),
			)
			assert.strictEqual(range.rangeSeconds, 3600)
		}
		{
			// rejects more attribute keys than a query can group by
			const error = yield* validateEvaluate(
				makeRequest({
					kind: "timeseries",
					source: "metrics",
					metric: "avg",
					groupBy: ["attribute", "resource_attribute"],
					filters: {
						...baseFilters,
						groupByAttributeKeys: ["a", "b", "c", "d"],
						groupByResourceAttributeKeys: ["host.name", "k8s.pod.name"],
					},
				}),
			).pipe(Effect.flip)

			assert.strictEqual(error._tag, "@maple/http/errors/QueryEngineValidationError")
			if (error._tag === "@maple/http/errors/QueryEngineValidationError") {
				assert.include(Arr.join(error.details, "; "), "at most 5 attribute keys")
			}
		}
		{
			// rejects latest on histograms
			const error = yield* validateEvaluate(
				makeRequest({
					kind: "timeseries",
					source: "metrics",
					metric: "latest",
					filters: { ...baseFilters, metricType: "histogram" },
				}),
			).pipe(Effect.flip)

			assert.strictEqual(error._tag, "@maple/http/errors/QueryEngineValidationError")
		}
	}),
)

describe("validateExecute sparklines point budget", () => {
	const sparklinesRequest = (
		metricCount: number,
		bucketSeconds: number,
		endTime = "2026-04-02 00:00:00",
	): QueryEngineExecuteRequest =>
		new QueryEngineExecuteRequest({
			startTime: "2026-04-01 00:00:00",
			endTime,
			query: {
				kind: "sparklines",
				source: "metrics",
				metricType: "sum",
				metricNames: Array.from({ length: metricCount }, (_, i) =>
					Schema.decodeSync(MetricName)(`metric.${i}`),
				),
				bucketSeconds,
			},
		})

	it.effect("rejects sparklines requests that exceed the total point budget", () =>
		Effect.gen(function* () {
			{
				// 50 metrics × 288 buckets (5-min buckets over 24h) = 14,400 > 10,000
				const error = yield* validateExecute(sparklinesRequest(50, 300)).pipe(Effect.flip)
				assert.strictEqual(error._tag, "@maple/http/errors/QueryEngineValidationError")
				assert.strictEqual(error.message, "Sparklines query too expensive")
			}
			{
				// rejects single-metric sparklines exceeding per-metric bucket ceiling
				// 1 metric × 86,400 buckets (1s buckets over 24h) > 1,500
				const error = yield* validateExecute(sparklinesRequest(1, 1)).pipe(Effect.flip)
				assert.strictEqual(error._tag, "@maple/http/errors/QueryEngineValidationError")
				assert.strictEqual(error.message, "Sparklines query too expensive")
			}
			{
				// accepts sparklines requests within the point budget
				// 50 metrics × 96 buckets (15-min buckets over 24h) = 4,800 <= 10,000
				const range = yield* validateExecute(sparklinesRequest(50, 900))
				assert.strictEqual(range.rangeSeconds, 86_400)
			}
		}),
	)
})
