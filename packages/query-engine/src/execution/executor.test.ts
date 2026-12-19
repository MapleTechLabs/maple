import { WarehouseUpstreamError } from "@maple/domain/http/warehouse-errors"
import { ManagedReadGuard, type GuardManagedRead } from "./execute-sql"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Array as Arr, Option } from "effect"

import { rawCompiledQuery } from "../ch"
import { makeWarehouseExecutor } from "./executor"
import { WarehouseDriverError, warehouseDriverFailure } from "./driver-error"
import { unsafePreparedRawSqlForTests } from "../runtime/raw-sql-test-support"
import type { ResolvedWarehouseConfig, RouteScope, WarehouseSqlClient } from "./ports"
import {
	tenant,
	makeRecordingTracer,
	clickhouseConfig,
	tinybirdConfig,
	tinybirdGatewayConfig,
	compiled,
	scoped,
	untaggedCompiled,
	makeDeps,
	makeRecordingDeps,
} from "./executor-test-support"

describe("makeWarehouseExecutor ingest routing", () => {
	it.effect("reads an untagged compiled query from the per-org (ClickHouse) route", () =>
		Effect.gen(function* () {
			const created: Array<ResolvedWarehouseConfig["kind"]> = []
			const executor = makeWarehouseExecutor(makeDeps(created))
			yield* executor.compiledQuery(tenant, untaggedCompiled, { context: "test" })
			assert.deepStrictEqual(created, ["clickhouse"])
		}),
	)
})

describe("makeWarehouseExecutor route scope", () => {
	// A host may run a `tenant` read on credentials scoped to that org, so the mark must reach it
	// for exactly the reads that passed the tenant-scope gate.
	it.effect("marks only gated compiled reads as one tenant's", () =>
		Effect.gen(function* () {
			const scopes: Array<readonly [string, string | undefined]> = []
			const executor = makeWarehouseExecutor({
				...makeDeps([]),
				resolveRoute: (_tenant, purpose, label, scope?: RouteScope) => {
					scopes.push([label, scope?.kind])
					return Effect.succeed({
						source: "managed" as const,
						config: tinybirdConfig,
						clientCacheKey: purpose === "ingest" ? "write:managed" : "read:managed",
					})
				},
			})
			const crossOrg = rawCompiledQuery<Record<string, unknown>>({
				sql: "SELECT OrgId FROM traces GROUP BY OrgId\nFORMAT JSON",
				tenantScope: "cross-tenant",
				reason: "test-fixture",
				justification: "Synthetic SQL asserting executor behaviour, not a product query.",
			})

			yield* executor.compiledQuery(tenant, untaggedCompiled, { context: "scoped" })
			yield* executor.compiledQuery(tenant, compiled, { context: "scopedIngestRead" })
			yield* executor.crossOrgQuery(tenant, crossOrg, {
				context: "crossOrg",
				justification: "test",
			})
			yield* executor.rawSqlQuery(
				tenant,
				unsafePreparedRawSqlForTests("SELECT 1 FROM traces WHERE OrgId = 'org_test'"),
			)
			yield* executor.ingest(tenant, "traces", [{ OrgId: "org_test" }])

			assert.deepStrictEqual(scopes, [
				["scoped", "tenant"],
				["scopedIngestRead", "tenant"],
				// Named, so a host can refuse it to a caller limited to part of one org.
				["crossOrg", "cross-org"],
				["rawSqlQuery", undefined],
				["ingest:traces", undefined],
			])
		}),
	)
})

describe("makeWarehouseExecutor span instrumentation", () => {
	it.effect("emits the canonical SQL attributes on the Client span", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const executor = makeWarehouseExecutor(makeDeps([]))

			yield* executor
				.compiledQuery(tenant, scoped("SELECT 1 WHERE OrgId = 'org_test'"), {
					profile: "list",
					context: "spanContract",
				})
				.pipe(Effect.withTracer(tracer))

			const span = Option.getOrThrow(
				Arr.findFirst(spans, (candidate) => candidate.name === "WarehouseQueryService.executeSql"),
			)
			assert.isDefined(span)
			assert.strictEqual(span.kind, "client")
			assert.strictEqual(span.attributes.get("orgId"), "org_test")
			assert.strictEqual(span.attributes.get("tenant.userId"), "user_test")
			assert.strictEqual(span.attributes.get("tenant.authMode"), "system")
			assert.strictEqual(span.attributes.get("clientSource"), "org_override")
			assert.strictEqual(span.attributes.get("db.client"), "clickhouse")
			assert.strictEqual(span.attributes.get("db.system.name"), "clickhouse")
			assert.strictEqual(span.attributes.get("peer.service"), "clickhouse")
			assert.strictEqual(span.attributes.get("query.context"), "spanContract")
			assert.strictEqual(span.attributes.get("query.profile"), "list")
			assert.strictEqual(span.attributes.get("result.rowCount"), 0)
			assert.strictEqual(span.attributes.get("db.response.returned_rows"), 0)
			assert.strictEqual(span.attributes.get("db.operation.name"), "SELECT")
			assert.strictEqual(span.attributes.get("db.query.summary"), "SELECT")
			assert.isFalse(span.attributes.has("db.collection.name"))
			assert.isFalse(span.attributes.has("error.type"))
			assert.isNumber(span.attributes.get("db.duration_ms"))
			assert.match(span.attributes.get("db.query.fingerprint") as string, /^[0-9a-f]{8}$/)
		}),
	)

	it.effect("records the statement with its literals replaced, and the real statement's length", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const executor = makeWarehouseExecutor(makeDeps([]))
			const sql =
				"SELECT Body FROM logs WHERE OrgId = 'org_test' AND Body LIKE '%alice@example.com%' AND UserId = 4242"

			yield* executor
				.compiledQuery(tenant, scoped(sql), { profile: "list", context: "literals" })
				.pipe(Effect.withTracer(tracer))

			const span = Option.getOrThrow(
				Arr.findFirst(spans, (candidate) => candidate.name === "WarehouseQueryService.executeSql"),
			)
			const text = String(span.attributes.get("db.query.text"))
			assert.include(text, "WHERE OrgId = ? AND Body LIKE ? AND UserId = ?")
			assert.notInclude(text, "alice@example.com")
			assert.notInclude(text, "4242")
			assert.isAbove(Number(span.attributes.get("db.query.length")), text.length)
		}),
	)

	it.effect("names the table and records the database's own failure code on the span", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const executor = makeWarehouseExecutor({
				...makeDeps([]),
				createClient: () =>
					Effect.succeed<WarehouseSqlClient>({
						sql: () =>
							Effect.fail(
								new WarehouseDriverError({
									reason: "server",
									status: 500,
									code: "60",
									type: "UNKNOWN_TABLE",
									message:
										"Code: 60. DB::Exception: Unknown table spans_missing (UNKNOWN_TABLE)",
								}),
							),
						insert: () => Effect.void,
					}),
			})

			const exit = yield* executor
				.compiledQuery(tenant, scoped("SELECT 1 FROM spans_missing WHERE OrgId = 'org_test'"), {
					context: "failureContract",
				})
				.pipe(Effect.exit, Effect.withTracer(tracer))
			assert.isTrue(Exit.isFailure(exit))

			const span = Option.getOrThrow(
				Arr.findFirst(spans, (candidate) => candidate.name === "WarehouseQueryService.executeSql"),
			)
			assert.isDefined(span)
			assert.strictEqual(span.attributes.get("db.operation.name"), "SELECT")
			assert.strictEqual(span.attributes.get("db.collection.name"), "spans_missing")
			assert.strictEqual(span.attributes.get("db.query.summary"), "SELECT spans_missing")
			assert.strictEqual(span.attributes.get("error.type"), "UNKNOWN_TABLE")
			assert.strictEqual(span.attributes.get("db.response.status_code"), "60")
			assert.isFalse(span.attributes.has("db.response.returned_rows"))
		}),
	)

	it.effect("wraps capability metadata probes in an attributed Client span", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config: clickhouseConfig, clientCacheKey: "read:org_test" }, []),
			)

			yield* executor
				.compiledQuery(
					tenant,
					() =>
						Effect.succeed(
							rawCompiledQuery<{ readonly c: number }>({
								reason: "test-fixture",
								justification:
									"Synthetic SQL asserting executor/compile behaviour, not a product query.",
								sql: "SELECT count() AS c FROM logs WHERE OrgId = 'org_test' FORMAT JSON",
								tenantScope: "single-tenant",
							}),
						),
					{ context: "capabilitySpan" },
				)
				.pipe(Effect.withTracer(tracer))

			const span = Option.getOrThrow(
				Arr.findFirst(
					spans,
					(candidate) => candidate.name === "WarehouseQueryService.inspectCapabilities",
				),
			)
			assert.isDefined(span)
			assert.strictEqual(span.kind, "client")
			assert.strictEqual(span.attributes.get("orgId"), "org_test")
			assert.strictEqual(span.attributes.get("warehouse.backend"), "clickhouse")
			assert.strictEqual(span.attributes.get("warehouse.route"), "read")
			assert.strictEqual(span.attributes.get("maple.query.capabilities.cache"), "miss")
		}),
	)
})

describe("makeWarehouseExecutor client cache partitions", () => {
	it.effect("keeps standard reads, raw org reads, and managed writes in stable separate entries", () =>
		Effect.gen(function* () {
			let nextClientId = 0
			const calls: Array<{ readonly clientId: number; readonly operation: "sql" | "insert" }> = []
			const executor = makeWarehouseExecutor({
				createClient: () =>
					Effect.sync(() => {
						const clientId = ++nextClientId
						return {
							sql: () =>
								Effect.try({
									try: () => {
										calls.push({ clientId, operation: "sql" })
										return { data: [] }
									},
									catch: warehouseDriverFailure,
								}),
							insert: () =>
								Effect.try({
									try: () => {
										calls.push({ clientId, operation: "insert" })
									},
									catch: (cause) => WarehouseDriverError.fromUnknown(cause),
								}),
						}
					}),
				resolveRoute: (_tenant, purpose) =>
					Effect.succeed({
						source: "managed" as const,
						config: tinybirdConfig,
						clientCacheKey:
							purpose === "ingest"
								? "write:managed"
								: purpose === "raw"
									? "raw:org_test"
									: "read:managed",
					}),
			})

			yield* executor.compiledQuery(tenant, scoped("SELECT 1 WHERE OrgId = 'org_test'"))
			yield* executor.rawSqlQuery(
				tenant,
				unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
			)
			yield* executor.ingest(tenant, "traces", [{ OrgId: "org_test", TraceId: "trace" }])
			yield* executor.compiledQuery(tenant, scoped("SELECT 2 WHERE OrgId = 'org_test'"))

			assert.strictEqual(nextClientId, 3)
			assert.deepStrictEqual(calls, [
				{ clientId: 1, operation: "sql" },
				{ clientId: 2, operation: "sql" },
				{ clientId: 3, operation: "insert" },
				{ clientId: 1, operation: "sql" },
			])
		}),
	)
})

describe("managed read admission", () => {
	it.effect("guards org JWT and shared reads before DB instrumentation, bypasses BYO and ingest", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const seen: string[] = []
			const sqls: string[] = []
			const deps = makeRecordingDeps(
				{ config: tinybirdGatewayConfig, clientCacheKey: "read:managed" },
				sqls,
			)
			const managed = makeWarehouseExecutor({
				...deps,
				resolveRoute: (_, purpose) =>
					Effect.succeed({
						source: purpose === "raw" ? ("org-jwt" as const) : ("managed" as const),
						config: tinybirdGatewayConfig,
						clientCacheKey: purpose,
					}),
			})
			const byo = makeWarehouseExecutor({ ...makeDeps([]), createClient: deps.createClient })
			const block: GuardManagedRead = (key, orgId, pipe) => {
				seen.push(key + orgId)
				return Effect.fail(new WarehouseUpstreamError({ pipeName: pipe, message: "paused" }))
			}
			yield* Effect.gen(function* () {
				yield* Effect.flip(managed.compiledQuery(tenant, untaggedCompiled, { context: "blocked" }))
				yield* Effect.flip(
					managed.rawSqlQuery(
						tenant,
						unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
					),
				)
				yield* byo.compiledQuery(tenant, untaggedCompiled, { context: "byo" })
				yield* managed.compiledQuery(tenant, compiled, { context: "ingest" })
				yield* managed.ingest(tenant, "traces", [{ OrgId: "org_test" }])
			}).pipe(Effect.provideService(ManagedReadGuard, block), Effect.withTracer(tracer))
			assert.strictEqual(seen.length, 2)
			assert.strictEqual(seen[0], seen[1])
			assert.strictEqual(sqls.length, 2)
			const dbSpans = Arr.filter(
				spans,
				(s) => s.name === "WarehouseQueryService.executeSql" && s.attributes.has("db.system.name"),
			)
			assert.strictEqual(dbSpans.length, 2)
		}),
	)
})
