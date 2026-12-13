import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, DateTime, Duration, Effect, Exit, Fiber, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import type { CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import {
	ErrorsByTypeRequest,
	ListLogsRequest,
	QueryEngineTimeoutError,
	type TenantContext,
} from "@maple/domain/http"
import { OrgId, UserId } from "@maple/primitives"
import { defineQuery, makeTimeBucketQueryCachePolicy, Queries } from "@maple/query-engine/registry"
import { baselineWarehouseCapabilities, type WarehouseCapabilities } from "@maple/query-engine"
import { makeWarehouseServiceStub } from "@maple/backend/testing/warehouse-test-support"
import type { QueryEngineServiceApi } from "@maple/backend/services/warehouse/QueryEngineService"
import { makeQueryRunners } from "./query-runner"
import { at } from "../testing/indexed"

const tenant: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_query_runner"),
	userId: Schema.decodeSync(UserId)("user_query_runner"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const warehouse = makeWarehouseServiceStub({
	compiledQuery: ((_tenant: unknown, compiled: unknown) =>
		Effect.gen(function* () {
			// SAFETY: the runner hands the stub the definition's unrun compile.
			const query = yield* compiled as Effect.Effect<CompiledQuery<unknown>>
			return yield* query.decodeRows([
				{
					fingerprintHash: "42",
					errorLabel: "Error",
					sampleMessage: "boom",
					count: "3",
					affectedServicesCount: "1",
					serviceNames: ["api"],
					firstSeen: "2024-01-01 10:00:00",
					lastSeen: "2024-01-01 11:30:05",
				},
			])
		})) as never,
})

/** A cache whose hit is the value after a JSON round trip, as the Workers backend returns it. */
const jsonCache = {
	cachedDirect: <A, E>(
		_tenant: unknown,
		_route: string,
		_payload: unknown,
		effect: Effect.Effect<A, E>,
		_policy?: unknown,
		schema?: Schema.Codec<A, unknown>,
	) =>
		Effect.gen(function* () {
			const value = yield* effect
			// Without a codec the hit would carry ISO strings where the miss had `DateTime.Utc`.
			if (schema === undefined) return yield* Effect.die("direct cache entry without a codec")
			const stored = JSON.parse(
				JSON.stringify(yield* Schema.encodeEffect(schema)(value).pipe(Effect.orDie)),
			)
			return yield* Schema.decodeUnknownEffect(schema)(stored).pipe(Effect.orDie)
		}),
}

describe("makeQueryRunners", () => {
	it.effect("keeps DateTime.Utc rows intact across the direct cache's JSON round trip", () =>
		Effect.gen(function* () {
			// SAFETY: the runner only calls `cachedDirect`.
			const queryEngine = jsonCache as unknown as QueryEngineServiceApi
			const { runQuery } = makeQueryRunners({ warehouse, queryEngine })
			const payload = Schema.decodeSync(ErrorsByTypeRequest)({
				startTime: "2024-01-01 00:00:00",
				endTime: "2024-01-02 00:00:00",
			})
			const row = at(yield* runQuery(Queries.errorsByType, tenant, payload), 0)
			expect(DateTime.isDateTime(row?.firstSeen)).toBe(true)
			expect(DateTime.formatIso(row.lastSeen)).toBe("2024-01-01T11:30:05.000Z")
		}),
	)

	it.effect("keeps a capability-aware definition's DateTime.Utc rows intact too", () =>
		Effect.gen(function* () {
			const logsWarehouse = makeWarehouseServiceStub({
				compiledQueryWithCapabilities: ((_tenant: unknown, compile: unknown) =>
					Effect.gen(function* () {
						// SAFETY: a capability-aware definition hands the stub its compile function.
						const build = compile as (
							capabilities: WarehouseCapabilities,
						) => Effect.Effect<CompiledQuery<unknown>>
						const query = yield* build(baselineWarehouseCapabilities())
						return yield* query.decodeRows([
							{
								timestamp: "2024-01-01 10:00:00.123456789",
								exactTimestamp: "2024-01-01 10:00:00.123456789",
								severityText: "INFO",
								severityNumber: 9,
								serviceName: "api",
								body: "hello",
								traceId: "",
								spanId: "",
								scopeName: "",
								scopeVersion: "",
								recordIdentity: "00112233445566778899AABBCCDDEEFF",
								logAttributes: "{}",
								resourceAttributes: "{}",
							},
						])
					})) as never,
			})
			// SAFETY: the runner only calls `cachedDirect`.
			const queryEngine = jsonCache as unknown as QueryEngineServiceApi
			const { runQuery } = makeQueryRunners({ warehouse: logsWarehouse, queryEngine })
			const payload = new ListLogsRequest({
				startTime: "2024-01-01 00:00:00",
				endTime: "2024-01-02 00:00:00",
			})
			const row = at(yield* runQuery(Queries.listLogs, tenant, payload), 0)
			expect(DateTime.formatIso(row.timestamp)).toBe("2024-01-01T10:00:00.123Z")
			expect(row.exactTimestamp).toBe("2024-01-01 10:00:00.123456789")
		}),
	)

	it.effect("routes time-buckets cache policies through cachedDirect using their fallback policy", () =>
		Effect.gen(function* () {
			const fallbackPolicy = makeTimeBucketQueryCachePolicy<ErrorsByTypeRequest>({
				identity: (p) => ({ startTime: p.startTime }),
				fallback: { ttlSeconds: 45, snapWindowSeconds: 15, version: 2 },
			})
			const def = defineQuery({
				...Queries.errorsByType,
				id: "test.time_buckets",
				cache: fallbackPolicy,
			})
			const calls: Array<{ readonly route: string; readonly policy: unknown }> = []
			const trackingCache = {
				cachedDirect: <A, E>(
					tenantArg: unknown,
					route: string,
					payloadArg: unknown,
					effect: Effect.Effect<A, E>,
					policy?: unknown,
					schema?: Schema.Codec<A, unknown>,
				) => {
					calls.push({ route, policy })
					return jsonCache.cachedDirect(tenantArg, route, payloadArg, effect, policy, schema)
				},
			}
			// SAFETY: the runner only calls `cachedDirect`.
			const queryEngine = trackingCache as unknown as QueryEngineServiceApi
			const { runQuery } = makeQueryRunners({ warehouse, queryEngine })
			const payload = Schema.decodeSync(ErrorsByTypeRequest)({
				startTime: "2024-01-01 00:00:00",
				endTime: "2024-01-02 00:00:00",
			})
			const rows = yield* runQuery(def, tenant, payload)
			expect(rows).toHaveLength(1)
			expect(DateTime.isDateTime(at(rows, 0).firstSeen)).toBe(true)
			expect(calls).toHaveLength(1)
			expect(at(calls, 0).route).toBe("test.time_buckets")
			expect(at(calls, 0).policy).toEqual(fallbackPolicy.fallback)
		}),
	)

	it.effect("applies withTimeout when a query definition disables caching (cache: undefined)", () =>
		Effect.gen(function* () {
			let cachedDirectCalled = false
			const stubCache = {
				cachedDirect: () => {
					cachedDirectCalled = true
					return Effect.die("cachedDirect should not be called when cache is undefined")
				},
			}
			const neverWarehouse = makeWarehouseServiceStub({
				compiledQuery: () => Effect.never,
			})
			const def = defineQuery({
				...Queries.errorsByType,
				id: "test.uncached",
				cache: undefined,
			})
			// SAFETY: the runner only calls `cachedDirect`.
			const queryEngine = stubCache as unknown as QueryEngineServiceApi
			const { runQuery } = makeQueryRunners({ warehouse: neverWarehouse, queryEngine })
			const payload = Schema.decodeSync(ErrorsByTypeRequest)({
				startTime: "2024-01-01 00:00:00",
				endTime: "2024-01-02 00:00:00",
			})
			const fiber = yield* Effect.forkChild(runQuery(def, tenant, payload))
			yield* TestClock.adjust(Duration.seconds(31))
			const exit = yield* Fiber.await(fiber)
			expect(cachedDirectCalled).toBe(false)
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) {
				const error = Arr.findFirst(exit.cause.reasons, (r) => r._tag === "Fail")
				expect(Option.isSome(error)).toBe(true)
				if (Option.isSome(error) && error.value._tag === "Fail") {
					expect(error.value.error).toBeInstanceOf(QueryEngineTimeoutError)
				}
			}
		}),
	)
})
