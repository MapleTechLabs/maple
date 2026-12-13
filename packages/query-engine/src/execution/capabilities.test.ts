import { assert, describe, it } from "@effect/vitest"
import { Duration, Effect, Fiber, Ref, Array as Arr, String as Str, Option } from "effect"
import { TestClock } from "effect/testing"
import { WarehouseQueryRequest } from "@maple/domain/http/warehouse"
import { rawCompiledQuery } from "../ch"
import { logBodySearchMode, type WarehouseCapabilities } from "../capabilities"
import { makeCapabilities } from "./capabilities"
import { makeWarehouseExecutor } from "./executor"
import { warehouseDriverFailure } from "./driver-error"
import { tenant, clickhouseConfig, tinybirdGatewayConfig, chdbConfig } from "./executor-test-support"

describe("makeWarehouseExecutor capability-aware compilation", () => {
	it.effect("selects a live-index plan, enables the verified setting, and caches metadata", () =>
		Effect.gen(function* () {
			const sqls: string[] = []
			let metadataQueries = 0
			const executor = makeWarehouseExecutor({
				createClient: () =>
					Effect.succeed({
						sql: (statement) =>
							Effect.try({
								try: () => {
									const sql = statement.text
									sqls.push(sql)
									if (Str.includes("SELECT version()")(sql)) {
										metadataQueries += 1
										return { data: [{ version: "26.2.1" }] }
									}
									if (Str.includes("system.data_skipping_indices")(sql)) {
										return {
											data: [
												{
													table: "logs",
													name: "idx_lower_body_text",
													type: "text",
													expression: "lower(Body)",
												},
											],
										}
									}
									if (Str.includes("system.settings")(sql)) {
										return { data: [{ name: "enable_full_text_index", value: "0" }] }
									}
									if (Str.includes("system.")(sql)) return { data: [] }
									return { data: [] }
								},
								catch: warehouseDriverFailure,
							}),
						insert: () => Effect.void,
					}),
				resolveRoute: () =>
					Effect.succeed({
						source: "org-byo" as const,
						config: clickhouseConfig,
						clientCacheKey: "read:org_test",
					}),
			})

			const factory = (capabilities: WarehouseCapabilities) =>
				Effect.succeed(
					rawCompiledQuery<{ readonly c: number }>({
						reason: "test-fixture",
						justification:
							"Synthetic SQL asserting executor/compile behaviour, not a product query.",
						sql: `SELECT count() AS c FROM logs WHERE OrgId = 'org_test' AND '${logBodySearchMode(capabilities)}' = 'text' FORMAT JSON`,
						tenantScope: "single-tenant",
					}),
				)

			yield* executor.compiledQuery(tenant, factory, { context: "capability-test" })
			yield* executor.compiledQuery(tenant, factory, { context: "capability-test" })

			assert.strictEqual(metadataQueries, 1)
			const executed = Arr.filter(sqls, (sql) => Str.includes("FROM logs WHERE")(sql))
			assert.lengthOf(executed, 2)
			assert.isTrue(Arr.every(executed, (sql) => Str.includes("'text' = 'text'")(sql)))
			assert.isTrue(Arr.every(executed, (sql) => Str.includes("enable_full_text_index=1")(sql)))
		}),
	)

	it.effect("falls back to the conservative plan when metadata access is denied", () =>
		Effect.gen(function* () {
			const executed: string[] = []
			const executor = makeWarehouseExecutor({
				createClient: () =>
					Effect.succeed({
						sql: (statement) =>
							Effect.try({
								try: () => {
									const sql = statement.text
									if (
										Str.includes("system.")(sql) ||
										Str.includes("SELECT version()")(sql)
									) {
										throw new Error("ACCESS_DENIED")
									}
									executed.push(sql)
									return { data: [] }
								},
								catch: warehouseDriverFailure,
							}),
						insert: () => Effect.void,
					}),
				resolveRoute: () =>
					Effect.succeed({
						source: "org-byo" as const,
						config: clickhouseConfig,
						clientCacheKey: "read:org_test",
					}),
			})

			yield* executor.compiledQuery(
				tenant,
				(capabilities) =>
					Effect.succeed(
						rawCompiledQuery<{ readonly c: number }>({
							reason: "test-fixture",
							justification:
								"Synthetic SQL asserting executor/compile behaviour, not a product query.",
							sql: `SELECT count() AS c FROM logs WHERE OrgId = 'org_test' AND '${logBodySearchMode(capabilities)}' = 'scan' FORMAT JSON`,
							tenantScope: "single-tenant",
						}),
					),
				{ context: "capability-fallback-test" },
			)

			assert.lengthOf(executed, 1)
			assert.include(executed[0], "'scan' = 'scan'")
			assert.notInclude(executed[0], "enable_full_text_index")
		}),
	)

	it.effect("answers Tinybird gateway capabilities from the deployed schema, not a probe", () =>
		Effect.gen(function* () {
			const sqls: string[] = []
			const executor = makeWarehouseExecutor({
				createClient: () =>
					Effect.succeed({
						sql: (statement) =>
							Effect.try({
								try: () => {
									const sql = statement.text
									sqls.push(sql)
									// A probe here would be a bug: Tinybird answers `403` for
									// `system.columns` / `system.data_skipping_indices`, so any
									// live inspection collapses to the conservative plan.
									return { data: [] }
								},
								catch: warehouseDriverFailure,
							}),
						insert: () => Effect.void,
					}),
				resolveRoute: () =>
					Effect.succeed({
						source: "managed" as const,
						config: tinybirdGatewayConfig,
						clientCacheKey: "read:managed",
					}),
			})

			yield* executor.compiledQuery(
				tenant,
				(capabilities) =>
					Effect.succeed(
						rawCompiledQuery<{ readonly c: number }>({
							reason: "test-fixture",
							justification:
								"Synthetic SQL asserting executor/compile behaviour, not a product query.",
							sql: `SELECT count() AS c FROM logs WHERE OrgId = 'org_test' AND '${logBodySearchMode(capabilities)}' = 'tokenbf' FORMAT JSON`,
							tenantScope: "single-tenant",
						}),
					),
				{ context: "tinybird-gateway-capabilities" },
			)

			// The tokenbf prefilter is selected because `logs.idx_lower_body` is in
			// the deployed schema — the whole point of resolving statically.
			const executed = Option.getOrThrow(
				Arr.findFirst(sqls, (sql) => Str.includes("FROM logs WHERE")(sql)),
			)
			assert.isDefined(executed)
			assert.include(executed, "'tokenbf' = 'tokenbf'")
			// Managed backends reject inline setting overrides, so no text plan.
			assert.notInclude(executed, "enable_full_text_index")
			assert.isEmpty(Arr.filter(sqls, (sql) => Str.includes("system.")(sql)))
		}),
	)

	it.effect("bounds hung metadata inspection and continues with the conservative plan", () =>
		Effect.gen(function* () {
			const executed: string[] = []
			const executor = makeWarehouseExecutor({
				createClient: () =>
					Effect.succeed({
						sql: (statement) =>
							Effect.suspend(() => {
								const sql = statement.text
								if (Str.includes("SELECT version()")(sql) || Str.includes("system.")(sql)) {
									return Effect.never
								}
								executed.push(sql)
								return Effect.succeed({ data: [] })
							}),
						insert: () => Effect.void,
					}),
				resolveRoute: () =>
					Effect.succeed({
						source: "org-byo" as const,
						config: clickhouseConfig,
						clientCacheKey: "read:org_test",
					}),
			})
			const outcome = yield* Ref.make("pending")

			yield* Effect.forkChild(
				executor
					.compiledQuery(
						tenant,
						(capabilities) =>
							Effect.succeed(
								rawCompiledQuery<{ readonly c: number }>({
									reason: "test-fixture",
									justification:
										"Synthetic SQL asserting executor/compile behaviour, not a product query.",
									sql: `SELECT count() AS c FROM logs WHERE OrgId = 'org_test' AND '${logBodySearchMode(capabilities)}' = 'scan' FORMAT JSON`,
									tenantScope: "single-tenant",
								}),
							),
						{ context: "hung-capability-probe" },
					)
					.pipe(
						Effect.matchEffect({
							onFailure: () => Ref.set(outcome, "failure"),
							onSuccess: () => Ref.set(outcome, "success"),
						}),
					),
			)

			yield* TestClock.adjust(Duration.seconds(3))
			assert.strictEqual(yield* Ref.get(outcome), "success")
			assert.lengthOf(executed, 1)
			assert.include(executed[0], "'scan' = 'scan'")
		}),
	)

	it.effect("optimizes named log-list queries after probing the routed warehouse", () =>
		Effect.gen(function* () {
			const sqls: string[] = []
			const executor = makeWarehouseExecutor({
				createClient: () =>
					Effect.succeed({
						sql: (statement) =>
							Effect.try({
								try: () => {
									const sql = statement.text
									sqls.push(sql)
									if (Str.includes("SELECT version()")(sql))
										return { data: [{ version: "26.2.1" }] }
									if (Str.includes("system.data_skipping_indices")(sql)) {
										return {
											data: [
												{
													table: "logs",
													name: "idx_lower_body_text",
													type: "text",
													expression: "lower(Body)",
												},
											],
										}
									}
									if (Str.includes("system.settings")(sql)) {
										return { data: [{ name: "enable_full_text_index", value: "0" }] }
									}
									return { data: [] }
								},
								catch: warehouseDriverFailure,
							}),
						insert: () => Effect.void,
					}),
				resolveRoute: () =>
					Effect.succeed({
						source: "org-byo" as const,
						config: clickhouseConfig,
						clientCacheKey: "read:org_test",
					}),
			})

			yield* executor.query(
				tenant,
				new WarehouseQueryRequest({
					pipeName: "list_logs",
					params: {
						start_time: "2026-01-01 00:00:00",
						end_time: "2026-01-02 00:00:00",
						search: "Upstream Connection Timeout Reached",
						limit: 10,
					},
				}),
			)

			const executed = Option.getOrThrow(
				Arr.findFirst(
					sqls,
					(sql) => Str.includes("FROM logs")(sql) && Str.includes("hasAllTokens")(sql),
				),
			)
			assert.isDefined(executed)
			assert.include(executed, "Body ILIKE '%Upstream Connection Timeout Reached%'")
			assert.include(executed, "enable_full_text_index=1")
		}),
	)
})

describe("capability probes", () => {
	for (const [mode, config, expected] of [
		["Worker", clickhouseConfig, 2],
		["CLI", chdbConfig, 1],
	] as const) {
		it.effect(`runs ${expected} probe sets for two concurrent ${mode} reads`, () =>
			Effect.gen(function* () {
				let metadataQueries = 0
				let versionQueries = 0
				const { resolveCapabilities } = makeCapabilities(
					{
						resolveRoute: () =>
							Effect.succeed({ source: "managed" as const, config, clientCacheKey: "read" }),
						...(mode === "CLI" ? { coalesceCapabilityProbes: true } : undefined),
					},
					() =>
						Effect.succeed({
							sql: (statement) =>
								Effect.gen(function* () {
									metadataQueries++
									if (!Str.includes("SELECT version()")(statement.text)) return { data: [] }
									versionQueries++
									// Keep the first probe open until both reads have reached the cold cache.
									yield* Effect.sleep("1 second")
									return { data: [{ version: "26.2.1" }] }
								}),
							insert: () => Effect.void,
						}),
				)
				const reads = yield* Effect.forkChild(
					Effect.all([resolveCapabilities(tenant), resolveCapabilities(tenant)], {
						concurrency: 2,
					}),
				)
				yield* TestClock.adjust("1 second")
				const [first, second] = yield* Fiber.join(reads)
				assert.strictEqual(first.serverVersion, "26.2.1")
				assert.strictEqual(second.serverVersion, "26.2.1")
				assert.strictEqual(versionQueries, expected)
				assert.strictEqual(metadataQueries, 4 * expected)
			}),
		)
	}

	it.effect(
		"keeps valid metadata when another probe cannot decode, and expires the snapshot after an hour",
		() =>
			Effect.gen(function* () {
				let queries = 0
				const { resolveCapabilities, warmRoute } = makeCapabilities(
					{
						resolveRoute: () =>
							Effect.succeed({
								source: "org-byo" as const,
								config: clickhouseConfig,
								clientCacheKey: "read",
							}),
					},
					() =>
						Effect.succeed({
							sql: (statement) =>
								Effect.sync(() => {
									queries++
									if (Str.includes("SELECT version()")(statement.text))
										return { data: [{ version: "26.2.1" }] }
									if (Str.includes("system.columns")(statement.text))
										return { data: [{ name: 123 }] }
									return { data: [] }
								}),
							insert: () => Effect.void,
						}),
				)
				yield* warmRoute(tenant)
				yield* TestClock.adjust("59 minutes")
				const cached = yield* resolveCapabilities(tenant)
				assert.strictEqual(cached.serverVersion, "26.2.1")
				assert.strictEqual(queries, 4)
				yield* TestClock.adjust("1 minute")
				yield* resolveCapabilities(tenant)
				assert.strictEqual(queries, 8)
			}),
	)
})
