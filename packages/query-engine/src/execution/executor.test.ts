import { assert, describe, it } from "@effect/vitest"
import {
	DateTime,
	Duration,
	Effect,
	Exit,
	Fiber,
	Ref,
	Schema,
	Tracer,
	Array as Arr,
	String as Str,
	Option,
} from "effect"
import { TestClock } from "effect/testing"
import { OrgId, UserId } from "@maple/domain"
import { RawSqlValidationError, WarehouseQueryError } from "@maple/domain/http/warehouse-errors"
import { WarehouseQueryRequest } from "@maple/domain/http/warehouse"
import { compileUnsafe, listRuleChecksQuery, rawCompiledQuery } from "../ch"
import { logBodySearchMode, type WarehouseCapabilities } from "../capabilities"
import { makeWarehouseExecutor } from "./executor"
import { WarehouseDriverError, warehouseDriverFailure } from "./driver-error"
import { WarehouseResponseLimitError } from "./response-limits"
import { RAW_SQL_ROW_CAP_MESSAGE } from "../runtime/raw-sql"
import { unsafePreparedRawSqlForTests } from "../runtime/raw-sql-test-support"
import type {
	ExecutionTenant,
	ResolvedWarehouseConfig,
	RouteScope,
	SqlQueryOptions,
	WarehouseExecutorDeps,
	WarehouseSqlClient,
} from "./ports"

const tenant: ExecutionTenant = {
	orgId: Schema.decodeSync(OrgId)("org_test"),
	userId: Schema.decodeSync(UserId)("user_test"),
	authMode: "system",
}

const makeRecordingTracer = () => {
	const spans: Array<Tracer.NativeSpan> = []
	const tracer = Tracer.make({
		span(options) {
			const span = new Tracer.NativeSpan(options)
			spans.push(span)
			return span
		},
	})
	return { spans, tracer }
}

// A per-org BYO read override (the read path) vs the managed Tinybird ingest
// pipeline (the write path). alert_checks rows only ever land in the latter.
const clickhouseConfig: ResolvedWarehouseConfig = {
	kind: "clickhouse",
	url: "https://byo.example.com",
	username: "default",
	password: "secret",
	database: "maple",
}
const tinybirdConfig: ResolvedWarehouseConfig = {
	kind: "tinybird",
	host: "https://api.tinybird.co",
	token: "tb_token",
}
const tinybirdGatewayConfig: ResolvedWarehouseConfig = {
	...clickhouseConfig,
	kind: "tinybird-gateway",
}
const chdbConfig: ResolvedWarehouseConfig = {
	...clickhouseConfig,
	kind: "chdb",
}

// listRuleChecksQuery declares .route("ingest") at its definition —
// alert_checks only exists in the managed ingest pipeline.
const compiledSince = DateTime.makeUnsafe("2026-01-01T00:00:00Z")
const compiled = compileUnsafe(listRuleChecksQuery({ limit: 1, since: compiledSince }), {
	orgId: OrgId.make("org_test"),
	ruleId: "rule_test",
	since: compiledSince,
})
const _ingestRouteIsPartOfTheCompiledType: "ingest" = compiled.route

// The old `sqlQuery(tenant, sql)` entry point took a raw string; scope now
// travels on the compiled query, so these execution/span/retry tests wrap their
// SQL in a compiled value that declares it.
const scoped = (sql: string) =>
	rawCompiledQuery<Record<string, unknown>>({
		sql,
		tenantScope: "single-tenant",
		reason: "test-fixture",
		justification: "Synthetic SQL asserting executor behaviour, not a product query.",
	})

// A plain query with no routing declaration follows the default read route.
const untaggedCompiled = rawCompiledQuery<{ readonly c: number }>({
	reason: "test-fixture",
	justification: "Synthetic SQL asserting executor/compile behaviour, not a product query.",
	sql: "SELECT count() AS c FROM traces WHERE OrgId = 'org_test'\nFORMAT JSON",
	tenantScope: "single-tenant",
})

// Records the backend each constructed client was wired to, so a test can assert
// which route the executor resolved through. Models a BYO-CH org: reads and raw
// SQL hit the org's ClickHouse, ingest hits the managed Tinybird pipeline.
const makeDeps = (createdKinds: Array<ResolvedWarehouseConfig["kind"]>): WarehouseExecutorDeps => ({
	createClient: (config) =>
		Effect.sync(() => {
			createdKinds.push(config.kind)
			const client: WarehouseSqlClient = {
				sql: () => Effect.succeed({ data: [] }),
				insert: () => Effect.void,
			}
			return client
		}),
	resolveRoute: (_tenant, purpose) =>
		Effect.succeed(
			purpose === "ingest"
				? { source: "managed" as const, config: tinybirdConfig, clientCacheKey: "write:managed" }
				: {
						source: "org-byo" as const,
						config: clickhouseConfig,
						clientCacheKey: purpose === "raw" ? "raw:org_test" : "read:org_test",
					},
		),
})

describe("makeWarehouseExecutor ingest routing", () => {
	it.effect("reads an untagged compiled query from the per-org (ClickHouse) route", () =>
		Effect.gen(function* () {
			const created: Array<ResolvedWarehouseConfig["kind"]> = []
			const executor = makeWarehouseExecutor(makeDeps(created))
			yield* executor.compiledQuery(tenant, untaggedCompiled, { context: "test" })
			assert.deepStrictEqual(created, ["clickhouse"])
		}),
	)

	it.effect("routes a .route('ingest')-tagged compiled query to the ingest (Tinybird) route", () =>
		Effect.gen(function* () {
			const created: Array<ResolvedWarehouseConfig["kind"]> = []
			const executor = makeWarehouseExecutor(makeDeps(created))
			yield* executor.compiledQuery(tenant, compiled, { context: "test" })
			assert.deepStrictEqual(created, ["tinybird"])
		}),
	)

	it.effect("routes hand-written SQL with the route:'ingest' option", () =>
		Effect.gen(function* () {
			const created: Array<ResolvedWarehouseConfig["kind"]> = []
			const executor = makeWarehouseExecutor(makeDeps(created))
			yield* executor.compiledQuery(tenant, scoped("SELECT 1 WHERE OrgId = 'org_test'"), {
				context: "test",
				route: "ingest",
			})
			assert.deepStrictEqual(created, ["tinybird"])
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

	it.effect("keeps chDB as the peer while reporting ClickHouse as the DB system", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config: chdbConfig, clientCacheKey: "local" }, []),
			)

			yield* executor
				.compiledQuery(tenant, scoped("SELECT 1 WHERE OrgId = 'org_test'"), { context: "localSpan" })
				.pipe(Effect.withTracer(tracer))

			const span = Option.getOrThrow(
				Arr.findFirst(spans, (candidate) => candidate.name === "WarehouseQueryService.executeSql"),
			)
			assert.isDefined(span)
			assert.strictEqual(span.attributes.get("db.system.name"), "clickhouse")
			assert.strictEqual(span.attributes.get("peer.service"), "chdb")
		}),
	)

	it.effect("wraps warehouse inserts in an attributed Client span", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const executor = makeWarehouseExecutor(makeDeps([]))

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
			const executor = makeWarehouseExecutor({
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
			const executor = makeWarehouseExecutor(failingInsertDeps(2, 520, attempts))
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
			const executor = makeWarehouseExecutor(failingInsertDeps(2, 520, attempts))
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
			const executor = makeWarehouseExecutor(failingInsertDeps(5, 400, attempts))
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
			const executor = makeWarehouseExecutor(failingInsertDeps(99, 520, { count: 0 }))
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

	it.live("reports retries performed rather than failed attempts on terminal failure", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			let attempts = 0
			const executor = makeWarehouseExecutor({
				...makeDeps([]),
				createClient: () =>
					Effect.succeed({
						sql: () =>
							Effect.try({
								try: () => {
									attempts += 1
									throw new Error("HTTP status 503 service temporarily unavailable")
								},
								catch: warehouseDriverFailure,
							}),
						insert: () => Effect.void,
					}),
			})

			const exit = yield* executor
				.compiledQuery(tenant, scoped("SELECT 1 WHERE OrgId = 'org_test'"), { context: "retrySpan" })
				.pipe(Effect.withTracer(tracer), Effect.exit)

			assert.strictEqual(exit._tag, "Failure")
			assert.strictEqual(attempts, 3)
			const span = Option.getOrThrow(
				Arr.findFirst(spans, (candidate) => candidate.name === "WarehouseQueryService.executeSql"),
			)
			assert.isDefined(span)
			assert.strictEqual(span.attributes.get("db.retry.attempts"), 2)
		}),
	)

	const attemptsUntilFailure = (message: string) =>
		Effect.gen(function* () {
			const attempts = yield* Ref.make(0)
			const executor = makeWarehouseExecutor({
				...makeDeps([]),
				createClient: () =>
					Effect.succeed({
						sql: () =>
							Ref.update(attempts, (n) => n + 1).pipe(
								Effect.andThen(Effect.fail(warehouseDriverFailure(new Error(message)))),
							),
						insert: () => Effect.void,
					}),
			})
			const exit = yield* executor
				.compiledQuery(tenant, scoped("SELECT 1 WHERE OrgId = 'org_test'"), { context: "limit429" })
				.pipe(Effect.exit)
			assert.strictEqual(exit._tag, "Failure")
			return yield* Ref.get(attempts)
		})

	it.live("does not retry a 429 that names a plan limit", () =>
		Effect.gen(function* () {
			const daily = yield* attemptsUntilFailure(
				"HTTP status 429: Organization daily request limit exceeded (1000/day)",
			)
			assert.strictEqual(daily, 1)
		}),
	)

	it.live("still retries a 429 that is a plain rate limit", () =>
		Effect.gen(function* () {
			assert.strictEqual(yield* attemptsUntilFailure("HTTP status 429: Too many requests"), 3)
			assert.strictEqual(yield* attemptsUntilFailure("HTTP status 429: vCPU usage limit exceeded"), 3)
			assert.strictEqual(yield* attemptsUntilFailure("HTTP status 429: vCPU quota exceeded"), 3)
		}),
	)
})

// Capture the final SQL the executor hands to the client so a test can assert
// whether a Tinybird-restricted setting (max_block_size) survived the strip for
// the resolved backend. The Tinybird gateway (`tinybird-gateway`) uses the
// ClickHouse protocol but still enforces Tinybird's restricted-settings policy.
const makeRecordingDeps = (
	resolved: { config: ResolvedWarehouseConfig; clientCacheKey: string },
	sqls: Array<string>,
): WarehouseExecutorDeps => ({
	createClient: () =>
		Effect.succeed({
			sql: (statement) =>
				Effect.try({
					try: () => {
						sqls.push(statement.text)
						return { data: [] }
					},
					catch: warehouseDriverFailure,
				}),
			insert: () => Effect.void,
		}),
	resolveRoute: (_tenant, purpose) =>
		Effect.succeed({
			source: "managed" as const,
			config: resolved.config,
			clientCacheKey: purpose === "raw" ? "raw:org_test" : resolved.clientCacheKey,
		}),
})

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

describe("makeWarehouseExecutor wire format", () => {
	// The dialect decides where the wire format is declared, and the executor
	// applies it — so a driver never has to re-derive from SQL text which terminal
	// clauses the statement already carries.
	const runOn = (config: ResolvedWarehouseConfig) =>
		Effect.gen(function* () {
			const sqls: Array<string> = []
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config, clientCacheKey: "read:managed" }, sqls),
			)
			yield* executor.compiledQuery(tenant, compiled, { context: "test", profile: "list" })
			assert.lengthOf(sqls, 1)
			return Arr.getUnsafe(sqls, 0)
		})

	it.effect("declares FORMAT in the statement for the Tinybird SDK backend", () =>
		Effect.gen(function* () {
			const sql = yield* runOn(tinybirdConfig)
			assert.match(sql, /\nFORMAT JSON$/)
			// SETTINGS must precede FORMAT — Tinybird rejects the inverse order.
			assert.isTrue(
				Option.getOrThrow(Str.indexOf("SETTINGS")(sql)) <
					Option.getOrThrow(Str.indexOf("FORMAT JSON")(sql)),
			)
		}),
	)

	for (const [label, config] of [
		["the Tinybird CH-gateway", tinybirdGatewayConfig],
		["BYO ClickHouse", clickhouseConfig],
		["chDB", chdbConfig],
	] as const) {
		it.effect(`leaves FORMAT off the statement for ${label}`, () =>
			Effect.gen(function* () {
				const sql = yield* runOn(config)
				assert.notMatch(sql, /\bFORMAT\s+\w+\s*$/)
			}),
		)
	}
})

describe("makeWarehouseExecutor query fingerprint", () => {
	// The fingerprint is the QueryKey of the db-query-shape rollup. Hashing the
	// rendered statement forked one query into a shape per backend and per
	// profile-shape, so it covers the body alone.
	const fingerprintOn = (config: ResolvedWarehouseConfig, options: SqlQueryOptions) =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config, clientCacheKey: "read:managed" }, []),
			)
			yield* executor.compiledQuery(tenant, compiled, options).pipe(Effect.withTracer(tracer))
			const span = Option.getOrThrow(
				Arr.findFirst(spans, (candidate) => candidate.name === "WarehouseQueryService.executeSql"),
			)
			assert.isDefined(span)
			return span.attributes.get("db.query.fingerprint") as string
		})

	it.effect("is identical across backends for the same query", () =>
		Effect.gen(function* () {
			const options = { context: "test", profile: "list" } as const
			const tinybird = yield* fingerprintOn(tinybirdConfig, options)
			const gateway = yield* fingerprintOn(tinybirdGatewayConfig, options)
			const byo = yield* fingerprintOn(clickhouseConfig, options)
			assert.match(tinybird, /^[0-9a-f]{8}$/)
			assert.strictEqual(gateway, tinybird)
			assert.strictEqual(byo, tinybird)
		}),
	)

	it.effect("is identical across cost profiles for the same query", () =>
		Effect.gen(function* () {
			const list = yield* fingerprintOn(clickhouseConfig, { context: "test", profile: "list" })
			const unbounded = yield* fingerprintOn(clickhouseConfig, {
				context: "test",
				profile: "unbounded",
			})
			assert.strictEqual(unbounded, list)
		}),
	)

	it.effect("still separates different queries", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const executor = makeWarehouseExecutor(makeDeps([]))
			// Different tables, not different literals: the fingerprint normalizes
			// numbers and strings so the same shape groups across params.
			for (const sql of [
				"SELECT count() FROM traces WHERE OrgId = 'org_test'",
				"SELECT count() FROM logs WHERE OrgId = 'org_test'",
			]) {
				yield* executor
					.compiledQuery(tenant, scoped(sql), { context: "test", profile: "list" })
					.pipe(Effect.withTracer(tracer))
			}
			const fingerprints = Arr.map(
				Arr.filter(spans, (candidate) => candidate.name === "WarehouseQueryService.executeSql"),
				(span) => span.attributes.get("db.query.fingerprint"),
			)
			assert.lengthOf(fingerprints, 2)
			assert.notStrictEqual(fingerprints[0], fingerprints[1])
		}),
	)
})

describe("makeWarehouseExecutor restricted-settings strip", () => {
	it.effect("strips max_block_size for the managed Tinybird CH-gateway", () =>
		Effect.gen(function* () {
			const sqls: Array<string> = []
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config: tinybirdGatewayConfig, clientCacheKey: "read:managed" }, sqls),
			)
			yield* executor.compiledQuery(tenant, compiled, {
				context: "test",
				settings: { maxBlockSize: 512 },
			})
			assert.lengthOf(sqls, 1)
			assert.isFalse(Str.includes("max_block_size")(Option.getOrThrow(Arr.head(sqls))))
		}),
	)

	it.effect("keeps max_block_size for env-level vanilla ClickHouse", () =>
		Effect.gen(function* () {
			const sqls: Array<string> = []
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config: clickhouseConfig, clientCacheKey: "read:managed" }, sqls),
			)
			yield* executor.compiledQuery(tenant, compiled, {
				context: "test",
				settings: { maxBlockSize: 512 },
			})
			assert.isTrue(Str.includes("max_block_size=512")(Option.getOrThrow(Arr.head(sqls))))
		}),
	)

	it.effect("strips max_block_size for the managed Tinybird SDK backend", () =>
		Effect.gen(function* () {
			const sqls: Array<string> = []
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config: tinybirdConfig, clientCacheKey: "read:managed" }, sqls),
			)
			yield* executor.compiledQuery(tenant, compiled, {
				context: "test",
				settings: { maxBlockSize: 512 },
			})
			assert.isFalse(Str.includes("max_block_size")(Option.getOrThrow(Arr.head(sqls))))
		}),
	)

	it.effect("keeps max_block_size for a genuine BYO ClickHouse", () =>
		Effect.gen(function* () {
			const sqls: Array<string> = []
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config: clickhouseConfig, clientCacheKey: "read:org_test" }, sqls),
			)
			yield* executor.compiledQuery(tenant, compiled, {
				context: "test",
				settings: { maxBlockSize: 512 },
			})
			assert.isTrue(Str.includes("max_block_size=512")(Option.getOrThrow(Arr.head(sqls))))
		}),
	)
})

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

	it.effect("keeps concurrent cold capability probes request-local", () =>
		Effect.gen(function* () {
			let versionQueries = 0
			let releaseVersionQuery: (() => void) | undefined
			let signalVersionQueryStarted: (() => void) | undefined
			const versionQueryStarted = new Promise<void>((resolve) => {
				signalVersionQueryStarted = resolve
			})
			const versionQueryGate = new Promise<void>((resolve) => {
				releaseVersionQuery = resolve
			})
			const executor = makeWarehouseExecutor({
				createClient: () =>
					Effect.succeed({
						sql: (statement) =>
							Effect.tryPromise({
								try: async () => {
									const sql = statement.text
									if (Str.includes("SELECT version()")(sql)) {
										versionQueries += 1
										signalVersionQueryStarted?.()
										await versionQueryGate
										return { data: [{ version: "26.2.1" }] }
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
			const query = () =>
				executor.compiledQueryWithCapabilities(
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
					{ context: "capability-request-local" },
				)

			const leader = yield* Effect.forkChild(query())
			yield* Effect.promise(() => versionQueryStarted)
			const follower = yield* Effect.forkChild(query())
			// Wait for the follower to actually reach its own probe rather than
			// assuming a fixed delay is long enough for it to get scheduled. The
			// leader is parked on `versionQueryGate`, so a second probe can only
			// appear if the follower genuinely issued one — which is what this test
			// asserts. Under a loaded runner a fixed 10ms window expired before the
			// follower ran, the gate released, and the leader's now-cached
			// capabilities made the follower skip its probe: a failure that meant
			// "CI was busy", not "requests coalesced". Bounded, so a regression that
			// really does coalesce them still fails the assertion below rather than
			// hanging here.
			yield* Effect.promise(
				() =>
					new Promise<void>((resolve) => {
						const deadlineAt = Date.now() + 5_000
						const poll = () => {
							if (versionQueries >= 2 || Date.now() >= deadlineAt) resolve()
							else globalThis.setTimeout(poll, 5)
						}
						poll()
					}),
			)
			releaseVersionQuery?.()
			yield* Fiber.join(leader)
			yield* Fiber.join(follower)

			assert.strictEqual(versionQueries, 2)
		}),
	)

	// The CLI opts in: a `logs` call runs list + count concurrently, and each ran
	// the whole probe set (8 metadata queries for 2 real ones).
	it.effect("shares one cold capability probe when the host opts in", () =>
		Effect.gen(function* () {
			let versionQueries = 0
			let metadataQueries = 0
			let releaseVersionQuery: (() => void) | undefined
			let signalVersionQueryStarted: (() => void) | undefined
			const versionQueryStarted = new Promise<void>((resolve) => {
				signalVersionQueryStarted = resolve
			})
			const versionQueryGate = new Promise<void>((resolve) => {
				releaseVersionQuery = resolve
			})
			const executor = makeWarehouseExecutor({
				coalesceCapabilityProbes: true,
				createClient: () =>
					Effect.succeed({
						sql: (statement) =>
							Effect.tryPromise({
								try: async () => {
									const sql = statement.text
									if (
										Str.includes("system.")(sql) ||
										Str.includes("SELECT version()")(sql)
									) {
										metadataQueries += 1
									}
									if (Str.includes("SELECT version()")(sql)) {
										versionQueries += 1
										signalVersionQueryStarted?.()
										await versionQueryGate
										return { data: [{ version: "26.2.1" }] }
									}
									return { data: [] }
								},
								catch: warehouseDriverFailure,
							}),
						insert: () => Effect.void,
					}),
				resolveRoute: () =>
					Effect.succeed({
						source: "managed" as const,
						config: chdbConfig,
						clientCacheKey: "local",
					}),
			})
			const query = () =>
				executor.compiledQueryWithCapabilities(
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
					{ context: "capability-coalesced" },
				)

			const leader = yield* Effect.forkChild(query())
			yield* Effect.promise(() => versionQueryStarted)
			const follower = yield* Effect.forkChild(query())
			// Give the follower a real window to issue a probe of its own; with the
			// probe shared it never does, and the count stays at one.
			yield* Effect.promise(
				() =>
					new Promise<void>((resolve) => {
						const deadlineAt = Date.now() + 200
						const poll = () => {
							if (versionQueries >= 2 || Date.now() >= deadlineAt) resolve()
							else globalThis.setTimeout(poll, 5)
						}
						poll()
					}),
			)
			releaseVersionQuery?.()
			yield* Fiber.join(leader)
			yield* Fiber.join(follower)

			assert.strictEqual(versionQueries, 1)
			assert.strictEqual(metadataQueries, 4)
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

// The compiled DSL always ends in `FORMAT JSON`; the official ClickHouse client
// rejects a trailing FORMAT/`;` (it sets the format itself) while Tinybird's
// /v0/sql requires it. Normalization follows the wire protocol (the dialect's
// normalizeSqlForClient) — the Tinybird CH-gateway speaks the ClickHouse protocol.
describe("makeWarehouseExecutor SQL normalization", () => {
	it.effect("strips the trailing FORMAT JSON for a ClickHouse-protocol backend", () =>
		Effect.gen(function* () {
			const sqls: Array<string> = []
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config: clickhouseConfig, clientCacheKey: "read:org_test" }, sqls),
			)
			yield* executor.compiledQuery(tenant, compiled, { context: "test" })
			assert.isTrue(Str.endsWith("FORMAT JSON")(Str.trimEnd(compiled.sql)))
			assert.isFalse(Str.includes("FORMAT JSON")(Option.getOrThrow(Arr.head(sqls))))
		}),
	)

	it.effect("strips the trailing FORMAT JSON for the Tinybird CH-gateway", () =>
		Effect.gen(function* () {
			const sqls: Array<string> = []
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config: tinybirdGatewayConfig, clientCacheKey: "read:managed" }, sqls),
			)
			yield* executor.compiledQuery(tenant, compiled, { context: "test" })
			assert.isFalse(Str.includes("FORMAT JSON")(Option.getOrThrow(Arr.head(sqls))))
		}),
	)

	it.effect("keeps the trailing FORMAT JSON for the Tinybird SDK backend", () =>
		Effect.gen(function* () {
			const sqls: Array<string> = []
			const executor = makeWarehouseExecutor(
				makeRecordingDeps({ config: tinybirdConfig, clientCacheKey: "read:managed" }, sqls),
			)
			yield* executor.compiledQuery(tenant, compiled, { context: "test" })
			assert.isTrue(Str.endsWith("FORMAT JSON")(Str.trimEnd(Option.getOrThrow(Arr.head(sqls)))))
		}),
	)
})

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

	it.effect("asks a customer ClickHouse for read-only mode and sends the limits beside the statement", () =>
		Effect.gen(function* () {
			const calls: Array<{ text: string; options: SqlOptions }> = []
			yield* recording(clickhouseConfig, calls).rawSqlQuery(
				tenant,
				unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
				{ profile: "rawInteractive" },
			)
			const call = Option.getOrThrow(Arr.head(calls))
			assert.deepStrictEqual(call.options?.readOnly, {
				settings: {
					max_execution_time: 10,
					max_memory_usage: 512_000_000,
					max_threads: 2,
				},
			})
			// Read-only mode refuses a SETTINGS clause, so the statement must not carry one.
			assert.isFalse(/\bSETTINGS\b/i.test(call.text))
		}),
	)

	it.effect("leaves a compiled read on the same server as it was", () =>
		Effect.gen(function* () {
			const calls: Array<{ text: string; options: SqlOptions }> = []
			yield* recording(clickhouseConfig, calls).compiledQuery(tenant, compiled, { context: "test" })
			const call = Option.getOrThrow(Arr.head(calls))
			assert.isUndefined(call.options?.readOnly)
			assert.isTrue(/\bSETTINGS\b/i.test(call.text))
		}),
	)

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
	it.effect("maps a driver byte abort directly to RawSqlValidationError", () =>
		Effect.gen(function* () {
			const executor = makeWarehouseExecutor({
				...makeDeps([]),
				createClient: () =>
					Effect.succeed({
						sql: () =>
							Effect.try({
								try: () => {
									throw new WarehouseResponseLimitError({
										kind: "bytes",
										message: "raw response too large",
									})
								},
								catch: warehouseDriverFailure,
							}),
						insert: () => Effect.void,
					}),
			})
			const error = yield* Effect.flip(
				executor.rawSqlQuery(
					tenant,
					unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
				),
			)
			assert.instanceOf(error, RawSqlValidationError)
			assert.strictEqual(error.code, "ResourceLimit")
		}),
	)

	it.effect("states a driver row abort as the raw SQL row cap", () =>
		Effect.gen(function* () {
			const executor = makeWarehouseExecutor({
				...makeDeps([]),
				createClient: () =>
					Effect.succeed({
						sql: () =>
							Effect.try({
								try: () => {
									throw new WarehouseResponseLimitError({
										kind: "rows",
										message: "ClickHouse response exceeded rows limit (1000)",
									})
								},
								catch: warehouseDriverFailure,
							}),
						insert: () => Effect.void,
					}),
			})
			const error = yield* Effect.flip(
				executor.rawSqlQuery(
					tenant,
					unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
				),
			)
			assert.instanceOf(error, RawSqlValidationError)
			assert.strictEqual(error.message, RAW_SQL_ROW_CAP_MESSAGE)
		}),
	)

	it.effect("propagates the limit error unchanged for a trusted bounded query", () =>
		Effect.gen(function* () {
			// A trusted query's oversized response is OUR budget being exceeded, not
			// the caller writing bad SQL — so it must not be restated as a
			// validation error the way the raw path does above.
			const executor = makeWarehouseExecutor({
				...makeDeps([]),
				createClient: () =>
					Effect.succeed({
						sql: () =>
							Effect.try({
								try: () => {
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
			const error = yield* Effect.flip(
				executor.compiledQueryBounded(tenant, compiled, {
					context: "test",
					responseLimits: { maxRows: 40, maxBytes: 8_000_000 },
				}),
			)
			assert.instanceOf(error, WarehouseResponseLimitError)
		}),
	)

	it.effect("ends a bounded read over its budget with an Ok span the caller can page from", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const executor = makeWarehouseExecutor({
				...makeDeps([]),
				createClient: () =>
					Effect.succeed({
						sql: () =>
							Effect.fail(
								new WarehouseResponseLimitError({ kind: "bytes", message: "too large" }),
							),
						insert: () => Effect.void,
					}),
			})
			const error = yield* Effect.flip(
				executor
					.compiledQueryBounded(tenant, compiled, {
						context: "test",
						responseLimits: { maxRows: 40, maxBytes: 8_000_000 },
					})
					.pipe(Effect.withTracer(tracer)),
			)
			assert.instanceOf(error, WarehouseResponseLimitError)
			const span = Arr.getUnsafe(
				Arr.filter(spans, (candidate) => candidate.name === "WarehouseQueryService.executeSql"),
				0,
			)
			assert.isTrue(span.status._tag === "Ended" && Exit.isSuccess(span.status.exit))
			assert.strictEqual(span.attributes.get("maple.warehouse.response_limit"), "bytes")
		}),
	)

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

	it.effect("emits db.response.bytes span attribute when driver reports responseBytes", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const executor = makeWarehouseExecutor({
				...makeDeps([]),
				createClient: () =>
					Effect.succeed({
						sql: () => Effect.succeed({ data: [], responseBytes: 4096 }),
						insert: () => Effect.void,
					}),
			})
			yield* executor
				.compiledQuery(tenant, compiled, { context: "test" })
				.pipe(Effect.withTracer(tracer))
			const span = Arr.getUnsafe(
				Arr.filter(spans, (candidate) => candidate.name === "WarehouseQueryService.executeSql"),
				0,
			)
			assert.strictEqual(span.attributes.get("db.response.bytes"), 4096)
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

	it.effect("forwards the caller's budget to the driver", () =>
		Effect.gen(function* () {
			let seen: unknown
			const executor = makeWarehouseExecutor({
				...makeDeps([]),
				createClient: () =>
					Effect.succeed({
						sql: (_statement, options?: unknown) =>
							Effect.try({
								try: () => {
									seen = options
									return { data: [] }
								},
								catch: warehouseDriverFailure,
							}),
						insert: () => Effect.void,
					}),
			})
			yield* executor.compiledQueryBounded(tenant, compiled, {
				context: "test",
				responseLimits: { maxRows: 40, maxBytes: 8_000_000 },
			})
			assert.deepStrictEqual(seen, {
				responseLimits: { maxRows: 40, maxBytes: 8_000_000 },
			})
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

// A client whose query never resolves — models a Tinybird request stuck in the
// execution queue (the failure mode behind the 03:00–05:00 timeout storm, where
// queries rode the ambient ~30s Worker fetch limit despite a server-side budget).
const makeHangingDeps = (): WarehouseExecutorDeps => ({
	createClient: () =>
		Effect.succeed({
			sql: () => Effect.never,
			insert: () => Effect.void,
		}),
	resolveRoute: () =>
		Effect.succeed({
			source: "managed" as const,
			config: tinybirdConfig,
			clientCacheKey: "read:managed",
		}),
})

// Like makeHangingDeps, but counts how many times the client's `sql` is invoked
// so a test can prove the client-timeout is NON-transient — i.e. the query is
// attempted exactly once and the timeout is not fed back into the retry loop.
const makeCountingHangingDeps = (counter: { count: number }): WarehouseExecutorDeps => ({
	createClient: () =>
		Effect.succeed({
			sql: () =>
				Effect.suspend(() => {
					counter.count += 1
					return Effect.never
				}),
			insert: () => Effect.void,
		}),
	resolveRoute: () =>
		Effect.succeed({
			source: "managed" as const,
			config: tinybirdConfig,
			clientCacheKey: "read:managed",
		}),
})

describe("makeWarehouseExecutor client timeout", () => {
	it.effect("bounds a hung managed query at the profile budget and fails non-transiently", () =>
		Effect.gen(function* () {
			const executor = makeWarehouseExecutor(makeHangingDeps())
			const outcome = yield* Ref.make("pending")
			// discovery profile ⇒ 5s server budget + 5s buffer = 10s client budget.
			yield* Effect.forkChild(
				executor.compiledQuery(tenant, compiled, { profile: "discovery", context: "test" }).pipe(
					Effect.matchEffect({
						onFailure: (error) => Ref.set(outcome, error._tag),
						onSuccess: () => Ref.set(outcome, "success"),
					}),
				),
			)
			// Before the budget: still pending (not cut off early).
			yield* TestClock.adjust(Duration.seconds(9))
			assert.strictEqual(yield* Ref.get(outcome), "pending")
			// Past the budget: the timeout fires as a non-transient WarehouseQueryError
			// (so it is NOT fed back into the retry loop).
			yield* TestClock.adjust(Duration.seconds(2))
			assert.strictEqual(yield* Ref.get(outcome), "@maple/http/errors/WarehouseQueryError")
		}),
	)

	it.effect("attempts a timed-out query exactly once — the timeout is not retried", () =>
		Effect.gen(function* () {
			const counter = { count: 0 }
			const executor = makeWarehouseExecutor(makeCountingHangingDeps(counter))
			const outcome = yield* Ref.make("pending")
			yield* Effect.forkChild(
				executor.compiledQuery(tenant, compiled, { profile: "discovery", context: "test" }).pipe(
					Effect.matchEffect({
						onFailure: (error) => Ref.set(outcome, error._tag),
						onSuccess: () => Ref.set(outcome, "success"),
					}),
				),
			)
			// Advance past the 10s discovery budget AND past the transient-retry backoff
			// window (100ms → 200ms). A transient error would drive a second `sql` call;
			// the non-transient timeout must not — so exactly one attempt is made.
			yield* TestClock.adjust(Duration.seconds(11))
			assert.strictEqual(yield* Ref.get(outcome), "@maple/http/errors/WarehouseQueryError")
			assert.strictEqual(counter.count, 1)
		}),
	)

	it.effect("does NOT client-timeout an explicitly unbounded query", () =>
		Effect.gen(function* () {
			const executor = makeWarehouseExecutor(makeHangingDeps())
			const outcome = yield* Ref.make("pending")
			yield* Effect.forkChild(
				executor.compiledQuery(tenant, compiled, { profile: "unbounded", context: "test" }).pipe(
					Effect.matchEffect({
						onFailure: (error) => Ref.set(outcome, error._tag),
						onSuccess: () => Ref.set(outcome, "success"),
					}),
				),
			)
			// Well past the 30s hard cap: `unbounded` opts out of the client timeout,
			// so the query is never cut off (it only rides the ambient Worker limit).
			yield* TestClock.adjust(Duration.seconds(60))
			assert.strictEqual(yield* Ref.get(outcome), "pending")
		}),
	)

	it.effect("lets a healthy retry keep its full per-attempt budget within the schedule deadline", () =>
		Effect.gen(function* () {
			let attempts = 0
			const executor = makeWarehouseExecutor({
				createClient: () =>
					Effect.succeed({
						sql: () =>
							Effect.suspend(() => {
								attempts += 1
								// Attempt 1 takes 6s and fails transiently; attempt 2 takes 6s and succeeds.
								// With discovery's 10s attempt budget, the full retry deadline is 31s (3×10s + 1s),
								// so the healthy retry is never cut short at 11s.
								return Effect.sleep(Duration.seconds(6)).pipe(
									Effect.andThen(
										attempts === 1
											? Effect.fail(
													new WarehouseDriverError({
														reason: "server",
														status: 503,
														message: "upstream overloaded",
													}),
												)
											: Effect.succeed({ data: [{ c: 1 }] }),
									),
								)
							}),
						insert: () => Effect.void,
					}),
				resolveRoute: () =>
					Effect.succeed({
						source: "managed" as const,
						config: tinybirdConfig,
						clientCacheKey: "read:managed",
					}),
			})
			const outcome = yield* Ref.make("pending")
			yield* Effect.forkChild(
				executor
					.compiledQuery(tenant, untaggedCompiled, { profile: "discovery", context: "test" })
					.pipe(
						Effect.matchEffect({
							onFailure: (error) => Ref.set(outcome, error._tag),
							onSuccess: () => Ref.set(outcome, "success"),
						}),
					),
			)
			// At 10s: attempt 1 failed at 6s, retry backoff finished at 6.1s, attempt 2 is mid-flight.
			yield* TestClock.adjust(Duration.seconds(10))
			assert.strictEqual(yield* Ref.get(outcome), "pending")
			assert.strictEqual(attempts, 2)
			// At 13s: attempt 2 completes cleanly instead of being aborted early.
			yield* TestClock.adjust(Duration.seconds(3))
			assert.strictEqual(yield* Ref.get(outcome), "success")
			assert.strictEqual(attempts, 2)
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

	it.effect("invalidates and retries once when the warehouse rejects our credentials", () =>
		Effect.gen(function* () {
			const attempts = { count: 0 }
			const invalidations = { count: 0 }
			const executor = makeWarehouseExecutor(
				makeAuthFailingDeps({ failures: 1, invalidateReturns: true, attempts, invalidations }),
			)

			const rows = yield* executor.compiledQuery(tenant, untaggedCompiled, { context: "test" })

			assert.deepStrictEqual(rows, [{ c: 1 }])
			assert.strictEqual(invalidations.count, 1)
			assert.strictEqual(attempts.count, 2, "the query ran again against freshly resolved config")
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

describe("makeWarehouseExecutor client cache keying, bounds, and dialect cancellation", () => {
	it.effect("rebuilds cached clients when custom headers change, independent of key order", () =>
		Effect.gen(function* () {
			let created = 0
			let currentHeaders: Record<string, string> | undefined = {
				"CF-Access-Client-Id": "id-1",
				"CF-Access-Client-Secret": "secret-1",
			}
			const executor = makeWarehouseExecutor({
				createClient: () =>
					Effect.sync(() => {
						created++
						return { sql: () => Effect.succeed({ data: [] }), insert: () => Effect.void }
					}),
				resolveRoute: () =>
					Effect.succeed({
						source: "org-byo" as const,
						config: {
							...clickhouseConfig,
							...(currentHeaders ? { headers: currentHeaders } : undefined),
						},
						clientCacheKey: "read:org_headers",
					}),
			})

			yield* executor.compiledQuery(tenant, untaggedCompiled, { context: "headers-1" })
			assert.strictEqual(created, 1)

			// Same headers in different insertion order → cache hit.
			currentHeaders = {
				"CF-Access-Client-Secret": "secret-1",
				"CF-Access-Client-Id": "id-1",
			}
			yield* executor.compiledQuery(tenant, untaggedCompiled, { context: "headers-2" })
			assert.strictEqual(created, 1)

			// Rotated header value → cache miss, new client created.
			currentHeaders = {
				"CF-Access-Client-Id": "id-1",
				"CF-Access-Client-Secret": "secret-2",
			}
			yield* executor.compiledQuery(tenant, untaggedCompiled, { context: "headers-3" })
			assert.strictEqual(created, 2)
		}),
	)

	it.effect("evicts entries once clientCache exceeds its maximum capacity", () =>
		Effect.gen(function* () {
			let created = 0
			let routeIndex = 0
			const executor = makeWarehouseExecutor({
				createClient: () =>
					Effect.sync(() => {
						created++
						return { sql: () => Effect.succeed({ data: [] }), insert: () => Effect.void }
					}),
				resolveRoute: () =>
					Effect.succeed({
						source: "org-byo" as const,
						config: { ...clickhouseConfig, database: `db_${routeIndex}` },
						clientCacheKey: `read:org_${routeIndex}`,
					}),
			})

			for (let i = 0; i < 260; i++) {
				routeIndex = i
				yield* TestClock.adjust(Duration.millis(1))
				yield* executor.compiledQuery(tenant, untaggedCompiled, { context: `cap-${i}` })
			}
			assert.strictEqual(created, 260)

			// Entry 0 was oldest-to-expire and should have been evicted.
			routeIndex = 0
			yield* executor.compiledQuery(tenant, untaggedCompiled, { context: "cap-evicted" })
			assert.strictEqual(created, 261)

			// Entry 259 is still warm and should hit cache.
			routeIndex = 259
			yield* executor.compiledQuery(tenant, untaggedCompiled, { context: "cap-warm" })
			assert.strictEqual(created, 261)
		}),
	)

	it.effect("does not inline cancel_http_readonly_queries_on_client_close into SQL text", () =>
		Effect.gen(function* () {
			for (const config of [
				clickhouseConfig,
				tinybirdConfig,
				tinybirdGatewayConfig,
				chdbConfig,
			] as const) {
				const sqls: Array<string> = []
				const executor = makeWarehouseExecutor(
					makeRecordingDeps({ config, clientCacheKey: `read:${config.kind}` }, sqls),
				)
				yield* executor.compiledQuery(tenant, untaggedCompiled, { context: "cancel-setting" })
				assert.isFalse(
					Str.includes("cancel_http_readonly_queries_on_client_close")(sqls[0] ?? ""),
					config.kind,
				)
			}
		}),
	)
})
