import { assert, describe, it } from "@effect/vitest"
import { Duration, Effect, Exit, Fiber, Array as Arr, Option } from "effect"
import { TestClock } from "effect/testing"
import { WarehouseDriverError } from "./driver-error"
import type { WarehouseExecutorDeps, WarehouseSqlClient } from "./ports"
import { tenant, makeRecordingTracer, makeDeps } from "./executor-test-support"
import { makeIngest } from "./ingest"

const makeWriter = ({ resolveRoute, createClient }: WarehouseExecutorDeps) => ({
	ingest: makeIngest(resolveRoute, (route) => createClient(route.config)),
})

describe("ingest", () => {
	it.effect("wraps warehouse inserts in an attributed Client span", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const executor = makeWriter(makeDeps([]))

			yield* executor
				.ingest(tenant, "alert_checks", [{ OrgId: "org_test" }])
				.pipe(Effect.withTracer(tracer))

			const span = Option.getOrThrow(
				Arr.findFirst(spans, (candidate) => candidate.name === "WarehouseQueryService.insert"),
			)
			assert.isDefined(span)
			assert.strictEqual(span.kind, "client")
			assert.strictEqual(span.attributes.get("db.system.name"), "tinybird")
			assert.strictEqual(span.attributes.get("peer.service"), "tinybird")
			assert.strictEqual(span.attributes.get("db.client"), "tinybird-sdk")
			assert.strictEqual(span.attributes.get("result.rowCount"), 1)
		}),
	)

	it.effect("refuses to ingest rows that belong to another org", () =>
		Effect.gen(function* () {
			const inserted: Array<ReadonlyArray<unknown>> = []
			const executor = makeWriter({
				...makeDeps([]),
				createClient: () =>
					Effect.succeed({
						sql: () => Effect.succeed({ data: [] }),
						insert: (_datasource, rows) => Effect.sync(() => void inserted.push(rows)),
					}),
			})

			const error = yield* executor
				.ingest(tenant, "service_map_edges_hourly_ingest", [
					{ OrgId: "org_test" },
					{ OrgId: "org_victim" },
				])
				.pipe(Effect.flip)
			const missing = yield* executor
				.ingest(tenant, "alert_checks", [{ CheckId: "x" }])
				.pipe(Effect.flip)
			const foreignResource = yield* executor
				.ingest(tenant, "traces", [{ resource_attributes: { maple_org_id: "org_victim" } }])
				.pipe(Effect.flip)
			const foreignJsonKey = yield* executor
				.ingest(tenant, "product_events", [{ org_id: "org_victim" }])
				.pipe(Effect.flip)
			yield* executor.ingest(tenant, "traces", [{ resource_attributes: { maple_org_id: "org_test" } }])
			yield* executor.ingest(tenant, "product_events", [{ org_id: "org_test" }])

			assert.strictEqual(error._tag, "@maple/http/errors/WarehouseScopeError")
			assert.strictEqual(missing._tag, "@maple/http/errors/WarehouseScopeError")
			assert.strictEqual(foreignResource._tag, "@maple/http/errors/WarehouseScopeError")
			assert.strictEqual(foreignJsonKey._tag, "@maple/http/errors/WarehouseScopeError")
			assert.deepStrictEqual(inserted, [
				[{ resource_attributes: { maple_org_id: "org_test" } }],
				[{ org_id: "org_test" }],
			])
		}),
	)

	const failingInsertDeps = (failures: number, status: number, attempts: { count: number }) => ({
		...makeDeps([]),
		createClient: () =>
			Effect.succeed<WarehouseSqlClient>({
				sql: () => Effect.succeed({ data: [] }),
				insert: () =>
					Effect.suspend(() => {
						attempts.count += 1
						return attempts.count <= failures
							? Effect.fail(
									new WarehouseDriverError({
										reason: "server",
										status,
										message: `Request failed with status ${status}`,
									}),
								)
							: Effect.void
					}),
			}),
	})

	it.effect("retries an opted-in insert that hits a transient 520, then succeeds", () =>
		Effect.gen(function* () {
			const attempts = { count: 0 }
			const executor = makeWriter(failingInsertDeps(2, 520, attempts))
			const fiber = yield* Effect.forkChild(
				executor
					.ingest(tenant, "audit_log", [{ OrgId: "org_test" }], { retryTransient: true })
					.pipe(Effect.exit),
			)
			yield* TestClock.adjust(Duration.seconds(1))
			const exit = yield* Fiber.join(fiber)
			assert.isTrue(Exit.isSuccess(exit))
			assert.strictEqual(attempts.count, 3)
		}),
	)

	it.effect("does not retry a 520 unless the caller opts in, since the rows may have landed", () =>
		Effect.gen(function* () {
			const attempts = { count: 0 }
			const executor = makeWriter(failingInsertDeps(2, 520, attempts))
			const exit = yield* executor
				.ingest(tenant, "service_map_edges_hourly", [{ OrgId: "org_test" }])
				.pipe(Effect.exit)
			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(attempts.count, 1)
		}),
	)

	it.effect("does not retry an insert the warehouse rejects as bad input", () =>
		Effect.gen(function* () {
			const attempts = { count: 0 }
			const executor = makeWriter(failingInsertDeps(5, 400, attempts))
			const exit = yield* executor
				.ingest(tenant, "audit_log", [{ OrgId: "org_test" }], { retryTransient: true })
				.pipe(Effect.exit)
			assert.isTrue(Exit.isFailure(exit))
			assert.strictEqual(attempts.count, 1)
		}),
	)

	it.effect("swallows a best-effort insert failure inside an Ok span; a plain insert still fails", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const executor = makeWriter(failingInsertDeps(99, 520, { count: 0 }))
			const ingestBoth = Effect.gen(function* () {
				const bestEffort = yield* executor
					.ingest(tenant, "audit_log", [{ OrgId: "org_test" }], { bestEffort: true })
					.pipe(Effect.exit)
				const plain = yield* executor
					.ingest(tenant, "audit_log", [{ OrgId: "org_test" }])
					.pipe(Effect.exit)
				return { bestEffort, plain }
			}).pipe(Effect.withTracer(tracer))
			const fiber = yield* Effect.forkChild(ingestBoth)
			yield* TestClock.adjust(Duration.seconds(5))
			const { bestEffort, plain } = yield* Fiber.join(fiber)

			assert.isTrue(Exit.isSuccess(bestEffort))
			assert.isTrue(Exit.isFailure(plain))
			const inserts = Arr.filter(spans, (span) => span.name === "WarehouseQueryService.insert")
			const statuses = Arr.map(inserts, (span) =>
				span.status._tag === "Ended" && Exit.isSuccess(span.status.exit) ? "ok" : "error",
			)
			assert.deepStrictEqual(statuses, ["ok", "error"])
			assert.strictEqual(
				Arr.getUnsafe(inserts, 0).attributes.get("error.type"),
				"@maple/http/errors/WarehouseUpstreamError",
			)
		}),
	)

	it.effect("never routes an empty batch or a row with conflicting org tags", () =>
		Effect.gen(function* () {
			const ingest = makeIngest(
				() => Effect.die("unexpected route"),
				() => Effect.die("unexpected client"),
			)
			yield* ingest(tenant, "traces", [])
			const error = yield* Effect.flip(
				ingest(tenant, "traces", [{ OrgId: tenant.orgId, org_id: "org_other" }], {
					bestEffort: true,
				}),
			)
			assert.strictEqual(error._tag, "@maple/http/errors/WarehouseScopeError")
		}),
	)
})
