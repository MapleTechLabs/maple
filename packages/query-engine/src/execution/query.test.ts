import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema, Array as Arr, String as Str, Option } from "effect"
import { WarehouseQueryRequest } from "@maple/domain/http/warehouse"
import { rawCompiledQuery } from "../ch"
import { makeQueries } from "./query"
import { makeWarehouseExecutor } from "./executor"
import type { WarehouseExecutorDeps } from "./ports"
import { tenant, clickhouseConfig, untaggedCompiled, makeRecordingDeps } from "./executor-test-support"

describe("makeWarehouseExecutor compiled-query defaults", () => {
	it.effect("defaults the profile to 'aggregation' when none is passed", () =>
		Effect.gen(function* () {
			const sqls: Array<string> = []
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config: clickhouseConfig, clientCacheKey: "read:org_test" }, sqls),
			)
			yield* executor.compiledQuery(tenant, untaggedCompiled, { context: "test" })
			// aggregation = { maxExecutionTime: 30, maxMemoryUsage: 4GB }; previously a
			// profile-less call emitted no SETTINGS clause at all.
			assert.isTrue(Str.includes("max_execution_time=30")(Option.getOrThrow(Arr.head(sqls))))
			assert.isTrue(Str.includes("max_memory_usage=4000000000")(Option.getOrThrow(Arr.head(sqls))))
		}),
	)

	it.effect("an explicit profile still wins over the default", () =>
		Effect.gen(function* () {
			const sqls: Array<string> = []
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config: clickhouseConfig, clientCacheKey: "read:org_test" }, sqls),
			)
			yield* executor.compiledQuery(tenant, untaggedCompiled, { context: "test", profile: "list" })
			assert.isTrue(Str.includes("max_execution_time=15")(Option.getOrThrow(Arr.head(sqls))))
			assert.isFalse(Str.includes("max_execution_time=30")(Option.getOrThrow(Arr.head(sqls))))
		}),
	)

	it.effect("applies the profile budget after a statement's own SETTINGS", () =>
		Effect.gen(function* () {
			const sqls: Array<string> = []
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config: clickhouseConfig, clientCacheKey: "read:org_test" }, sqls),
			)
			const withOwnSettings = rawCompiledQuery<{ readonly c: number }>({
				reason: "test-fixture",
				justification: "Synthetic SQL asserting executor/compile behaviour, not a product query.",
				sql: "SELECT count() AS c FROM traces WHERE OrgId = 'org_test'\nSETTINGS max_execution_time=900",
				tenantScope: "single-tenant",
			})
			yield* executor.compiledQuery(tenant, withOwnSettings, { context: "test", profile: "list" })
			const sql = sqls[0] ?? ""
			// ClickHouse applies the last occurrence, so the profile's value must follow.
			assert.match(sql, /SETTINGS max_execution_time=900, .*max_execution_time=15/)
		}),
	)

	it.effect("decodes only the requested rows when a later row is invalid", () =>
		Effect.gen(function* () {
			const executor = makeQueries(
				() => Effect.succeed([{ c: "7" }, { c: "invalid" }]),
				() => Effect.die("unexpected capability lookup"),
			)
			const input = rawCompiledQuery<{ readonly c: number }>({
				reason: "test-fixture",
				justification: "Compare first-row and full-result decoding for the same response.",
				sql: "SELECT Duration AS c FROM traces WHERE OrgId = 'org_test'",
				tenantScope: "single-tenant",
				rowSchema: Schema.Struct({ c: Schema.FiniteFromString }),
			})
			assert.deepStrictEqual(yield* executor.compiledQueryFirst(tenant, input), Option.some({ c: 7 }))
			const error = yield* Effect.flip(executor.compiledQuery(tenant, input))
			assert.strictEqual(error._tag, "@maple/http/errors/WarehouseResultDecodeError")
		}),
	)

	it.effect("reports the caller's context as pipeName when row decode fails", () =>
		Effect.gen(function* () {
			const badRowDeps: WarehouseExecutorDeps = {
				createClient: () =>
					Effect.succeed({
						sql: () => Effect.succeed({ data: [{ c: "not-a-number" }] }),
						insert: () => Effect.void,
					}),
				resolveRoute: () =>
					Effect.succeed({
						source: "managed" as const,
						config: clickhouseConfig,
						clientCacheKey: "read:org_test",
					}),
			}
			const withSchema = rawCompiledQuery<{ readonly c: number }>({
				reason: "test-fixture",
				justification: "Synthetic SQL asserting executor/compile behaviour, not a product query.",
				sql: "SELECT count() AS c FROM traces WHERE OrgId = 'org_test'\nFORMAT JSON",
				tenantScope: "single-tenant",
				rowSchema: Schema.Struct({ c: Schema.Number }),
			})
			const executor = makeWarehouseExecutor(badRowDeps)
			const error = yield* executor
				.compiledQuery(tenant, withSchema, { context: "serviceOverview" })
				.pipe(Effect.flip)
			assert.strictEqual(error._tag, "@maple/http/errors/WarehouseResultDecodeError")
			if (error._tag !== "@maple/http/errors/WarehouseResultDecodeError") return
			// The real query identity, not the old constant "compiledQuery".
			assert.strictEqual(error.pipeName, "serviceOverview")
		}),
	)
})

// Pipes are a wire contract: rows are decoded (validated) and then encoded back,
// so a `DateTime.Utc` column reaches pipe readers as the warehouse string. The
// observability layer (error_detail, search_traces) reads pipe rows as strings.
describe("makeWarehouseExecutor pipe rows", () => {
	const pipeDeps = (row: Record<string, unknown>): WarehouseExecutorDeps => ({
		createClient: () =>
			Effect.succeed({ sql: () => Effect.succeed({ data: [row] }), insert: () => Effect.void }),
		resolveRoute: () =>
			Effect.succeed({
				source: "managed" as const,
				config: clickhouseConfig,
				clientCacheKey: "read:org_test",
			}),
	})
	const window = { start_time: "2026-10-08 00:00:00", end_time: "2026-10-08 23:59:59" }

	it.effect("returns list_logs timestamps as strings", () =>
		Effect.gen(function* () {
			const executor = makeWarehouseExecutor(
				pipeDeps({
					timestamp: "2026-10-08 10:00:00.123456789",
					exactTimestamp: "2026-10-08 10:00:00.123456789",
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
				}),
			).asExecutor(tenant)
			const { data } = yield* executor.query("list_logs", window)
			assert.strictEqual(typeof data[0]?.timestamp, "string")
			assert.strictEqual(data[0]?.timestamp, "2026-10-08 10:00:00.123")
		}),
	)

	it.effect("returns span_search timestamps as strings", () =>
		Effect.gen(function* () {
			const executor = makeWarehouseExecutor(
				pipeDeps({
					traceId: "t",
					spanId: "s",
					spanName: "GET /",
					serviceName: "api",
					durationMs: 1,
					statusCode: "Ok",
					statusMessage: "",
					spanAttributes: {},
					resourceAttributes: {},
					timestamp: "2026-10-08 10:00:00.123456789",
				}),
			).asExecutor(tenant)
			const { data } = yield* executor.query("span_search", window)
			assert.strictEqual(typeof data[0]?.timestamp, "string")
		}),
	)

	it.effect("applies the default aggregation cost profile on WarehouseQueryService.query", () =>
		Effect.gen(function* () {
			const sqls: Array<string> = []
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config: clickhouseConfig, clientCacheKey: "read:org_test" }, sqls),
			)
			yield* executor.query(
				tenant,
				new WarehouseQueryRequest({
					pipeName: "list_logs",
					params: window,
				}),
			)
			const sql = Option.getOrThrow(
				Arr.findFirst(sqls, (candidate) => Str.includes("FROM logs")(candidate)),
			)
			assert.include(sql, "max_execution_time=30")
			assert.include(sql, "max_memory_usage=4000000000")
		}),
	)
})

describe("compiled query scope", () => {
	it.effect("rejects scope mismatches before executing SQL", () =>
		Effect.gen(function* () {
			const queries = makeQueries(
				() => Effect.die("unexpected SQL"),
				() => Effect.die("unexpected probe"),
			)
			const cross = rawCompiledQuery({
				sql: "SELECT count() FROM logs",
				tenantScope: "cross-tenant",
				reason: "test-fixture",
				justification: "Exercise both sides of the tenant scope gate.",
			})
			const single = yield* Effect.flip(queries.compiledQuery(tenant, cross))
			const bounded = yield* Effect.flip(
				queries.compiledQueryBounded(tenant, cross, {
					responseLimits: { maxRows: 1, maxBytes: 100 },
				}),
			)
			const all = yield* Effect.flip(
				queries.crossOrgQuery(tenant, untaggedCompiled, { justification: "scope test" }),
			)
			for (const error of [single, bounded, all])
				assert.strictEqual(error._tag, "@maple/http/errors/WarehouseScopeError")
		}),
	)
})
