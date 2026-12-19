import { assert, describe, it } from "@effect/vitest"
import { Effect, Array as Arr, String as Str } from "effect"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { DeploymentEnvironment, ServiceName, SpanName } from "@maple/domain"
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

const groupedRow = {
	traceId: "trace-rootless",
	startTime: "2026-01-01 00:01:00.000000000",
	startSecond: "2026-01-01 00:01:00",
	endTime: "2026-01-01 00:01:02.000000000",
	durationMicros: 2_000_000,
	rootDurationMicros: 40_000,
	spanCount: 7,
	services: ["worker"],
	rootSpanName: "process batch",
	rootSpanKind: "Consumer",
	rootSpanStatusCode: "Ok",
	rootHttpMethod: "",
	rootHttpRoute: "",
	rootHttpStatusCode: "",
	rootSpanAttributes: "{}",
	hasError: 0,
	rootless: 1,
}

const window = { startTime: "2026-01-01 00:00:00", endTime: "2026-01-01 00:05:00" }

/** The page for the list read, and no GenAI span for the read that follows it. */
const pageRows = <A>(query: string, rows: ReadonlyArray<A>): ReadonlyArray<A> =>
	Str.includes("FROM ai_trace_index")(query) ? [] : rows

describe("Grouped trace list over the trace index", () => {
	it.effect("lists traces with no stored root from the index and marks them", () =>
		Effect.gen(function* () {
			const receivedSql: string[] = []
			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: (_tenant, query) => {
						receivedSql.push(query)
						return Effect.succeed(pageRows(query, [groupedRow]))
					},
				}),
			)
			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					...window,
					query: {
						kind: "list",
						source: "traces",
						groupByTrace: true,
						root: "missing",
						sortBy: "spanCount",
						minSpanCount: 2,
						filters: { serviceName: ServiceName.make("worker") },
					},
				}),
			)
			assert.ok(response.result.kind === "list")
			assert.strictEqual(response.result.data[0]?.rootless, true)
			assert.strictEqual(response.result.data[0]?.spanCount, 7)
			const sql = receivedSql[0] ?? ""
			assert.include(sql, "max(trace_index.HasRoot) = 0")
			// A trace holding a row from before the measures existed is of unknown size and root.
			assert.include(sql, "min(trace_index.AllSpansCounted) = 1")
			assert.include(sql, "sum(trace_index.SpanCount) >= 2")
			assert.include(sql, "countIf(trace_index.ServiceName = 'worker') > 0")
			assert.include(sql, "ORDER BY spans DESC")
			assert.notInclude(sql, "trace_list_mv")
		}),
	)

	it.effect("refuses what the index cannot answer instead of ignoring it", () =>
		Effect.gen(function* () {
			const execute = makeQueryEngineExecute(
				makeWarehouseStub({ sqlQuery: () => Effect.die("no query expected") }),
			)
			const run = (query: QueryEngineExecuteRequest["query"]) =>
				Effect.flip(execute(tenant, new QueryEngineExecuteRequest({ ...window, query })))

			const rootFilters = yield* run({
				kind: "list",
				source: "traces",
				groupByTrace: true,
				root: "any",
				sortBy: "durationMs",
				filters: {
					serviceName: ServiceName.make("api"),
					errorsOnly: true,
					spanName: SpanName.make("GET /orders"),
				},
			})
			assert.strictEqual(rootFilters._tag, "@maple/http/errors/QueryEngineValidationError")
			assert.deepStrictEqual("details" in rootFilters ? rootFilters.details : [], [
				"`sortBy: durationMs` is not available with `root`, a span count bound or the `spanCount` sort",
				"With `root: any` only service filters apply; remove: spanName, errorsOnly",
			])

			const ungrouped = yield* run({ kind: "list", source: "traces", minSpanCount: 5 })
			assert.strictEqual(ungrouped._tag, "@maple/http/errors/QueryEngineValidationError")

			const facet = yield* run({
				kind: "facets",
				source: "traces",
				facet: "root",
				filters: { environments: [DeploymentEnvironment.make("production")] },
			})
			assert.strictEqual(facet._tag, "@maple/http/errors/QueryEngineValidationError")
		}),
	)
})

const genAiMeasures = {
	traceId: "trace-rootless",
	models: ["gpt-4o", "claude-sonnet-4"],
	llmCalls: 3,
	inputTokens: 4120,
	outputTokens: 386,
	totalTokens: 21_506,
	cost: 0.0412,
}

describe("Trace list GenAI measures", () => {
	it.effect("reads the page's traces from the GenAI span index, inside the page's own extent", () =>
		Effect.gen(function* () {
			const receivedSql: string[] = []
			const execute = makeQueryEngineExecute(
				makeWarehouseStub({
					sqlQuery: (_tenant, query) => {
						receivedSql.push(query)
						return Effect.succeed(
							Str.includes("FROM ai_trace_index")(query)
								? [genAiMeasures]
								: [groupedRow, { ...groupedRow, traceId: "trace-plain" }],
						)
					},
				}),
			)
			const response = yield* execute(
				tenant,
				new QueryEngineExecuteRequest({
					...window,
					query: { kind: "list", source: "traces", groupByTrace: true },
				}),
			)
			assert.ok(response.result.kind === "list")
			assert.deepStrictEqual(response.result.data[0]?.genAi, {
				models: ["gpt-4o", "claude-sonnet-4"],
				llmCalls: 3,
				inputTokens: 4120,
				outputTokens: 386,
				totalTokens: 21_506,
				cost: 0.0412,
			})
			// A trace with no GenAI span carries no key at all.
			assert.notProperty(response.result.data[1], "genAi")
			assert.strictEqual(receivedSql.length, 2)
			const sql = receivedSql[1] ?? ""
			assert.include(sql, "TraceId IN ('trace-rootless', 'trace-plain')")
			// The page's first start to last end, padded an hour each side: never the request's window.
			assert.include(sql, "Timestamp >= '2025-12-31 23:01:00'")
			assert.include(sql, "Timestamp <= '2026-01-01 01:01:02'")
			assert.notInclude(sql, "2026-01-01 00:05:00")
		}),
	)
})
