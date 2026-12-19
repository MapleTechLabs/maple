import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"

import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { makeQueryEngineExecute } from "./query-engine"
import { tenant, makeWarehouseStub } from "./runtime-test-support"

describe("Resource attributes per signal", () => {
	const sqlFor = (query: QueryEngineExecuteRequest["query"]) =>
		Effect.gen(function* () {
			let receivedSql = ""
			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: (_tenant, sql) => {
						receivedSql = sql
						return Effect.succeed([])
					},
				}),
			)
			yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query,
				}),
			)
			return receivedSql
		})

	it.effect("lists a log's and a metric's resource keys from the signal's own scope", () =>
		Effect.gen(function* () {
			const logs = yield* sqlFor({ kind: "attributeKeys", source: "logs", scope: "resource" })
			assert.include(logs, "> 0, 'log_resource', 'resource'))")
			const metrics = yield* sqlFor({ kind: "attributeKeys", source: "metrics", scope: "resource" })
			assert.include(metrics, "> 0, 'metric_resource', 'resource'))")
			// Traces read their scope as before, with no probe.
			const traces = yield* sqlFor({ kind: "attributeKeys", source: "traces", scope: "resource" })
			assert.include(traces, "AttributeScope = 'resource'")
			assert.notInclude(traces, "SELECT count()")
		}),
	)

	it.effect("reads a resource attribute's values from the same scope as its keys", () =>
		Effect.gen(function* () {
			const logs = yield* sqlFor({
				kind: "attributeValues",
				source: "logs",
				scope: "resource",
				attributeKey: "host.name",
			})
			assert.include(logs, "FROM attribute_values_hourly")
			assert.include(logs, "> 0, 'log_resource', 'resource'))")
			assert.include(logs, "AttributeKey = 'host.name'")
		}),
	)
})

describe("Metric attributes and timeseries", () => {
	it.effect("routes metric-scoped attributeKeys to the raw metric table", () =>
		Effect.gen(function* () {
			let receivedSql: string | undefined

			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: (_tenant, sql) => {
						receivedSql = sql
						return Effect.succeed([{ attributeKey: "region", usageCount: 12 }])
					},
				}),
			)

			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "attributeKeys",
						source: "metrics",
						metricName: "http.server.duration",
						metricType: "gauge",
					},
				}),
			)

			assert.include(receivedSql ?? "", "metrics_gauge")
			assert.include(receivedSql ?? "", "arrayJoin(mapKeys(metrics_gauge.Attributes))")
			assert.include(receivedSql ?? "", "MetricName = 'http.server.duration'")
			assert.deepStrictEqual(response.result, {
				kind: "attributeKeys",
				source: "metrics",
				data: [{ key: "region", count: 12 }],
			})
		}),
	)

	it.effect("keeps unscoped metrics attributeKeys on the hourly rollup", () =>
		Effect.gen(function* () {
			let receivedSql: string | undefined

			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: (_tenant, sql) => {
						receivedSql = sql
						return Effect.succeed([{ attributeKey: "region", usageCount: 12 }])
					},
				}),
			)

			yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: { kind: "attributeKeys", source: "metrics" },
				}),
			)

			assert.include(receivedSql ?? "", "attribute_keys_hourly")
			assert.include(receivedSql ?? "", "AttributeScope = 'metric'")
		}),
	)

	it.effect("routes metric-scoped attributeValues to the raw metric table", () =>
		Effect.gen(function* () {
			let receivedSql: string | undefined

			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: (_tenant, sql) => {
						receivedSql = sql
						return Effect.succeed([{ attributeValue: "eu-west-1", usageCount: 7 }])
					},
				}),
			)

			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "attributeValues",
						source: "metrics",
						scope: "metric",
						attributeKey: "region",
						metricName: "http.server.duration",
						metricType: "sum",
					},
				}),
			)

			assert.include(receivedSql ?? "", "metrics_sum")
			assert.include(receivedSql ?? "", "Attributes['region']")
			assert.include(receivedSql ?? "", "MetricName = 'http.server.duration'")
			assert.deepStrictEqual(response.result, {
				kind: "attributeValues",
				source: "metrics",
				data: [{ value: "eu-west-1", count: 7 }],
			})
		}),
	)
})
