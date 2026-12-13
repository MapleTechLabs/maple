import { assert, describe, it } from "@effect/vitest"
import { Effect, Array as Arr, String as Str } from "effect"
import { OrgId } from "@maple/primitives"
import { WarehouseQuotaExceededError } from "@maple/domain/http/warehouse-errors"
import { searchTraces } from "./search-traces"
import { WarehouseExecutor, type WarehouseExecutorApi } from "./WarehouseExecutor"
import type { SearchTracesInput } from "./types"
import { compiledQueryOf } from "../execution/compiled-input"

const TRACE_ID = "0af7651916cd43dd8448eb211c80319c"

const spanRow = (n: number, timestamp: string) => ({
	traceId: TRACE_ID,
	spanId: Str.padStart(16, "0")(n.toString(16)),
	spanName: "checkout",
	serviceName: "api",
	durationMs: 5,
	statusCode: "Ok",
	statusMessage: "",
	spanAttributes: {},
	resourceAttributes: {},
	timestamp,
})

interface Call {
	readonly startTime: unknown
	readonly endTime: unknown
	readonly limit: unknown
}

/** `span_search` answering by window: `recent` for the newest hour, `older` for the rest. */
const makeExecutor = (
	calls: Array<Call>,
	answers: {
		readonly recent: ReadonlyArray<unknown>
		readonly older: ReadonlyArray<unknown> | "timeout"
	},
): WarehouseExecutorApi => ({
	orgId: OrgId.make("org_test"),
	compiledQuery: (compiled) => compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie),
	compiledQueryFirst: (compiled) => compiledQueryOf(compiled).decodeFirstRow([]).pipe(Effect.orDie),
	query: (_pipe, params) => {
		calls.push({ startTime: params.start_time, endTime: params.end_time, limit: params.limit })
		const isRecent = params.end_time === "2026-04-01 06:00:00" && calls.length === 1
		if (isRecent) return Effect.succeed({ data: answers.recent as ReadonlyArray<never> })
		return answers.older === "timeout"
			? Effect.fail(
					new WarehouseQuotaExceededError({
						message: "span_search ran past its time limit",
						pipeName: "span_search",
						setting: "max_execution_time",
					}),
				)
			: Effect.succeed({ data: Arr.take(answers.older as ReadonlyArray<never>, Number(params.limit)) })
	},
})

const sixHours = { startTime: "2026-04-01 00:00:00", endTime: "2026-04-01 06:00:00" }

const run = (executor: WarehouseExecutorApi, input: Partial<Parameters<typeof searchTraces>[0]> = {}) =>
	searchTraces({ timeRange: sixHours, spanName: "checkout", limit: 2, ...input }).pipe(
		Effect.provideService(WarehouseExecutor, executor),
	)

describe("searchTraces by span name", () => {
	it.effect("answers from the newest hour alone when it fills the page", () =>
		Effect.gen(function* () {
			const calls: Array<Call> = []
			const result = yield* run(
				makeExecutor(calls, {
					recent: [spanRow(1, "2026-04-01 05:59:00"), spanRow(2, "2026-04-01 05:30:00")],
					older: [],
				}),
			)
			assert.lengthOf(calls, 1)
			assert.deepStrictEqual(calls[0], {
				startTime: "2026-04-01 05:00:00",
				endTime: "2026-04-01 06:00:00",
				limit: 2,
			})
			assert.lengthOf(result.spans, 2)
			assert.isTrue(result.pagination.hasMore)
			assert.isUndefined(result.coveredFrom)
		}),
	)

	it.effect("reads the older part for what the newest hour lacks, once per span", () =>
		Effect.gen(function* () {
			const calls: Array<Call> = []
			const boundary = spanRow(2, "2026-04-01 05:00:00")
			const result = yield* run(
				makeExecutor(calls, {
					recent: [spanRow(1, "2026-04-01 05:10:00"), boundary],
					older: [boundary, spanRow(3, "2026-04-01 04:00:00")],
				}),
				{ limit: 3 },
			)
			assert.lengthOf(calls, 2)
			assert.deepStrictEqual(calls[1], {
				startTime: "2026-04-01 00:00:00",
				endTime: "2026-04-01 05:00:00",
				limit: 3,
			})
			assert.deepStrictEqual(
				Arr.map(result.spans, (span) => String(span.spanId)),
				["0000000000000001", "0000000000000002", "0000000000000003"],
			)
		}),
	)

	it.effect("fills the page when several spans share the inclusive split", () =>
		Effect.gen(function* () {
			const boundary = [spanRow(1, "2026-04-01 05:00:00"), spanRow(2, "2026-04-01 05:00:00")]
			const result = yield* run(
				makeExecutor([], {
					recent: boundary,
					older: [
						...boundary,
						spanRow(3, "2026-04-01 04:00:00"),
						spanRow(4, "2026-04-01 03:00:00"),
					],
				}),
				{ limit: 3 },
			)
			assert.deepStrictEqual(
				Arr.map(result.spans, (span) => String(span.spanId)),
				["0000000000000001", "0000000000000002", "0000000000000003"],
			)
			assert.isTrue(result.pagination.hasMore)
			assert.strictEqual(result.pagination.nextOffset, 3)
		}),
	)

	it.effect("pages with offset across both parts", () =>
		Effect.gen(function* () {
			const calls: Array<Call> = []
			const result = yield* run(
				makeExecutor(calls, {
					recent: [spanRow(1, "2026-04-01 05:10:00")],
					older: [spanRow(2, "2026-04-01 04:00:00"), spanRow(3, "2026-04-01 03:00:00")],
				}),
				{ limit: 2, offset: 1 },
			)
			assert.deepStrictEqual(
				Arr.map(result.spans, (span) => String(span.spanId)),
				["0000000000000002", "0000000000000003"],
			)
		}),
	)

	it.effect("pages a deep offset in one SQL query over the whole window", () =>
		Effect.gen(function* () {
			const calls: Array<Call> = []
			yield* run(makeExecutor(calls, { recent: [], older: [] }), { limit: 2, offset: 40 })
			assert.lengthOf(calls, 1)
			assert.deepStrictEqual(calls[0], {
				startTime: "2026-04-01 00:00:00",
				endTime: "2026-04-01 06:00:00",
				limit: 2,
			})
		}),
	)

	it.effect("returns the newest hour with coveredFrom when the older part runs out of time", () =>
		Effect.gen(function* () {
			const calls: Array<Call> = []
			const result = yield* run(
				makeExecutor(calls, { recent: [spanRow(1, "2026-04-01 05:10:00")], older: "timeout" }),
			)
			assert.lengthOf(result.spans, 1)
			assert.strictEqual(result.coveredFrom, "2026-04-01 05:00:00")
		}),
	)

	it.effect("reads a window of an hour or less, or one trace, in one query", () =>
		Effect.gen(function* () {
			const calls: Array<Call> = []
			const executor = makeExecutor(calls, { recent: [], older: [] })
			yield* run(executor, {
				timeRange: { startTime: "2026-04-01 05:30:00", endTime: "2026-04-01 06:00:00" },
			})
			yield* run(executor, { traceId: TRACE_ID })
			assert.lengthOf(calls, 2)
			assert.strictEqual(Arr.getUnsafe(calls, 1).startTime, "2026-04-01 00:00:00")
		}),
	)

	it.effect("normalizes attribute filter modes for span_search and list_traces", () =>
		Effect.gen(function* () {
			const recorded: Array<{ readonly pipe: string; readonly params: Record<string, unknown> }> = []
			const executor: WarehouseExecutorApi = {
				orgId: OrgId.make("org_test"),
				compiledQuery: (compiled) => compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie),
				compiledQueryFirst: (compiled) =>
					compiledQueryOf(compiled).decodeFirstRow([]).pipe(Effect.orDie),
				query: (pipe, params) => {
					recorded.push({ pipe, params })
					return Effect.succeed({ data: [] as ReadonlyArray<never> })
				},
			}
			const window = { startTime: "2026-04-01 05:30:00", endTime: "2026-04-01 06:00:00" }
			yield* searchTraces({
				timeRange: window,
				spanName: "tools/call",
				attributeFilters: [
					{ key: "error.type", value: "rate_limited" },
					{ key: "mcp.session.id", value: "", mode: "exists" },
				],
			}).pipe(Effect.provideService(WarehouseExecutor, executor))
			yield* searchTraces({
				timeRange: window,
				attributeFilters: [
					{ key: "error.type", value: "", mode: "exists" },
					{ key: "span.kind", value: "client" },
				],
				resourceAttributeFilter: { key: "k8s.pod.name", value: "api-1" },
				resourceAttributeFilters: [{ key: "cloud.region", mode: "exists" }],
				anySpanFilters: [
					{ scope: "span", key: "db.system", value: "postgres" },
					{ scope: "resource", key: "k8s.pod.name", value: "pay-1", negated: true },
					{ scope: "span", key: "tags", value: "blue", mode: "has" },
				],
			}).pipe(Effect.provideService(WarehouseExecutor, executor))

			assert.strictEqual(recorded[0]?.pipe, "span_search")
			assert.deepStrictEqual(recorded[0]?.params.attribute_filters, [
				{ key: "error.type", value: "rate_limited", mode: "equals" },
				{ key: "mcp.session.id", value: "", mode: "exists" },
			])
			assert.strictEqual(recorded[1]?.pipe, "list_traces")
			// Root level carries every filter too: the single-filter params took one and dropped the rest.
			assert.deepStrictEqual(recorded[1]?.params.attribute_filters, [
				{ key: "error.type", value: "", mode: "exists" },
				{ key: "span.kind", value: "client", mode: "equals" },
			])
			assert.deepStrictEqual(recorded[1]?.params.resource_attribute_filters, [
				{ key: "k8s.pod.name", value: "api-1", mode: "equals" },
				{ key: "cloud.region", mode: "exists" },
			])
			assert.deepStrictEqual(recorded[1]?.params.any_span_attribute_filters, [
				{ key: "db.system", value: "postgres", mode: "equals" },
				{ key: "tags", value: "blue", mode: "has" },
			])
			assert.deepStrictEqual(recorded[1]?.params.any_span_resource_filters, [
				{ key: "k8s.pod.name", value: "pay-1", negated: true, mode: "equals" },
			])
		}),
	)

	it.effect("refuses any-span filters it cannot serve before any query runs", () =>
		Effect.gen(function* () {
			const calls: Array<Call> = []
			const executor = makeExecutor(calls, { recent: [], older: [] })
			const postgres = { scope: "span" as const, key: "db.system", value: "postgres" }
			const refusal = (input: Partial<SearchTracesInput>) =>
				searchTraces({ timeRange: sixHours, anySpanFilters: [postgres], ...input }).pipe(
					Effect.provideService(WarehouseExecutor, executor),
					Effect.flip,
					Effect.map((error) => error.message),
				)
			assert.include(yield* refusal({ spanName: "checkout" }), "root-level")
			assert.include(
				yield* refusal({
					timeRange: { startTime: "2026-04-01 00:00:00", endTime: "2026-04-02 00:00:01" },
				}),
				"at most 24 hours",
			)
			assert.include(yield* refusal({ anySpanFilters: Arr.replicate(postgres, 5) }), "At most 4")
			assert.include(
				yield* refusal({ anySpanFilters: [{ ...postgres, value: "" }] }),
				"non-empty value",
			)
			assert.lengthOf(calls, 0)
		}),
	)

	it.effect(
		"handles empty or whitespace-only traceId/spanId in span_search without throwing synchronously",
		() =>
			Effect.gen(function* () {
				const calls: Array<Call> = []
				const executor = makeExecutor(calls, {
					recent: [
						{ ...spanRow(1, "2026-04-01 05:59:00"), traceId: "" },
						{ ...spanRow(2, "2026-04-01 05:58:00"), traceId: "   " },
						{ ...spanRow(3, "2026-04-01 05:57:00"), spanId: "" },
						{ ...spanRow(4, "2026-04-01 05:56:00"), spanId: "  \t " },
					],
					older: [],
				})
				const result = yield* run(executor, { limit: 10 })
				assert.lengthOf(result.spans, 2)
				assert.strictEqual(result.spans[0]?.traceId, TRACE_ID)
				assert.isNull(result.spans[0]?.spanId)
				assert.strictEqual(result.spans[1]?.traceId, TRACE_ID)
				assert.isNull(result.spans[1]?.spanId)
			}),
	)

	it.effect("skips empty or whitespace-only traceId rows in root-level list_traces search", () =>
		Effect.gen(function* () {
			const rootRow = (traceId: string, rootSpanId: string) => ({
				traceId,
				startTime: "2026-04-01 05:59:00",
				endTime: "2026-04-01 05:59:01",
				durationMicros: 1_000,
				spanCount: 1,
				services: ["api"],
				rootSpanId,
				rootSpanName: "GET /",
				rootSpanKind: "Server",
				rootSpanStatusCode: "Ok",
				rootSpanStatusMessage: "",
				rootHttpMethod: "GET",
				rootHttpRoute: "/",
				rootHttpStatusCode: "200",
				rootSpanAttributes: "{}",
				rootDeploymentEnv: "",
				rootServiceVersion: "",
				hasError: 0,
			})
			const executor: WarehouseExecutorApi = {
				orgId: OrgId.make("org_test"),
				compiledQuery: (compiled) => compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie),
				compiledQueryFirst: (compiled) =>
					compiledQueryOf(compiled).decodeFirstRow([]).pipe(Effect.orDie),
				query: () => {
					const data: ReadonlyArray<unknown> = [
						rootRow("", "0000000000000001"),
						rootRow("   ", "0000000000000002"),
						rootRow(TRACE_ID, "   "),
					]
					return Effect.succeed({ data: data as ReadonlyArray<never> })
				},
			}
			const result = yield* searchTraces({ timeRange: sixHours, limit: 10 }).pipe(
				Effect.provideService(WarehouseExecutor, executor),
			)
			assert.lengthOf(result.spans, 1)
			assert.strictEqual(result.spans[0]?.traceId, TRACE_ID)
			assert.isNull(result.spans[0]?.spanId)
		}),
	)

	it.effect("preserves hasMore and nextOffset when a full warehouse page contains a blank traceId", () =>
		Effect.gen(function* () {
			const calls: Array<Call> = []
			const spanExecutor = makeExecutor(calls, {
				recent: [
					{ ...spanRow(1, "2026-04-01 05:59:00"), traceId: "" },
					spanRow(2, "2026-04-01 05:58:00"),
				],
				older: [],
			})
			const spanResult = yield* run(spanExecutor, { limit: 2, offset: 0 })
			assert.lengthOf(spanResult.spans, 1)
			assert.isTrue(spanResult.pagination.hasMore)
			assert.strictEqual(spanResult.pagination.nextOffset, 2)

			const rootRow = (traceId: string, rootSpanId: string) => ({
				traceId,
				startTime: "2026-04-01 05:59:00",
				endTime: "2026-04-01 05:59:01",
				durationMicros: 1_000,
				spanCount: 1,
				services: ["api"],
				rootSpanId,
				rootSpanName: "GET /",
				rootSpanKind: "Server",
				rootSpanStatusCode: "Ok",
				rootSpanStatusMessage: "",
				rootHttpMethod: "GET",
				rootHttpRoute: "/",
				rootHttpStatusCode: "200",
				rootSpanAttributes: "{}",
				rootDeploymentEnv: "",
				rootServiceVersion: "",
				hasError: 0,
			})
			const rootExecutor: WarehouseExecutorApi = {
				orgId: OrgId.make("org_test"),
				compiledQuery: (compiled) => compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie),
				compiledQueryFirst: (compiled) =>
					compiledQueryOf(compiled).decodeFirstRow([]).pipe(Effect.orDie),
				query: () => {
					const data: ReadonlyArray<unknown> = [
						rootRow("", "0000000000000001"),
						rootRow(TRACE_ID, "0000000000000002"),
					]
					return Effect.succeed({ data: data as ReadonlyArray<never> })
				},
			}
			const rootResult = yield* searchTraces({ timeRange: sixHours, limit: 2, offset: 0 }).pipe(
				Effect.provideService(WarehouseExecutor, rootExecutor),
			)
			assert.lengthOf(rootResult.spans, 1)
			assert.isTrue(rootResult.pagination.hasMore)
			assert.strictEqual(rootResult.pagination.nextOffset, 2)
		}),
	)

	it.effect(
		"does not collapse distinct blank-spanId rows of the same trace across recent and older slices",
		() =>
			Effect.gen(function* () {
				for (const blankSpanId of ["", "   "]) {
					const calls: Array<Call> = []
					const executor = makeExecutor(calls, {
						recent: [{ ...spanRow(1, "2026-04-01 05:59:00"), spanId: blankSpanId }],
						older: [{ ...spanRow(2, "2026-04-01 03:30:00"), spanId: blankSpanId }],
					})
					const result = yield* run(executor, { limit: 2, offset: 0 })
					assert.lengthOf(result.spans, 2)
					assert.strictEqual(result.spans[0]?.timestamp, "2026-04-01 05:59:00")
					assert.strictEqual(result.spans[1]?.timestamp, "2026-04-01 03:30:00")
				}
			}),
	)

	it.effect("trims padded traceId and spanId values instead of dropping rows", () =>
		Effect.gen(function* () {
			const calls: Array<Call> = []
			const executor = makeExecutor(calls, {
				recent: [
					{
						...spanRow(1, "2026-04-01 05:59:00"),
						traceId: `  ${TRACE_ID}  `,
						spanId: "  0000000000000001  ",
					},
				],
				older: [],
			})
			const result = yield* run(executor, { limit: 5, offset: 0 })
			assert.lengthOf(result.spans, 1)
			assert.strictEqual(result.spans[0]?.traceId, TRACE_ID)
			assert.strictEqual(result.spans[0]?.spanId, "0000000000000001")
		}),
	)
})
