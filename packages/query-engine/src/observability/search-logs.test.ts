import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Order, Schema, Array as Arr, Option, Record as Rec } from "effect"
import { OrgId } from "@maple/primitives"
import { WarehouseQuotaExceededError } from "@maple/domain/http/warehouse-errors"
import { compareLogPatterns } from "./compare-log-patterns"
import { mineLogPatterns } from "./mine-log-patterns"
import { searchLogs } from "./search-logs"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { WarehouseExecutorApi } from "./WarehouseExecutor"
import { compilePipeQuery as lowerPipeQuery } from "../ch/pipe-dispatch"
import { compiledQueryOf } from "../execution/compiled-input"

/** Lower and compile in one step; a fixture that will not compile should fail. */
const compilePipeQuery = (...args: Parameters<typeof lowerPipeQuery>) => {
	const lowered = lowerPipeQuery(...args)
	return lowered === undefined ? undefined : Effect.runSync(lowered)
}

const asOrgId = Schema.decodeUnknownSync(OrgId)

interface CapturedCalls {
	pipeCalls: Array<{
		pipe: string
		params: Record<string, unknown>
		options: { settings?: { maxBlockSize?: number } | undefined } | undefined
	}>
}

const makeMockExecutor = (captured: CapturedCalls): WarehouseExecutorApi => ({
	orgId: OrgId.make("org_test"),
	compiledQuery: (compiled) => compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie),
	compiledQueryFirst: (compiled) => compiledQueryOf(compiled).decodeFirstRow([]).pipe(Effect.orDie),
	query: (
		pipe: string,
		params: Record<string, unknown>,
		options?: { settings?: { maxBlockSize?: number } | undefined },
	) => {
		captured.pipeCalls.push({ pipe, params, options })
		return Effect.succeed({ data: [] as ReadonlyArray<never> })
	},
})

const makeLayer = (executor: WarehouseExecutorApi) => Layer.succeed(WarehouseExecutor, executor)

const timeRange = { startTime: "2026-04-01 00:00:00", endTime: "2026-04-02 00:00:00" }

describe("searchLogs", () => {
	it.effect(
		"forwards `search` under the `search` key the dispatch reads (regression: was `body_search`)",
		() =>
			Effect.gen(function* () {
				const captured: CapturedCalls = { pipeCalls: [] }

				yield* searchLogs({ timeRange, search: "boom" }).pipe(
					Effect.provide(makeLayer(makeMockExecutor(captured))),
				)

				const list = Option.getOrThrow(
					Arr.findFirst(captured.pipeCalls, (c) => c.pipe === "list_logs"),
				)
				const count = Option.getOrThrow(
					Arr.findFirst(captured.pipeCalls, (c) => c.pipe === "logs_count"),
				)
				assert.isDefined(list)
				assert.isDefined(count)

				// The dispatch reads `str("search")`; emitting `body_search` would be
				// silently dropped. Assert the canonical key is present and the stale
				// key is absent on BOTH pipe calls.
				assert.strictEqual(list.params.search, "boom")
				assert.isUndefined(list.params.body_search)
				assert.strictEqual(count.params.search, "boom")
				assert.isUndefined(count.params.body_search)

				// Body search reads the wide Body column — both calls must carry the
				// block-size guardrail (see WarehouseQuerySettings.maxBlockSize).
				assert.strictEqual(list.options?.settings?.maxBlockSize, 512)
				assert.strictEqual(count.options?.settings?.maxBlockSize, 512)
			}),
	)

	it.effect("the forwarded params compile into a `Body ILIKE` filter on both pipes", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }

			yield* searchLogs({ timeRange, search: "boom" }).pipe(
				Effect.provide(makeLayer(makeMockExecutor(captured))),
			)

			// Feed the exact params searchLogs produced through the real dispatcher —
			// proves the free-text filter reaches the compiled SQL end-to-end.
			for (const pipe of ["list_logs", "logs_count"] as const) {
				const call = Option.getOrThrow(Arr.findFirst(captured.pipeCalls, (c) => c.pipe === pipe))
				const compiled = compilePipeQuery(pipe, { ...call.params, org_id: asOrgId("org_test") })
				assert.isDefined(compiled)
				assert.include(compiled.sql, "Body ILIKE '%boom%'")
			}
		}),
	)

	it.effect("omits the search filter entirely when no search term is given", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }

			yield* searchLogs({ timeRange }).pipe(Effect.provide(makeLayer(makeMockExecutor(captured))))

			for (const call of captured.pipeCalls) {
				assert.isUndefined(call.params.search)
				assert.isUndefined(call.params.body_search)
				assert.isUndefined(call.options?.settings)
				const compiled = compilePipeQuery(call.pipe, { ...call.params, org_id: asOrgId("org_test") })
				assert.notInclude(compiled!.sql, "Body ILIKE")
			}
		}),
	)

	it.effect("keeps the page when the exact count runs out of time, with the total as a lower bound", () =>
		Effect.gen(function* () {
			const row = {
				timestamp: "2026-04-01 10:00:00",
				exactTimestamp: "2026-04-01 10:00:00.000000000",
				severityText: "ERROR",
				severityNumber: 17,
				serviceName: "api",
				body: "request failed",
				traceId: "t1",
				spanId: "s1",
				recordIdentity: "r1",
				logAttributes: "{}",
				resourceAttributes: "{}",
			}
			const page: ReadonlyArray<unknown> = [row]
			const countTimesOut: WarehouseExecutorApi = {
				...makeMockExecutor({ pipeCalls: [] }),
				query: (pipe: string) =>
					pipe === "logs_count"
						? Effect.fail(
								new WarehouseQuotaExceededError({
									message: "Warehouse query logs_count exceeded 10000ms client timeout",
									pipeName: "logs_count",
									setting: "max_execution_time",
								}),
							)
						: Effect.succeed({ data: page as ReadonlyArray<never> }),
			}

			const result = yield* searchLogs({ timeRange, search: "failed", offset: 10, limit: 1 }).pipe(
				Effect.provide(makeLayer(countTimesOut)),
			)

			assert.lengthOf(result.logs, 1)
			assert.strictEqual(result.total, 11)
			assert.isTrue(result.totalIsLowerBound)
			assert.isTrue(result.pagination.hasMore)
		}),
	)

	it.effect("names an event by its event name and leaves an ordinary log without one", () =>
		Effect.gen(function* () {
			const base = {
				timestamp: "2026-04-01 10:00:00",
				exactTimestamp: "2026-04-01 10:00:00.000000000",
				severityText: "INFO",
				severityNumber: 9,
				serviceName: "checkout",
				traceId: "",
				spanId: "",
				resourceAttributes: "{}",
			}
			const page: ReadonlyArray<unknown> = [
				{
					...base,
					body: "",
					recordIdentity: "r1",
					logAttributes: JSON.stringify({
						"event.name": "checkout.order.placed",
						"order.id": "o1",
					}),
				},
				{ ...base, body: "GET /cart 200", recordIdentity: "r2", logAttributes: "{}" },
				// An empty name is an ordinary log: the gateway writes no attribute for it.
				{ ...base, body: "tick", recordIdentity: "r3", logAttributes: '{"event.name":""}' },
			]
			const withPage: WarehouseExecutorApi = {
				...makeMockExecutor({ pipeCalls: [] }),
				query: (pipe: string) =>
					Effect.succeed({
						data: (pipe === "logs_count" ? [{ total: 3 }] : page) as ReadonlyArray<never>,
					}),
			}

			const result = yield* searchLogs({ timeRange }).pipe(Effect.provide(makeLayer(withPage)))

			assert.deepStrictEqual(
				Arr.map(result.logs, (log) => log.eventName),
				["checkout.order.placed", undefined, undefined],
			)
			assert.notProperty(result.logs[1], "eventName")
			// The name is not a cause-bearing attribute: it does not leak into keyAttributes.
			assert.deepStrictEqual(result.logs[0]?.keyAttributes, {})
		}),
	)

	// A filter one query of a read drops makes its count, or one side of a comparison, a lie.
	describe("every filter reaches every pipe of a log read", () => {
		const filters = {
			service: "api",
			minSeverity: 13,
			environment: "production",
			attributeFilters: [{ key: "event.name", value: "cart.checkout", mode: "equals" as const }],
			resourceAttributeFilters: [{ key: "k8s.pod.name", value: "api-7d9", mode: "equals" as const }],
		}
		const reads = {
			searchLogs: {
				run: Effect.asVoid(searchLogs({ timeRange, ...filters })),
				pipes: ["list_logs", "logs_count"],
			},
			mineLogPatterns: {
				run: Effect.asVoid(mineLogPatterns({ timeRange, ...filters })),
				pipes: ["list_log_pattern_samples"],
			},
			compareLogPatterns: {
				run: Effect.asVoid(
					compareLogPatterns({
						before: timeRange,
						after: { startTime: "2026-04-02 00:00:00", endTime: "2026-04-03 00:00:00" },
						...filters,
					}),
				),
				pipes: ["list_log_pattern_samples", "list_log_pattern_samples", "logs_count", "logs_count"],
			},
		}

		Arr.forEach(Rec.toEntries(reads), ([name, read]) => {
			it.effect(`${name} forwards them, and they compile into the SQL`, () =>
				Effect.gen(function* () {
					const captured: CapturedCalls = { pipeCalls: [] }
					yield* read.run.pipe(Effect.provide(makeLayer(makeMockExecutor(captured))))

					assert.deepStrictEqual(
						Arr.sort(
							Arr.map(captured.pipeCalls, (c) => c.pipe),
							Order.String,
						),
						Arr.sort(read.pipes, Order.String),
					)
					Arr.forEach(captured.pipeCalls, (call) => {
						const compiled = compilePipeQuery(call.pipe, {
							...call.params,
							org_id: asOrgId("org_test"),
						})
						assert.isDefined(compiled)
						assert.include(compiled.sql, "ServiceName = 'api'")
						assert.include(compiled.sql, "SeverityNumber >= 13")
						assert.include(compiled.sql, "'production'")
						assert.include(compiled.sql, "LogAttributes['event.name'] = 'cart.checkout'")
						assert.include(compiled.sql, "ResourceAttributes['k8s.pod.name'] = 'api-7d9'")
					})
				}),
			)
		})
	})

	describe("returned page", () => {
		const row = {
			timestamp: "2026-04-01 10:00:00",
			exactTimestamp: "2026-04-01 10:00:00.000000000",
			severityText: "ERROR",
			severityNumber: 17,
			serviceName: "api",
			body: "request failed",
			traceId: "t1",
			spanId: "s1",
			recordIdentity: "r1",
			logAttributes: JSON.stringify({ requestId: "req-1", "exception.type": "Boom", empty: "" }),
			resourceAttributes: JSON.stringify({ "k8s.pod.name": "api-7d9" }),
		}
		const withRow: WarehouseExecutorApi = {
			...makeMockExecutor({ pipeCalls: [] }),
			query: (pipe: string) => {
				const data: ReadonlyArray<unknown> = pipe === "list_logs" ? [row] : [{ total: "2" }]
				return Effect.succeed({ data: data as ReadonlyArray<never> })
			},
		}

		it.effect("stops at the exact total even when the last page is full", () =>
			Effect.gen(function* () {
				const page = (offset: number) =>
					searchLogs({ timeRange, limit: 1, offset }).pipe(Effect.provide(makeLayer(withRow)))
				assert.isTrue((yield* page(0)).pagination.hasMore)
				assert.isFalse((yield* page(1)).pagination.hasMore)
			}),
		)

		it.effect("keeps only the error-carrying keys by default", () =>
			Effect.gen(function* () {
				const result = yield* searchLogs({ timeRange }).pipe(Effect.provide(makeLayer(withRow)))
				const [entry] = result.logs
				assert.deepStrictEqual(entry, {
					timestamp: "2026-04-01 10:00:00",
					severityText: "ERROR",
					serviceName: "api",
					body: "request failed",
					traceId: "t1",
					spanId: "s1",
					keyAttributes: { "exception.type": "Boom" },
				})
			}),
		)

		it.effect("returns every non-empty attribute when asked", () =>
			Effect.gen(function* () {
				const result = yield* searchLogs({ timeRange, includeAttributes: true }).pipe(
					Effect.provide(makeLayer(withRow)),
				)
				assert.deepStrictEqual(result.logs[0]?.attributes, {
					requestId: "req-1",
					"exception.type": "Boom",
				})
				assert.deepStrictEqual(result.logs[0]?.resourceAttributes, { "k8s.pod.name": "api-7d9" })
			}),
		)
	})
})
