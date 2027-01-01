import { assert, describe, it } from "@effect/vitest"
import { WarehouseConfigError } from "@maple/domain/http/warehouse-errors"
import { Effect, String as Str } from "effect"
import { DeploymentEnvironment } from "@maple/domain"
import { makeQueryEngineEvaluate, type AlertEvaluateRequest } from "./query-engine"
import { tenant, makeTraceTimeseriesRow, makeWarehouseStub } from "./runtime-test-support"

describe("Alert evaluation from a query spec", () => {
	// The evaluate path now drives the same dashboard timeseries queries the
	// widget renderer uses, so stub rows always carry `bucket` + `groupName`.
	// Ungrouped alerts collapse to a single-element array with groupKey "all".

	it.effect("evaluates traces error rate alerts from the aggregate path", () =>
		Effect.gen(function* () {
			const evaluate = makeQueryEngineEvaluate(
				makeWarehouseStub({
					sqlQuery: () =>
						Effect.succeed([
							{
								bucket: "2026-01-01 00:00:00",
								groupName: "all",
								count: 200,
								spanCount: 200,
								avgDuration: 12,
								p50Duration: 10,
								p95Duration: 120,
								p99Duration: 240,
								errorRate: 7.5,
								satisfiedCount: 180,
								toleratingCount: 10,
								apdexScore: 0.925,
								estimatedSpanCount: 200,
							},
						]),
				}),
			)

			const request: AlertEvaluateRequest = {
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				reducer: "identity",
				sampleCountStrategy: "trace_count",
				source: {
					kind: "spec",
					query: {
						kind: "timeseries",
						source: "traces",
						metric: "error_rate",
						groupBy: ["none"],
					},
				},
			}

			const response = yield* evaluate(tenant, request)

			assert.strictEqual(response.length, 1)
			assert.strictEqual(response[0]?.groupKey, "all")
			assert.strictEqual(response[0]?.value, 7.5)
			assert.strictEqual(response[0]?.sampleCount, 200)
			assert.strictEqual(response[0]?.hasData, true)
		}),
	)

	it.effect("evaluates traces apdex alerts and returns correct value", () =>
		Effect.gen(function* () {
			const evaluate = makeQueryEngineEvaluate(
				makeWarehouseStub({
					sqlQuery: () =>
						Effect.succeed([
							{
								bucket: "2026-01-01 00:00:00",
								groupName: "all",
								count: 40,
								spanCount: 40,
								avgDuration: 0,
								p50Duration: 0,
								p95Duration: 0,
								p99Duration: 0,
								errorRate: 0,
								satisfiedCount: 30,
								toleratingCount: 6,
								apdexScore: 0.825,
								estimatedSpanCount: 40,
							},
						]),
				}),
			)

			const response = yield* evaluate(tenant, {
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				reducer: "identity",
				sampleCountStrategy: "trace_count",
				source: {
					kind: "spec",
					query: {
						kind: "timeseries",
						source: "traces",
						metric: "apdex",
						groupBy: ["none"],
						apdexThresholdMs: 350,
					},
				},
			})

			assert.strictEqual(response.length, 1)
			assert.strictEqual(response[0]?.value, 0.825)
			assert.strictEqual(response[0]?.sampleCount, 40)
		}),
	)

	it.effect("evaluates a traces alert from spans when the cluster lacks service_overview_minutely", () =>
		Effect.gen(function* () {
			const plans: boolean[] = []
			const evaluate = makeQueryEngineEvaluate(
				makeWarehouseStub({
					sqlQuery: (_, sql) => {
						const rolled = Str.includes(sql, "FROM service_overview_minutely")
						plans.push(rolled)
						return rolled
							? Effect.fail(
									new WarehouseConfigError({
										message:
											"Unknown table expression identifier 'service_overview_minutely'",
										pipeName: "tracesAlertEval",
										clickhouseType: "UNKNOWN_TABLE",
									}),
								)
							: Effect.succeed([
									makeTraceTimeseriesRow({ groupName: "all", count: 7, spanCount: 7 }),
								])
					},
				}),
			)
			const response = yield* evaluate(tenant, {
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				reducer: "identity",
				sampleCountStrategy: "trace_count",
				source: {
					kind: "spec",
					query: {
						kind: "timeseries",
						source: "traces",
						metric: "count",
						bucketSeconds: 300,
						filters: { rootSpansOnly: true },
					},
				},
			})
			assert.deepStrictEqual(plans, [true, false])
			assert.deepStrictEqual(response, [{ groupKey: "all", value: 7, sampleCount: 7, hasData: true }])
		}),
	)

	it.effect(
		"uses hourly log counts only for compatible whole hours and retries a missing rollup on raw logs",
		() =>
			Effect.gen(function* () {
				const plans: boolean[] = []
				const evaluate = makeQueryEngineEvaluate(
					makeWarehouseStub({
						sqlQuery: (_, sql) => {
							const rolled = Str.includes(sql, "FROM logs_aggregates_hourly")
							plans.push(rolled)
							return rolled
								? Effect.fail(
										new WarehouseConfigError({
											message:
												"Unknown table expression identifier 'logs_aggregates_hourly'",
											pipeName: "logsTimeseries",
											clickhouseType: "UNKNOWN_TABLE",
										}),
									)
								: Effect.succeed([
										{ bucket: "2026-01-01 00:00:00", groupName: "all", count: 7 },
									])
						},
					}),
				)
				const query = {
					kind: "timeseries",
					source: "logs",
					metric: "count",
					bucketSeconds: 7200,
				} as const
				const request = {
					startTime: "2026-01-01 00:10:00",
					endTime: "2026-01-01 02:10:00",
					source: { kind: "spec", query },
					reducer: "identity",
					sampleCountStrategy: "log_count",
				} as const
				assert.deepStrictEqual(yield* evaluate(tenant, request), [
					{ groupKey: "all", value: 7, sampleCount: 7, hasData: true },
				])
				assert.deepStrictEqual(plans, [true, false])
				yield* evaluate(tenant, { ...request, endTime: "2026-01-01 01:10:00" })
				yield* evaluate(tenant, { ...request, startTime: "2026-01-01 00:00:00.001" })
				yield* evaluate(tenant, {
					...request,
					source: { kind: "spec", query: { ...query, filters: { search: "panic" } } },
				})
				yield* evaluate(tenant, {
					...request,
					source: {
						kind: "spec",
						query: {
							...query,
							groupBy: ["attribute"],
							filters: { groupByAttributeKey: "route" },
						},
					},
				})
				const environments = [DeploymentEnvironment.make("production")]
				for (const filters of [{ environments }, { excludedEnvironments: environments }]) {
					yield* evaluate(tenant, {
						...request,
						source: { kind: "spec", query: { ...query, filters } },
					})
				}
				assert.deepStrictEqual(plans, [true, false, false, false, false, false, false, false])
			}),
	)
})
