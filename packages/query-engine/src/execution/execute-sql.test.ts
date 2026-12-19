import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Array as Arr, String as Str, Option } from "effect"
import { WarehouseQueryError } from "@maple/domain/http/warehouse-errors"
import { makeWarehouseExecutor } from "./executor"
import { warehouseDriverFailure } from "./driver-error"
import { WarehouseResponseLimitError } from "./response-limits"

import { unsafePreparedRawSqlForTests } from "../runtime/raw-sql-test-support"
import type { ResolvedWarehouseConfig, WarehouseExecutorDeps, WarehouseSqlClient } from "./ports"
import {
	tenant,
	makeRecordingTracer,
	clickhouseConfig,
	tinybirdGatewayConfig,
	compiled,
	untaggedCompiled,
	makeDeps,
	makeRecordingDeps,
} from "./executor-test-support"

describe("makeWarehouseExecutor read-only raw SQL", () => {
	type SqlOptions = Parameters<WarehouseSqlClient["sql"]>[1]
	const recording = (
		config: ResolvedWarehouseConfig,
		calls: Array<{ text: string; options: SqlOptions }>,
	) =>
		makeWarehouseExecutor({
			...makeRecordingDeps({ config, clientCacheKey: "read:org_test" }, []),
			createClient: () =>
				Effect.succeed<WarehouseSqlClient>({
					sql: (statement, options) =>
						Effect.sync(() => {
							calls.push({ text: statement.text, options })
							return { data: [] }
						}),
					insert: () => Effect.void,
				}),
		})

	it.effect("keeps the limits in the statement where the token is the boundary", () =>
		Effect.gen(function* () {
			const calls: Array<{ text: string; options: SqlOptions }> = []
			yield* recording(tinybirdGatewayConfig, calls).rawSqlQuery(
				tenant,
				unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
				{ profile: "rawInteractive" },
			)
			const call = Option.getOrThrow(Arr.head(calls))
			assert.isUndefined(call.options?.readOnly)
			assert.isTrue(Str.includes("max_execution_time=10")(call.text))
		}),
	)
})

describe("makeWarehouseExecutor raw response limits", () => {
	it.effect(
		"keeps an unbudgeted read that hits the client row ceiling an Error span and maps it to WarehouseQueryError",
		() =>
			Effect.gen(function* () {
				const { spans, tracer } = makeRecordingTracer()
				let attempts = 0
				const executor = makeWarehouseExecutor({
					...makeDeps([]),
					createClient: () =>
						Effect.succeed({
							sql: () =>
								Effect.suspend(() => {
									attempts++
									return Effect.fail(
										new WarehouseResponseLimitError({
											kind: "bytes",
											message: "row too large",
										}),
									)
								}),
							insert: () => Effect.void,
						}),
				})
				const error = yield* Effect.flip(
					executor
						.compiledQuery(tenant, compiled, { context: "test" })
						.pipe(Effect.withTracer(tracer)),
				)
				assert.instanceOf(error, WarehouseQueryError)
				assert.strictEqual(attempts, 1)
				const span = Arr.getUnsafe(
					Arr.filter(spans, (candidate) => candidate.name === "WarehouseQueryService.executeSql"),
					0,
				)
				assert.isTrue(span.status._tag === "Ended" && Exit.isFailure(span.status.exit))
				assert.isUndefined(span.attributes.get("maple.warehouse.response_limit"))
			}),
	)

	it.effect("runs an oversized bounded read exactly once instead of retrying it", () =>
		Effect.gen(function* () {
			// The regression this whole change exists for: an over-budget response
			// used to surface as an aborted subrequest, which the transient
			// classifier read as a flaky upstream and retried — re-running a read
			// that had already exhausted the heap, twice more, before 503ing.
			let attempts = 0
			const executor = makeWarehouseExecutor({
				...makeDeps([]),
				createClient: () =>
					Effect.succeed({
						sql: () =>
							Effect.try({
								try: () => {
									attempts++
									throw new WarehouseResponseLimitError({
										kind: "bytes",
										message: "response too large",
									})
								},
								catch: warehouseDriverFailure,
							}),
						insert: () => Effect.void,
					}),
			})
			yield* Effect.flip(
				executor.compiledQueryBounded(tenant, compiled, {
					context: "test",
					responseLimits: { maxRows: 40, maxBytes: 8_000_000 },
				}),
			)
			assert.strictEqual(attempts, 1)
		}),
	)
})

// A host that caches per-org routing config and tolerates staleness can serve a
// retired credential after a rotation. `invalidateRoute` is how the host says
// "drop it and try again", and its boolean is what stops that retry from firing
// on failures a second attempt cannot fix.
describe("makeWarehouseExecutor credential-rotation self-heal", () => {
	const makeAuthFailingDeps = (options: {
		readonly failures: number
		readonly invalidateReturns: boolean
		readonly attempts: { count: number }
		readonly invalidations: { count: number }
	}): WarehouseExecutorDeps => ({
		createClient: () =>
			Effect.succeed({
				sql: () =>
					Effect.try({
						try: () => {
							options.attempts.count += 1
							if (options.attempts.count <= options.failures) {
								throw new Error("Code: 516. DB::Exception: default: Authentication failed")
							}
							return { data: [{ c: 1 }] }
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
		invalidateRoute: () =>
			Effect.sync(() => {
				options.invalidations.count += 1
				return options.invalidateReturns
			}),
	})

	it.effect("resolves a fresh route and rebuilds the client once after credential rotation", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			let rotated = false
			let invalidations = 0
			let routes = 0
			let clients = 0
			const executor = makeWarehouseExecutor({
				resolveRoute: () =>
					Effect.sync(() => {
						routes++
						return {
							source: "org-byo" as const,
							config: { ...clickhouseConfig, password: rotated ? "new" : "old" },
							clientCacheKey: "read:org_test",
						}
					}),
				createClient: (config) =>
					Effect.sync(() => {
						clients++
						const current = config.kind === "clickhouse" && config.password === "new"
						return {
							sql: () =>
								current
									? Effect.succeed({ data: [{ c: 1 }] })
									: Effect.fail(
											warehouseDriverFailure(
												new Error(
													"Code: 516. DB::Exception: default: Authentication failed",
												),
											),
										),
							insert: () => Effect.void,
						}
					}),
				invalidateRoute: () =>
					Effect.sync(() => {
						invalidations++
						rotated = true
						return true
					}),
			})
			const rows = yield* executor
				.compiledQuery(tenant, untaggedCompiled, { context: "test" })
				.pipe(Effect.withTracer(tracer))
			assert.deepStrictEqual(rows, [{ c: 1 }])
			assert.strictEqual(invalidations, 1)
			assert.strictEqual(routes, 2)
			assert.strictEqual(clients, 2)
			const attempts = Arr.filter(spans, (span) => span.name === "WarehouseQueryService.executeSql")
			assert.lengthOf(attempts, 2)
			assert.isTrue(
				Arr.some(spans, (span) => span.attributes.get("warehouse.config.auth_retry") === true),
			)
		}),
	)

	it.effect("does not retry when the host reports no per-org override was dropped", () =>
		Effect.gen(function* () {
			// The shared managed credential is wrong: re-resolving returns the same
			// bad credential, so a retry would only double the failure.
			const attempts = { count: 0 }
			const invalidations = { count: 0 }
			const executor = makeWarehouseExecutor(
				makeAuthFailingDeps({ failures: 99, invalidateReturns: false, attempts, invalidations }),
			)

			const exit = yield* executor
				.compiledQuery(tenant, untaggedCompiled, { context: "test" })
				.pipe(Effect.exit)

			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(invalidations.count, 1)
			assert.strictEqual(attempts.count, 1)
		}),
	)

	it.effect("gives up after a single retry rather than looping on a genuinely bad credential", () =>
		Effect.gen(function* () {
			const attempts = { count: 0 }
			const invalidations = { count: 0 }
			const executor = makeWarehouseExecutor(
				makeAuthFailingDeps({ failures: 99, invalidateReturns: true, attempts, invalidations }),
			)

			const exit = yield* executor
				.compiledQuery(tenant, untaggedCompiled, { context: "test" })
				.pipe(Effect.exit)

			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(invalidations.count, 1)
			assert.strictEqual(attempts.count, 2)
		}),
	)
})
