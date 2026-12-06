import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema } from "effect"
import type { CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import { ErrorsByTypeRequest, ListLogsRequest, type TenantContext } from "@maple/domain/http"
import { OrgId, UserId } from "@maple/primitives"
import {
	defineQuery,
	Queries,
	resolveQueryDefinitionCache,
} from "@maple/query-engine/registry"
import { Queries as BackendQueries } from "./registry"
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

	it.effect("compiles once on a cold miss and zero times on subsequent cache hits", () =>
		Effect.gen(function* () {
			let compileCalls = 0
			let warehouseCalls = 0
			const def = defineQuery({
				id: "countedErrorsByType",
				profile: "aggregation",
				cache: 60,
				compile: (payload: ErrorsByTypeRequest, orgId, capabilities) => {
					compileCalls++
					return Queries.errorsByType.compile(payload, orgId, capabilities)
				},
			})
			const countingWarehouse = makeWarehouseServiceStub({
				compiledQuery: ((_tenant: unknown, compiled: unknown) =>
					Effect.gen(function* () {
						warehouseCalls++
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

			let cachedValue: unknown
			const statefulCache = {
				cachedDirect: <A, E>(
					_tenant: unknown,
					_route: string,
					_payload: unknown,
					effect: Effect.Effect<A, E>,
					_policy?: unknown,
					schema?: Schema.Codec<A, unknown>,
				) =>
					Effect.gen(function* () {
						if (schema === undefined) return yield* Effect.die("missing codec")
						if (cachedValue !== undefined) {
							return yield* Schema.decodeEffect(schema)(cachedValue).pipe(Effect.orDie)
						}
						const value = yield* effect
						cachedValue = JSON.parse(
							JSON.stringify(yield* Schema.encodeEffect(schema)(value).pipe(Effect.orDie)),
						)
						return value
					}),
			}

			// SAFETY: the runner only calls `cachedDirect`.
			const queryEngine: QueryEngineServiceApi = statefulCache as never
			const { runQuery } = makeQueryRunners({
				warehouse: countingWarehouse,
				queryEngine,
			})
			const payload = Schema.decodeSync(ErrorsByTypeRequest)({
				startTime: "2024-01-01 00:00:00",
				endTime: "2024-01-02 00:00:00",
			})

			// Cold miss: compiles ONCE (reused for warehouse execution), not twice.
			const first = yield* runQuery(def, tenant, payload)
			expect(compileCalls).toBe(1)
			expect(warehouseCalls).toBe(1)
			expect(DateTime.isDateTime(first[0]?.firstSeen)).toBe(true)

			// Cache hit: zero additional compiles and zero warehouse calls.
			const second = yield* runQuery(def, tenant, payload)
			expect(compileCalls).toBe(1)
			expect(warehouseCalls).toBe(1)
			expect(DateTime.isDateTime(second[0]?.firstSeen)).toBe(true)
		}),
	)

	it("uses timeRangeCache on time-windowed backend registry queries instead of flat 15s", () => {
		const nowMs = Date.parse("2024-01-02T00:00:00.000Z")
		const resolved = resolveQueryDefinitionCache(
			BackendQueries.cloudflareInfraZoneCounters,
			{
				startTime: "2024-01-01 00:00:00",
				endTime: "2024-01-02 00:00:00",
			},
			nowMs,
		)
		expect(resolved).toEqual({ version: 1, ttlSeconds: 300, snapWindowSeconds: 300 })
	})
})
