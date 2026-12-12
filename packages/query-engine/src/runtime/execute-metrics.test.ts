import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { MetricName } from "@maple/domain"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { makeQueryEngineExecute } from "./query-engine"
import { tenant, makeWarehouseStub } from "./runtime-test-support"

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

	it.effect("aggregates metrics timeseries into an all series when groupBy=none", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: () =>
						Effect.succeed([
							// The warehouse already combined the series; an ungrouped row has no label.
							{
								bucket: "2026-01-01 00:00:00",
								groupName: "",
								value: 14,
								dataPointCount: 5,
								seriesCount: 2,
							},
						]),
				}),
			)

			const request = new QueryEngineExecuteRequest({
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				query: {
					kind: "timeseries",
					source: "metrics",
					metric: "avg",
					groupBy: ["none"],
					bucketSeconds: 300,
					filters: {
						metricName: MetricName.make("request.duration"),
						metricType: "histogram",
					},
				},
			})

			const response = yield* execute(tenant, request)

			assert.deepStrictEqual(response.result, {
				kind: "timeseries",
				source: "metrics",
				data: [
					{
						bucket: "2026-01-01T00:00:00.000Z",
						series: { all: 14 },
					},
					{
						bucket: "2026-01-01T00:05:00.000Z",
						series: {},
					},
				],
			})
		}),
	)

	it.effect("preserves per-service metrics timeseries when groupBy=service", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: () =>
						Effect.succeed([
							{
								bucket: "2026-01-01 00:00:00",
								groupName: "api",
								value: 10,
								dataPointCount: 1,
								seriesCount: 1,
							},
							{
								bucket: "2026-01-01 00:00:00",
								groupName: "worker",
								value: 20,
								dataPointCount: 1,
								seriesCount: 1,
							},
						]),
				}),
			)

			const request = new QueryEngineExecuteRequest({
				startTime: "2026-01-01 00:00:00",
				endTime: "2026-01-01 00:05:00",
				query: {
					kind: "timeseries",
					source: "metrics",
					metric: "avg",
					groupBy: ["service"],
					bucketSeconds: 300,
					filters: {
						metricName: MetricName.make("cpu.usage"),
						metricType: "gauge",
					},
				},
			})

			const response = yield* execute(tenant, request)

			assert.deepStrictEqual(response.result, {
				kind: "timeseries",
				source: "metrics",
				data: [
					{
						bucket: "2026-01-01T00:00:00.000Z",
						series: { api: 10, worker: 20 },
					},
					{
						bucket: "2026-01-01T00:05:00.000Z",
						series: {},
					},
				],
			})
		}),
	)
})
