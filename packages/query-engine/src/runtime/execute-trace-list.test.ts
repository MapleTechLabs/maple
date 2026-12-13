import { assert, describe, it } from "@effect/vitest"
import { Effect, Array as Arr, String as Str } from "effect"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { WarehouseUpstreamError } from "@maple/domain/http/warehouse-errors"
import { makeQueryEngineExecute } from "./query-engine"
import { tenant, makeWarehouseStub } from "./runtime-test-support"

describe("Trace list enrichment", () => {
	it.effect("enriches opted-in trace-list rows with every service from the paged trace ids", () =>
		Effect.gen(function* () {
			const receivedSql: string[] = []
			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: (_tenant, query) => {
						receivedSql.push(query)
						if (Str.includes("FROM service_map_spans")(query)) {
							return Effect.succeed([
								{
									traceId: "trace-1",
									services: ["gateway", "checkout", "payments"],
								},
							])
						}

						return Effect.succeed([
							{
								traceId: "trace-1",
								timestamp: "2026-01-01 00:01:00",
								spanId: "span-1",
								parentSpanId: "",
								serviceName: "gateway",
								spanName: "GET /checkout",
								durationMs: 120,
								statusCode: "Ok",
								spanKind: "Server",
								hasError: 0,
								spanAttributes: {},
								resourceAttributes: {},
							},
							{
								traceId: "trace-1",
								timestamp: "2026-01-01 00:02:00",
								spanId: "span-2",
								parentSpanId: "span-1",
								serviceName: "checkout",
								spanName: "charge",
								durationMs: 80,
								statusCode: "Ok",
								spanKind: "Server",
								hasError: 0,
								spanAttributes: {},
								resourceAttributes: {},
							},
							{
								traceId: "trace-2",
								timestamp: "2026-01-01 00:03:00",
								spanId: "span-3",
								parentSpanId: "",
								serviceName: "worker",
								spanName: "job",
								durationMs: 50,
								statusCode: "Ok",
								spanKind: "Internal",
								hasError: 0,
								spanAttributes: {},
								resourceAttributes: {},
							},
						])
					},
				}),
			)

			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "list",
						source: "traces",
						limit: 100,
						columns: ["services"],
						filters: { rootSpansOnly: true },
					},
				}),
			)

			assert.ok(response.result.kind === "list")
			assert.deepStrictEqual(
				Arr.map(response.result.data, (row) => row.services),
				[["gateway", "checkout", "payments"], ["gateway", "checkout", "payments"], ["worker"]],
			)
			assert.strictEqual(receivedSql.length, 2)
			const serviceSql = receivedSql[1] ?? ""
			assert.include(serviceSql, "FROM service_map_spans")
			assert.include(serviceSql, "TraceId IN ('trace-1', 'trace-2')")
			// The page's own span, padded ±1h by the query.
			assert.include(serviceSql, "subtractHours(toDateTime('2026-01-01 00:01:00'), 1)")
			assert.include(serviceSql, "addHours(toDateTime('2026-01-01 00:03:00'), 1)")
		}),
	)

	it.effect("falls back to each row service when trace-list enrichment fails", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: (_tenant, sql) =>
						Str.includes("FROM service_map_spans")(sql)
							? Effect.fail(
									new WarehouseUpstreamError({
										pipeName: "traceListServices",
										message: "temporary enrichment failure",
										upstreamStatus: 503,
									}),
								)
							: Effect.succeed([
									{
										traceId: "trace-1",
										timestamp: "2026-01-01 00:01:00",
										spanId: "span-1",
										parentSpanId: "",
										serviceName: "gateway",
										spanName: "GET /checkout",
										durationMs: 120,
										statusCode: "Ok",
										spanKind: "Server",
										hasError: 0,
										spanAttributes: {},
										resourceAttributes: {},
									},
								]),
				}),
			)

			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					startTime: "2026-01-01 00:00:00",
					endTime: "2026-01-01 00:05:00",
					query: {
						kind: "list",
						source: "traces",
						columns: ["services"],
						filters: { rootSpansOnly: true },
					},
				}),
			)

			assert.ok(response.result.kind === "list")
			assert.deepStrictEqual(response.result.data[0]?.services, ["gateway"])
		}),
	)
})
