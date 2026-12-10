import * as Policy from "@maple/domain/policy"
// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
// BOUNDARY-FILE: Test doubles preserve opaque values so the consuming boundary can be exercised.
import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	Cause,
	ConfigProvider,
	Deferred,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	Schema,
	Tracer,
	Array as Arr,
	String as Str,
} from "effect"
import {
	MAX_RAW_SQL_RESULT_BYTES,
	OrgClickHouseSettingsEncryptionError,
	OrgClickHouseSettingsPersistenceError,
	OrgClickHouseSettingsStoredConfigInvalidError,
	OrgId,
	TinybirdOrgTokenConfigError,
	UserId,
	WarehouseConfigError,
	WarehouseInvalidSqlError,
	WarehouseResultDecodeError,
	WarehouseScopeError,
	WarehouseUpstreamError,
	type TenantContext,
} from "@maple/domain/http"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { unsafePreparedRawSqlForTests } from "@maple/query-engine/testing/raw-sql"
import { rawCompiledQuery } from "@maple/query-engine/ch"
import { parseStatement, type ClickHouseStatement } from "@maple-dev/effect-orm/sql"
import { EdgeCacheService, MemoryCacheBackendLive } from "@maple/cache"
import {
	makeWarehouseExecutor,
	WarehouseDriverError,
	warehouseDriverFailure,
	WarehouseResponseLimitError,
	type ResolvedWarehouseConfig,
} from "@maple/query-engine/execution"
import * as ClickHouseHttp from "@maple-dev/effect-clickhouse-http"
import { __testables, WarehouseQueryService, WarehouseSqlClientFactory } from "./WarehouseQueryService"
import { OrgClickHouseSettingsService } from "@maple/backend/services/org/OrgClickHouseSettingsService"
import { TinybirdOrgTokenService } from "@maple/backend/services/integrations/TinybirdOrgTokenService"
import { RetentionService } from "@maple/backend/services/retention/RetentionService"
import type { Database } from "@maple/backend/platform/DatabaseLive"
import { Env } from "@maple/backend/platform/Env"
import {
	cleanupTestDbs,
	createTestDb,
	TestEdgeCacheLive,
	testEdgeCache,
	TestReadHorizonMemoLive,
	makeSwitchableDatabase,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import { makeOrgClickHouseSettingsStub } from "../../testing/org-clickhouse-settings-test-support"
import type { RetentionOverrides } from "@maple/domain/retention"
import { defined } from "../../testing/defined"

const trackedDbs: TestDb[] = []

// The driver a case installs, read per route as the service reads it.
let clientFactory = WarehouseSqlClientFactory.defaultValue()
const setClientFactory = (factory: typeof clientFactory) => {
	clientFactory = factory
}
const warehouseServiceLayer = Layer.effect(WarehouseQueryService, WarehouseQueryService.make).pipe(
	Layer.provide(Layer.succeed(WarehouseSqlClientFactory, (config) => clientFactory(config))),
)

afterEach(async () => {
	clientFactory = WarehouseSqlClientFactory.defaultValue()
	await cleanupTestDbs(trackedDbs)
})

const makeConfig = (extra: Record<string, string> = {}, includeTinybirdSigning = true) =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			TINYBIRD_HOST: "https://maple-managed.tinybird.co",
			TINYBIRD_TOKEN: "managed-token",
			...(includeTinybirdSigning
				? {
						TINYBIRD_SIGNING_KEY: "test-signing-key",
						TINYBIRD_WORKSPACE_ID: "test-workspace",
					}
				: undefined),
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "lookup-key",
			MAPLE_INGEST_PUBLIC_URL: "http://127.0.0.1:3474",
			MAPLE_APP_BASE_URL: "http://127.0.0.1:3471",
			...extra,
		}),
	)

/**
 * The org token service and the retention service whose horizon it reads: one instance under
 * both, as `WarehouseQueryService.layer` wires them.
 */
const tokenLayers = <E>(
	envLive: Layer.Layer<Env, E>,
	databaseLive: Layer.Layer<Database> = createTestDb(trackedDbs).layer,
	edgeCacheLive: Layer.Layer<EdgeCacheService> = TestEdgeCacheLive,
) => {
	const retentionLive = RetentionService.layer.pipe(
		Layer.provide(Layer.mergeAll(databaseLive, edgeCacheLive, TestReadHorizonMemoLive)),
	)
	return Layer.mergeAll(
		retentionLive,
		TinybirdOrgTokenService.layerWithoutDependencies.pipe(
			Layer.provide(Layer.mergeAll(envLive, retentionLive)),
		),
	)
}

const buildLayer = (testDb: TestDb, extra: Record<string, string> = {}, includeTinybirdSigning = true) => {
	const configLive = makeConfig(extra, includeTinybirdSigning)
	const envLive = Env.layer.pipe(Layer.provide(configLive))
	const databaseLive = testDb.layer
	const edgeCacheLive = EdgeCacheService.layer.pipe(Layer.provide(MemoryCacheBackendLive))
	const orgSettingsLive = OrgClickHouseSettingsService.layer.pipe(
		Layer.provide(Layer.mergeAll(envLive, databaseLive, edgeCacheLive)),
	)
	const tinybirdTokenLive = tokenLayers(envLive, databaseLive, testEdgeCache(testDb))
	return warehouseServiceLayer.pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(Layer.mergeAll(envLive, orgSettingsLive, tinybirdTokenLive)),
	)
}

const getError = <A, E>(exit: Exit.Exit<A, E>): unknown => {
	if (!Exit.isFailure(exit)) return undefined

	const failure = Option.getOrUndefined(Exit.findErrorOption(exit))
	if (failure !== undefined) return failure

	return Cause.squash(exit.cause)
}

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)

const makeTenant = (): TenantContext => ({
	orgId: asOrgId("org_test"),
	userId: asUserId("user_test"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
})

// A scoped stand-in for the removed `sqlQuery(tenant, sql)` entry point: these
// tests exercise retry/routing/caching, not scope, so the SQL travels wrapped in
// a compiled query that declares it.
const scopedSql = (sql: string) =>
	rawCompiledQuery<Record<string, unknown>>({
		sql,
		tenantScope: "single-tenant",
		reason: "test-fixture",
		justification: "Synthetic SQL asserting executor behaviour, not a product query.",
	})

const transient503 = () => new Error("HTTP status 503 service temporarily unavailable")

const decodeJwtPayload = (token: string): Record<string, unknown> =>
	JSON.parse(Buffer.from(Str.split(".")(token)[1] ?? "", "base64url").toString("utf8")) as Record<
		string,
		unknown
	>

describe("WarehouseQueryService raw-SQL provider routing", () => {
	it.effect("substitutes a scoped JWT for the Tinybird SDK token", () => {
		let captured: ResolvedWarehouseConfig | undefined
		let responseLimits: { readonly maxRows: number; readonly maxBytes: number } | undefined
		setClientFactory((config) =>
			Effect.sync(() => {
				captured = config
				return {
					sql: (_sql, options) =>
						Effect.try({
							try: () => {
								responseLimits = options?.responseLimits
								return { data: [] }
							},
							catch: warehouseDriverFailure,
						}),
					insert: () => Effect.void,
				}
			}),
		)
		const layer = buildLayer(createTestDb(trackedDbs))

		return Effect.gen(function* () {
			yield* WarehouseQueryService.use((service) =>
				service.rawSqlQuery(
					makeTenant(),
					unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
				),
			)
			assert.strictEqual(captured?.kind, "tinybird")
			if (captured?.kind !== "tinybird") throw new Error("expected Tinybird config")
			assert.notStrictEqual(captured.token, "managed-token")
			assert.strictEqual(decodeJwtPayload(captured.token).workspace_id, "test-workspace")
			assert.deepStrictEqual(responseLimits, { maxRows: 1000, maxBytes: 5_000_000 })
		}).pipe(Effect.provide(layer))
	})

	it.effect("defaults an env-level ClickHouse gateway to Tinybird and substitutes a scoped JWT", () => {
		let captured: ResolvedWarehouseConfig | undefined
		setClientFactory((config) =>
			Effect.sync(() => {
				captured = config
				return { sql: () => Effect.succeed({ data: [] }), insert: () => Effect.void }
			}),
		)
		const layer = buildLayer(createTestDb(trackedDbs), {
			CLICKHOUSE_URL: "https://gateway.tinybird.example",
			CLICKHOUSE_PASSWORD: "gateway-admin-token",
		})

		return Effect.gen(function* () {
			yield* WarehouseQueryService.use((service) =>
				service.rawSqlQuery(
					makeTenant(),
					unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
				),
			)
			assert.strictEqual(captured?.kind, "tinybird-gateway")
			if (captured?.kind !== "tinybird-gateway") throw new Error("expected gateway config")
			assert.notStrictEqual(captured.password, "gateway-admin-token")
			assert.strictEqual(decodeJwtPayload(captured.password).workspace_id, "test-workspace")
		}).pipe(Effect.provide(layer))
	})

	it.effect("preserves env-level vanilla ClickHouse credentials for raw SQL", () => {
		let captured: ResolvedWarehouseConfig | undefined
		setClientFactory((config) =>
			Effect.sync(() => {
				captured = config
				return { sql: () => Effect.succeed({ data: [] }), insert: () => Effect.void }
			}),
		)
		const layer = buildLayer(createTestDb(trackedDbs), {
			CLICKHOUSE_URL: "https://clickhouse.example",
			CLICKHOUSE_PROVIDER: "clickhouse",
			CLICKHOUSE_PASSWORD: "original-clickhouse-password",
		})

		return Effect.gen(function* () {
			yield* WarehouseQueryService.use((service) =>
				service.rawSqlQuery(
					makeTenant(),
					unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
				),
			)
			assert.strictEqual(captured?.kind, "clickhouse")
			if (captured?.kind !== "clickhouse") throw new Error("expected ClickHouse config")
			assert.strictEqual(captured.password, "original-clickhouse-password")
		}).pipe(Effect.provide(layer))
	})

	it.effect("sends a configured Access service token with env-level ClickHouse queries", () => {
		let captured: ResolvedWarehouseConfig | undefined
		setClientFactory((config) =>
			Effect.sync(() => {
				captured = config
				return { sql: () => Effect.succeed({ data: [] }), insert: () => Effect.void }
			}),
		)
		const layer = buildLayer(createTestDb(trackedDbs), {
			CLICKHOUSE_URL: "https://ch.customer.example",
			CLICKHOUSE_PROVIDER: "clickhouse",
			CLICKHOUSE_PASSWORD: "readonly-password",
			CLICKHOUSE_ACCESS_CLIENT_ID: "abc.access",
			CLICKHOUSE_ACCESS_CLIENT_SECRET: "access-secret",
		})

		return Effect.gen(function* () {
			yield* WarehouseQueryService.use((service) =>
				service.rawSqlQuery(
					makeTenant(),
					unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
				),
			)
			if (captured?.kind !== "clickhouse") throw new Error("expected ClickHouse config")
			assert.deepStrictEqual(captured.headers, {
				"CF-Access-Client-Id": "abc.access",
				"CF-Access-Client-Secret": "access-secret",
			})
		}).pipe(Effect.provide(layer))
	})

	it.effect("refuses an Access service token over plain HTTP", () => {
		setClientFactory(() => Effect.die("must not build a client"))
		const layer = buildLayer(createTestDb(trackedDbs), {
			CLICKHOUSE_URL: "http://ch.customer.example:8123",
			CLICKHOUSE_PROVIDER: "clickhouse",
			CLICKHOUSE_ACCESS_CLIENT_ID: "abc.access",
			CLICKHOUSE_ACCESS_CLIENT_SECRET: "access-secret",
		})

		return Effect.gen(function* () {
			const exit = yield* Effect.exit(
				WarehouseQueryService.use((service) =>
					service.rawSqlQuery(
						makeTenant(),
						unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
					),
				).pipe(Effect.provide(layer)),
			)
			assert.isTrue(Exit.isFailure(exit))
			if (Exit.isFailure(exit)) assert.include(Cause.pretty(exit.cause), "must use https://")
		})
	})

	it.effect("refuses an Access client id without its secret", () => {
		setClientFactory(() => Effect.die("must not build a client"))
		const layer = buildLayer(createTestDb(trackedDbs), {
			CLICKHOUSE_URL: "https://ch.customer.example",
			CLICKHOUSE_PROVIDER: "clickhouse",
			CLICKHOUSE_ACCESS_CLIENT_ID: "abc.access",
		})

		return Effect.gen(function* () {
			const exit = yield* Effect.exit(
				WarehouseQueryService.use((service) =>
					service.rawSqlQuery(
						makeTenant(),
						unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
					),
				).pipe(Effect.provide(layer)),
			)
			assert.isTrue(Exit.isFailure(exit))
			if (Exit.isFailure(exit))
				assert.include(Cause.pretty(exit.cause), "CLICKHOUSE_ACCESS_CLIENT_SECRET")
		})
	})

	it.effect("fails closed for env-level vanilla ClickHouse outside self-hosted mode", () => {
		let constructed = false
		setClientFactory(() =>
			Effect.sync(() => {
				constructed = true
				return { sql: () => Effect.succeed({ data: [] }), insert: () => Effect.void }
			}),
		)
		const layer = buildLayer(createTestDb(trackedDbs), {
			CLICKHOUSE_URL: "https://clickhouse.example",
			CLICKHOUSE_PROVIDER: "clickhouse",
			CLICKHOUSE_PASSWORD: "shared-password",
			MAPLE_AUTH_MODE: "clerk",
			CLERK_SECRET_KEY: "sk_test_raw_sql",
		})

		return Effect.gen(function* () {
			const error = yield* Effect.flip(
				WarehouseQueryService.use((service) =>
					service.rawSqlQuery(
						makeTenant(),
						unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
					),
				),
			)
			assert.instanceOf(error, WarehouseConfigError)
			assert.include(error.message, "single-org self-hosted mode")
			assert.isFalse(constructed)
		}).pipe(Effect.provide(layer))
	})

	it.effect("preserves per-org ClickHouse override credentials for raw SQL", () => {
		let captured: ResolvedWarehouseConfig | undefined
		setClientFactory((config) =>
			Effect.sync(() => {
				captured = config
				return { sql: () => Effect.succeed({ data: [] }), insert: () => Effect.void }
			}),
		)
		// BYO credentials are already tenant-isolated and must not require the
		// managed Tinybird JWT signing configuration.
		const configLive = makeConfig({}, false)
		const envLive = Env.layer.pipe(Layer.provide(configLive))
		const tokenLive = tokenLayers(envLive)
		// Only runtime config resolution is reached; every other settings method dies.
		const orgSettingsLive = Layer.succeed(
			OrgClickHouseSettingsService,
			makeOrgClickHouseSettingsStub({
				resolveRuntimeConfig: () =>
					Effect.succeedSome({
						backend: "clickhouse" as const,
						url: "https://byo.example",
						user: "byo-user",
						password: "byo-password",
						database: "maple",
					}),
				invalidateRuntimeConfig: () => Effect.succeed(false),
			}),
		)
		const layer = warehouseServiceLayer.pipe(
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(Layer.mergeAll(envLive, tokenLive, orgSettingsLive)),
		)

		return Effect.gen(function* () {
			yield* WarehouseQueryService.use((service) =>
				service.rawSqlQuery(
					makeTenant(),
					unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
				),
			)
			assert.strictEqual(captured?.kind, "clickhouse")
			if (captured?.kind !== "clickhouse") throw new Error("expected ClickHouse config")
			assert.strictEqual(captured.password, "byo-password")
		}).pipe(Effect.provide(layer))
	})

	it.effect("prefers per-org Access headers over env fallback and falls back to env when unset", () => {
		const capturedConfigs: Array<ResolvedWarehouseConfig> = []
		setClientFactory((config) =>
			Effect.sync(() => {
				capturedConfigs.push(config)
				return { sql: () => Effect.succeed({ data: [] }), insert: () => Effect.void }
			}),
		)
		const runCase = (
			envOverrides: Record<string, string>,
			orgAccess: { readonly accessClientId?: string; readonly accessClientSecret?: string },
		) => {
			const configLive = makeConfig(envOverrides, false)
			const envLive = Env.layer.pipe(Layer.provide(configLive))
			const tokenLive = tokenLayers(envLive)
			const orgSettingsLive = Layer.succeed(
				OrgClickHouseSettingsService,
				makeOrgClickHouseSettingsStub({
					resolveRuntimeConfig: () =>
						Effect.succeedSome({
							backend: "clickhouse" as const,
							url: "https://byo-private.example",
							user: "byo-user",
							password: "byo-password",
							database: "maple",
							...orgAccess,
						}),
					invalidateRuntimeConfig: () => Effect.succeed(false),
				}),
			)
			const layer = warehouseServiceLayer.pipe(
				Layer.provide(FetchHttpClient.layer),
				Layer.provide(Layer.mergeAll(envLive, tokenLive, orgSettingsLive)),
			)
			return WarehouseQueryService.use((service) =>
				service.compiledQuery(
					makeTenant(),
					scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_test'"),
				),
			).pipe(Effect.provide(layer))
		}

		const envWithAccess = {
			CLICKHOUSE_URL: "https://managed-private.example",
			CLICKHOUSE_PROVIDER: "clickhouse",
			CLICKHOUSE_ACCESS_CLIENT_ID: "env-id.access",
			CLICKHOUSE_ACCESS_CLIENT_SECRET: "env-secret",
		}

		return Effect.gen(function* () {
			// Per-org Access headers win over env-level Access headers.
			yield* runCase(envWithAccess, {
				accessClientId: "org-id.access",
				accessClientSecret: "org-secret",
			})
			// When per-org Access headers are absent, env-level Access headers act as fallback.
			yield* runCase(envWithAccess, {})
			// When neither per-org nor env Access headers are set, no headers are attached.
			yield* runCase({}, {})

			const [perOrg, envFallback, none] = capturedConfigs
			assert.strictEqual(perOrg?.kind, "clickhouse")
			assert.strictEqual(envFallback?.kind, "clickhouse")
			assert.strictEqual(none?.kind, "clickhouse")
			if (
				perOrg?.kind !== "clickhouse" ||
				envFallback?.kind !== "clickhouse" ||
				none?.kind !== "clickhouse"
			) {
				throw new Error("expected ClickHouse configs")
			}
			assert.deepStrictEqual(perOrg.headers, {
				"CF-Access-Client-Id": "org-id.access",
				"CF-Access-Client-Secret": "org-secret",
			})
			assert.deepStrictEqual(envFallback.headers, {
				"CF-Access-Client-Id": "env-id.access",
				"CF-Access-Client-Secret": "env-secret",
			})
			assert.strictEqual(none.headers, undefined)
		})
	})

	it.effect("reports a failed settings read as a retryable warehouse outage", () => {
		const source = new OrgClickHouseSettingsPersistenceError({ message: "database unavailable" })
		const configLive = makeConfig({}, false)
		const envLive = Env.layer.pipe(Layer.provide(configLive))
		const tokenLive = tokenLayers(envLive)
		const orgSettingsLive = Layer.succeed(
			OrgClickHouseSettingsService,
			makeOrgClickHouseSettingsStub({
				resolveRuntimeConfig: () => Effect.fail(source),
				invalidateRuntimeConfig: () => Effect.succeed(false),
			}),
		)
		const layer = warehouseServiceLayer.pipe(
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(Layer.mergeAll(envLive, tokenLive, orgSettingsLive)),
		)
		const tenant = makeTenant()

		return Effect.gen(function* () {
			const raw = getError(
				yield* WarehouseQueryService.use((service) =>
					service.rawSqlQuery(
						tenant,
						unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
					),
				).pipe(Effect.exit),
			)
			const compiled = getError(
				yield* WarehouseQueryService.use((service) =>
					service.compiledQuery(tenant, scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_test'")),
				).pipe(Effect.exit),
			)
			assert.instanceOf(raw, WarehouseUpstreamError)
			assert.strictEqual(raw.cause, source)
			assert.instanceOf(compiled, WarehouseUpstreamError)
			assert.strictEqual(compiled.cause, source)
		}).pipe(Effect.provide(layer))
	})

	it.effect("preserves actionable runtime-config failures", () => {
		const cases = [
			{
				source: new OrgClickHouseSettingsEncryptionError({ message: "decrypt failed" }),
			},
			{
				source: new OrgClickHouseSettingsStoredConfigInvalidError({
					message: "invalid stored URL",
					cause: new Error("invalid stored URL"),
				}),
			},
		] as const

		return Effect.forEach(
			cases,
			({ source }) => {
				const configLive = makeConfig({}, false)
				const envLive = Env.layer.pipe(Layer.provide(configLive))
				const tokenLive = tokenLayers(envLive)
				const orgSettingsLive = Layer.succeed(
					OrgClickHouseSettingsService,
					makeOrgClickHouseSettingsStub({
						resolveRuntimeConfig: () => Effect.fail(source),
						invalidateRuntimeConfig: () => Effect.succeed(false),
					}),
				)
				const layer = warehouseServiceLayer.pipe(
					Layer.provide(FetchHttpClient.layer),
					Layer.provide(Layer.mergeAll(envLive, tokenLive, orgSettingsLive)),
				)

				return Effect.gen(function* () {
					const exit = yield* WarehouseQueryService.use((service) =>
						service.rawSqlQuery(
							makeTenant(),
							unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
						),
					).pipe(Effect.exit)
					assert.strictEqual(getError(exit), source)
				}).pipe(Effect.provide(layer))
			},
			{ discard: true },
		)
	})

	it.effect("preserves missing Tinybird signing configuration as its own tag", () => {
		setClientFactory(() =>
			Effect.succeed({
				sql: () => Effect.succeed({ data: [] }),
				insert: () => Effect.void,
			}),
		)
		const layer = buildLayer(createTestDb(trackedDbs), {}, false)

		return Effect.gen(function* () {
			const exit = yield* WarehouseQueryService.use((service) =>
				service.rawSqlQuery(
					makeTenant(),
					unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
				),
			).pipe(Effect.exit)
			const failure = getError(exit)
			assert.instanceOf(failure, TinybirdOrgTokenConfigError)
			assert.include(failure.message, "TINYBIRD_SIGNING_KEY")
			assert.notInclude(failure.message, "managed-token")
		}).pipe(Effect.provide(layer))
	})

	it.effect("rejects env-level URL userinfo before constructing a client", () => {
		let constructed = false
		setClientFactory(() =>
			Effect.sync(() => {
				constructed = true
				return { sql: () => Effect.succeed({ data: [] }), insert: () => Effect.void }
			}),
		)
		const layer = buildLayer(createTestDb(trackedDbs), {
			CLICKHOUSE_URL: "https://user:secret@clickhouse.example",
			CLICKHOUSE_PROVIDER: "clickhouse",
		})

		return Effect.gen(function* () {
			const exit = yield* WarehouseQueryService.use((service) =>
				service.rawSqlQuery(
					makeTenant(),
					unsafePreparedRawSqlForTests("SELECT 1 WHERE OrgId = 'org_test'"),
				),
			).pipe(Effect.exit)
			assert.instanceOf(getError(exit), WarehouseConfigError)
			assert.isFalse(constructed)
		}).pipe(Effect.provide(layer))
	})
})

describe("WarehouseQueryService org-scoped reads", () => {
	const GATEWAY = {
		CLICKHOUSE_URL: "https://gateway.tinybird.example",
		CLICKHOUSE_PASSWORD: "gateway-admin-token",
	}

	/** The credential each statement or insert went out with, in call order. */
	const recordCredentials = () => {
		const used: Array<{ readonly op: "sql" | "insert"; readonly kind: string; readonly secret: string }> =
			[]
		setClientFactory((config) => {
			const secret = config.kind === "tinybird" ? config.token : config.password
			return Effect.succeed({
				sql: () =>
					Effect.sync(() => {
						used.push({ op: "sql", kind: config.kind, secret })
						return { data: [] }
					}),
				insert: () => Effect.sync(() => void used.push({ op: "insert", kind: config.kind, secret })),
			})
		})
		return used
	}

	const decodeScopes = Schema.decodeUnknownSync(
		Schema.Struct({ scopes: Schema.Array(Schema.Struct({ filter: Schema.String })) }),
	)
	/** The distinct row filters a token carries; a credential that is no JWT fails the decode. */
	const orgFilters = (jwt: string) =>
		Arr.dedupe(Arr.map(decodeScopes(decodeJwtPayload(jwt)).scopes, (scope) => scope.filter))

	// Single-org self-hosted has no other org to isolate, so it may run without the signing key.
	it.effect(
		"keeps a compiled read on the shared token in single-org self-hosted without a signing key",
		() => {
			const used = recordCredentials()
			return Effect.gen(function* () {
				yield* WarehouseQueryService.use((service) =>
					service.compiledQuery(
						makeTenant(),
						scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_test'"),
					),
				)
				assert.deepStrictEqual(used, [
					{ op: "sql", kind: "tinybird-gateway", secret: "gateway-admin-token" },
				])
			}).pipe(Effect.provide(buildLayer(createTestDb(trackedDbs), GATEWAY, false)))
		},
	)

	it.effect("runs a tenant's compiled read on a token filtered to that tenant", () => {
		const used = recordCredentials()
		return Effect.gen(function* () {
			// Compiled for another org than the tenant: the mistake the token is there to contain.
			yield* WarehouseQueryService.use((service) =>
				service.compiledQuery(
					makeTenant(),
					scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_victim'"),
				),
			)
			const [read] = used
			assert.strictEqual(read?.kind, "tinybird-gateway")
			assert.notStrictEqual(read?.secret, "gateway-admin-token")
			assert.deepStrictEqual(orgFilters(read?.secret ?? ""), ["OrgId = 'org_test'"])
		}).pipe(Effect.provide(buildLayer(createTestDb(trackedDbs), GATEWAY)))
	})

	it.effect("scopes a tenant's read of an ingest-routed datasource the same way", () => {
		const used = recordCredentials()
		return Effect.gen(function* () {
			yield* WarehouseQueryService.use((service) =>
				service.compiledQuery(
					makeTenant(),
					rawCompiledQuery<Record<string, unknown>, "ingest">({
						sql: "SELECT 1 FROM alert_checks WHERE OrgId = 'org_test'",
						tenantScope: "single-tenant",
						route: "ingest",
						reason: "test-fixture",
						justification: "Synthetic SQL asserting executor behaviour, not a product query.",
					}),
				),
			)
			const [read] = used
			assert.strictEqual(read?.kind, "tinybird")
			assert.notStrictEqual(read?.secret, "managed-token")
			assert.deepStrictEqual(orgFilters(read?.secret ?? ""), ["OrgId = 'org_test'"])
		}).pipe(Effect.provide(buildLayer(createTestDb(trackedDbs), GATEWAY)))
	})

	/** A period set elsewhere, before this isolate first reads the org's policy. */
	const setRetention = (testDb: TestDb, overrides: RetentionOverrides) =>
		RetentionService.use((retention) =>
			retention.setOrganization(asOrgId("org_test"), asUserId("user_test"), overrides),
		).pipe(
			Effect.provide(
				Layer.fresh(RetentionService.layer).pipe(
					Layer.provide(
						Layer.mergeAll(
							testDb.layer,
							testEdgeCache(testDb),
							Layer.fresh(TestReadHorizonMemoLive),
						),
					),
				),
			),
		)

	it.effect("stops a compiled read and raw SQL alike at the org's retention period", () => {
		const used = recordCredentials()
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* setRetention(testDb, { traces: 7 })
			const tenant = makeTenant()
			yield* WarehouseQueryService.use((service) =>
				service.compiledQuery(tenant, scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_test'")),
			)
			yield* WarehouseQueryService.use((service) =>
				service.rawSqlQuery(
					tenant,
					unsafePreparedRawSqlForTests("SELECT 1 FROM traces WHERE OrgId = 'org_test'"),
				),
			)
			const [compiled, raw] = used
			const traceBound = "OrgId = 'org_test' AND Timestamp >= now() - INTERVAL 7 DAY"
			// The compiled read's token lists the one datasource its statement names.
			assert.deepStrictEqual(orgFilters(compiled?.secret ?? ""), [traceBound])
			// Raw SQL's token lists them all: traces is cut, a signal with no period is not.
			assert.includeMembers(orgFilters(raw?.secret ?? ""), [traceBound, "OrgId = 'org_test'"])
		}).pipe(Effect.provide(buildLayer(testDb, GATEWAY)))
	})

	it.effect("runs the read on the org filter alone when the retention policy cannot be read", () => {
		const used = recordCredentials()
		const database = makeSwitchableDatabase(createTestDb(trackedDbs))
		database.state.down = true
		return Effect.gen(function* () {
			// An ingest-routed read reads no settings row, so the policy is its only use of Postgres.
			yield* WarehouseQueryService.use((service) =>
				service.compiledQuery(
					makeTenant(),
					rawCompiledQuery<Record<string, unknown>, "ingest">({
						sql: "SELECT 1 FROM alert_checks WHERE OrgId = 'org_test'",
						tenantScope: "single-tenant",
						route: "ingest",
						reason: "test-fixture",
						justification: "Synthetic SQL asserting executor behaviour, not a product query.",
					}),
				),
			)
			assert.isAbove(database.state.calls, 0)
			assert.deepStrictEqual(
				Arr.map(used, (read) => orgFilters(read.secret)),
				[["OrgId = 'org_test'"]],
			)
		}).pipe(Effect.provide(buildLayer({ ...createTestDb(trackedDbs), layer: database.layer }, GATEWAY)))
	})

	it.effect("a request that warms its route reads the policy once for the reads it fans out", () => {
		const used = recordCredentials()
		const database = makeSwitchableDatabase(createTestDb(trackedDbs))
		return Effect.gen(function* () {
			const tenant = makeTenant()
			yield* WarehouseQueryService.use((service) => service.warmRoute(tenant))
			const warmed = database.state.calls
			assert.isAbove(warmed, 0)
			yield* Effect.forEach(
				["traces", "logs", "metrics_sum", "trace_index"],
				(table) =>
					WarehouseQueryService.use((service) =>
						service.compiledQuery(
							tenant,
							scopedSql(`SELECT 1 FROM ${table} WHERE OrgId = 'org_test'`),
						),
					),
				{ concurrency: "unbounded", discard: true },
			)
			assert.lengthOf(used, 4)
			assert.strictEqual(database.state.calls, warmed)
		}).pipe(Effect.provide(buildLayer({ ...createTestDb(trackedDbs), layer: database.layer }, GATEWAY)))
	})

	// Both need to see past one org: a write lands rows, a cross-org read enumerates tenants.
	it.effect("keeps writes and cross-org reads on the shared token", () => {
		const used = recordCredentials()
		const crossOrg = (route?: "ingest") =>
			rawCompiledQuery<Record<string, unknown>, "ingest" | undefined>({
				sql: "SELECT OrgId FROM traces GROUP BY OrgId",
				tenantScope: "cross-tenant",
				...(route === undefined ? undefined : { route }),
				reason: "test-fixture",
				justification: "Synthetic SQL asserting executor behaviour, not a product query.",
			})
		return Effect.gen(function* () {
			const tenant = makeTenant()
			yield* WarehouseQueryService.use((service) =>
				service.ingest(tenant, "traces", [{ OrgId: "org_test", trace_id: "a" }]),
			)
			yield* WarehouseQueryService.use((service) =>
				service.crossOrgQuery(tenant, crossOrg("ingest"), { justification: "test" }),
			)
			yield* WarehouseQueryService.use((service) =>
				service.crossOrgQuery(tenant, crossOrg(), { justification: "test" }),
			)
			assert.deepStrictEqual(used, [
				{ op: "insert", kind: "tinybird", secret: "managed-token" },
				{ op: "sql", kind: "tinybird", secret: "managed-token" },
				{ op: "sql", kind: "tinybird-gateway", secret: "gateway-admin-token" },
			])
		}).pipe(Effect.provide(buildLayer(createTestDb(trackedDbs), GATEWAY)))
	})

	// No signing key here, as such a deployment may run: neither route may ask for a token.
	it.effect("changes nothing where managed reads are vanilla ClickHouse, on either route", () => {
		const used = recordCredentials()
		return Effect.gen(function* () {
			const tenant = makeTenant()
			yield* WarehouseQueryService.use((service) =>
				service.compiledQuery(tenant, scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_test'")),
			)
			yield* WarehouseQueryService.use((service) =>
				service.compiledQuery(
					tenant,
					rawCompiledQuery<Record<string, unknown>, "ingest">({
						sql: "SELECT 1 FROM alert_checks WHERE OrgId = 'org_test'",
						tenantScope: "single-tenant",
						route: "ingest",
						reason: "test-fixture",
						justification: "Synthetic SQL asserting executor behaviour, not a product query.",
					}),
				),
			)
			assert.deepStrictEqual(used, [
				{ op: "sql", kind: "clickhouse", secret: "vanilla-password" },
				{ op: "sql", kind: "tinybird", secret: "managed-token" },
			])
		}).pipe(
			Effect.provide(
				buildLayer(
					createTestDb(trackedDbs),
					{
						CLICKHOUSE_URL: "https://clickhouse.example",
						CLICKHOUSE_PROVIDER: "clickhouse",
						CLICKHOUSE_PASSWORD: "vanilla-password",
					},
					false,
				),
			),
		)
	})
})

describe("ClickHouse-protocol session settings", () => {
	it("pins UTC on BYO ClickHouse and chDB, never on the Tinybird gateway", () => {
		assert.deepStrictEqual(__testables.clickHouseSessionSettings("clickhouse"), {
			output_format_json_quote_64bit_integers: 0,
			session_timezone: "UTC",
			cancel_http_readonly_queries_on_client_close: 1,
		})
		assert.deepStrictEqual(__testables.clickHouseSessionSettings("chdb"), {
			output_format_json_quote_64bit_integers: 0,
			session_timezone: "UTC",
		})
		// Tinybird rejects `session_timezone` as a restricted setting.
		assert.deepStrictEqual(__testables.clickHouseSessionSettings("tinybird-gateway"), {
			output_format_json_quote_64bit_integers: 0,
		})
	})
})

describe("bounded Tinybird response body", () => {
	const tbConfig = { kind: "tinybird" as const, host: "https://api.tinybird.example", token: "tok" }
	const limits = { maxRows: 1000, maxBytes: MAX_RAW_SQL_RESULT_BYTES }
	const bodyOf = (bytes: number) => {
		// A valid result set padded to exactly `bytes` with trailing whitespace.
		const prefix = '{"data":[]}'
		return prefix + Str.repeat(bytes - prefix.length)(" ")
	}

	it.effect("accepts an exact-boundary response and refuses one byte over", () =>
		Effect.gen(function* () {
			const exact = makeTinybirdTestClient(
				tbConfig,
				async () => new Response(bodyOf(MAX_RAW_SQL_RESULT_BYTES)),
			)
			const result = yield* exact.sql(parseStatement("SELECT 1 FORMAT JSON"), {
				responseLimits: limits,
			})
			assert.deepStrictEqual(result.data, [])

			const over = makeTinybirdTestClient(
				tbConfig,
				async () => new Response(bodyOf(MAX_RAW_SQL_RESULT_BYTES + 1)),
			)
			const error = yield* Effect.flip(
				over.sql(parseStatement("SELECT 1 FORMAT JSON"), { responseLimits: limits }),
			)
			assert.instanceOf(error, WarehouseResponseLimitError)
			assert.strictEqual(error.kind, "bytes")
			assert.match(error.message, /5000000 encoded bytes/)
		}),
	)
})

describe("WarehouseQueryService.compiledQuery retry on transient upstream failures", () => {
	// Runs under it.live: the retry schedule uses real exponential backoff
	// delays, so the default TestClock would stall the retries.
	it.live("recovers after two 503s on the third attempt", () => {
		let attempts = 0
		setClientFactory(() =>
			Effect.succeed({
				sql: () =>
					Effect.try({
						try: () => {
							attempts++
							if (attempts < 3) throw transient503()
							return { data: [{ ok: 1 }] }
						},
						catch: warehouseDriverFailure,
					}),
				insert: () => Effect.void,
			}),
		)

		const layer = buildLayer(createTestDb(trackedDbs))
		const tenant = makeTenant()

		return Effect.gen(function* () {
			const result = yield* WarehouseQueryService.use((service) =>
				service.compiledQuery(tenant, scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_test'")),
			)

			assert.strictEqual(attempts, 3)
			assert.deepStrictEqual(result, [{ ok: 1 }])
		}).pipe(Effect.provide(layer))
	})

	it.effect("does not retry non-transient errors (auth)", () => {
		let attempts = 0
		setClientFactory(() =>
			Effect.succeed({
				sql: () =>
					Effect.try({
						try: () => {
							attempts++
							throw new Error("HTTP status 401 authentication failed")
						},
						catch: warehouseDriverFailure,
					}),
				insert: () => Effect.void,
			}),
		)

		const layer = buildLayer(createTestDb(trackedDbs))
		const tenant = makeTenant()

		return Effect.gen(function* () {
			const exit = yield* Effect.exit(
				WarehouseQueryService.use((service) =>
					service.compiledQuery(tenant, scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_test'")),
				),
			)

			assert.strictEqual(attempts, 1)
			assert.isTrue(Exit.isFailure(exit))
		}).pipe(Effect.provide(layer))
	})

	// Runs under it.live: exhausts the real backoff schedule before giving up.
	it.live("gives up after the configured retry budget when all attempts fail", () => {
		let attempts = 0
		setClientFactory(() =>
			Effect.succeed({
				sql: () =>
					Effect.try({
						try: () => {
							attempts++
							throw transient503()
						},
						catch: warehouseDriverFailure,
					}),
				insert: () => Effect.void,
			}),
		)

		const layer = buildLayer(createTestDb(trackedDbs))
		const tenant = makeTenant()

		return Effect.gen(function* () {
			const exit = yield* Effect.exit(
				WarehouseQueryService.use((service) =>
					service.compiledQuery(tenant, scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_test'")),
				),
			)

			// 1 initial + 2 retries
			assert.strictEqual(attempts, 3)
			assert.isTrue(Exit.isFailure(exit))

			const failure = getError(exit)
			assert.instanceOf(failure, WarehouseUpstreamError)
			assert.strictEqual(failure.upstreamStatus, 503)
		}).pipe(Effect.provide(layer))
	})
})

describe("WarehouseQueryService.compiledQuery", () => {
	const RowNumber = Schema.Union([Schema.Finite, Schema.FiniteFromString])

	it.effect("executes compiled SQL and decodes rows with the compiled row schema", () => {
		setClientFactory(() =>
			Effect.succeed({
				sql: () => Effect.succeed({ data: [{ serviceName: "api", count: "42" }] }),
				insert: () => Effect.void,
			}),
		)

		const layer = buildLayer(createTestDb(trackedDbs))
		const tenant = makeTenant()
		const compiled = rawCompiledQuery<{ readonly serviceName: string; readonly count: number }>({
			reason: "test-fixture",
			justification: "Synthetic SQL asserting executor/compile behaviour, not a product query.",
			tenantScope: "single-tenant",
			sql: "SELECT ServiceName AS serviceName, count() AS count FROM traces WHERE OrgId = 'org_test'",
			rowSchema: Schema.Struct({ serviceName: Schema.String, count: RowNumber }),
		})

		return Effect.gen(function* () {
			const result = yield* WarehouseQueryService.use((service) =>
				service.compiledQuery(tenant, compiled),
			)

			assert.deepStrictEqual(result, [{ serviceName: "api", count: 42 }])
		}).pipe(Effect.provide(layer))
	})

	it.effect("maps row decode failures to WarehouseResultDecodeError", () => {
		setClientFactory(() =>
			Effect.succeed({
				sql: () => Effect.succeed({ data: [{ count: "not-a-number" }] }),
				insert: () => Effect.void,
			}),
		)

		const layer = buildLayer(createTestDb(trackedDbs))
		const tenant = makeTenant()
		const compiled = rawCompiledQuery<{ readonly count: number }>({
			reason: "test-fixture",
			justification: "Synthetic SQL asserting executor/compile behaviour, not a product query.",
			tenantScope: "single-tenant",
			sql: "SELECT count() AS count FROM traces WHERE OrgId = 'org_test'",
			rowSchema: Schema.Struct({ count: RowNumber }),
		})

		return Effect.gen(function* () {
			const exit = yield* Effect.exit(
				WarehouseQueryService.use((service) => service.compiledQuery(tenant, compiled)),
			)

			assert.isTrue(Exit.isFailure(exit))
			const failure = getError(exit)
			assert.instanceOf(failure, WarehouseResultDecodeError)
		}).pipe(Effect.provide(layer))
	})

	it.effect("still enforces OrgId scoping for compiled SQL", () => {
		setClientFactory(() =>
			Effect.succeed({
				sql: () => Effect.succeed({ data: [{ count: 1 }] }),
				insert: () => Effect.void,
			}),
		)

		const layer = buildLayer(createTestDb(trackedDbs))
		const tenant = makeTenant()
		// No top-level OrgId predicate. Previously expressed as SQL lacking the
		// substring "OrgId"; scope is now a property of the compiled query, so a
		// query that merely mentions the column can no longer sneak through.
		const compiled = rawCompiledQuery<{ readonly count: number }>({
			reason: "test-fixture",
			justification: "Synthetic SQL asserting executor/compile behaviour, not a product query.",
			sql: "SELECT count() AS count, 'x' AS OrgId FROM traces",
			tenantScope: "cross-tenant",
			rowSchema: Schema.Struct({ count: RowNumber }),
		})

		return Effect.gen(function* () {
			const exit = yield* Effect.exit(
				WarehouseQueryService.use((service) => service.compiledQuery(tenant, compiled)),
			)

			assert.isTrue(Exit.isFailure(exit))
			const failure = getError(exit)
			assert.instanceOf(failure, WarehouseScopeError)
			assert.strictEqual(
				failure.message,
				"compiled query is not tenant-scoped: no top-level OrgId predicate (compiledQuery). " +
					"Deliberate cross-tenant reads must declare .crossTenant() and run through crossOrgQuery.",
			)
		}).pipe(Effect.provide(layer))
	})
})

describe("WarehouseQueryService.compiledQueryFirst", () => {
	const RowNumber = Schema.Union([Schema.Finite, Schema.FiniteFromString])

	it.effect("returns Some with the decoded first row", () => {
		setClientFactory(() =>
			Effect.succeed({
				sql: () =>
					Effect.succeed({
						data: [
							{ serviceName: "api", count: "42" },
							{ serviceName: "worker", count: "9" },
						],
					}),
				insert: () => Effect.void,
			}),
		)

		const layer = buildLayer(createTestDb(trackedDbs))
		const tenant = makeTenant()
		const compiled = rawCompiledQuery<{ readonly serviceName: string; readonly count: number }>({
			reason: "test-fixture",
			justification: "Synthetic SQL asserting executor/compile behaviour, not a product query.",
			tenantScope: "single-tenant",
			sql: "SELECT ServiceName AS serviceName, count() AS count FROM traces WHERE OrgId = 'org_test'",
			rowSchema: Schema.Struct({ serviceName: Schema.String, count: RowNumber }),
		})

		return Effect.gen(function* () {
			const result = yield* WarehouseQueryService.use((service) =>
				service.compiledQueryFirst(tenant, compiled),
			)

			assert.isTrue(Option.isSome(result))
			if (Option.isSome(result)) {
				assert.deepStrictEqual(result.value, { serviceName: "api", count: 42 })
			}
		}).pipe(Effect.provide(layer))
	})

	it.effect("returns None when the compiled SQL returns no rows", () => {
		setClientFactory(() =>
			Effect.succeed({
				sql: () => Effect.succeed({ data: [] }),
				insert: () => Effect.void,
			}),
		)

		const layer = buildLayer(createTestDb(trackedDbs))
		const tenant = makeTenant()
		const compiled = rawCompiledQuery<{ readonly count: number }>({
			reason: "test-fixture",
			justification: "Synthetic SQL asserting executor/compile behaviour, not a product query.",
			tenantScope: "single-tenant",
			sql: "SELECT count() AS count FROM traces WHERE OrgId = 'org_test'",
			rowSchema: Schema.Struct({ count: RowNumber }),
		})

		return Effect.gen(function* () {
			const result = yield* WarehouseQueryService.use((service) =>
				service.compiledQueryFirst(tenant, compiled),
			)

			assert.deepStrictEqual(result, Option.none())
		}).pipe(Effect.provide(layer))
	})

	it.effect("maps first-row decode failures to WarehouseResultDecodeError", () => {
		setClientFactory(() =>
			Effect.succeed({
				sql: () => Effect.succeed({ data: [{ count: "not-a-number" }] }),
				insert: () => Effect.void,
			}),
		)

		const layer = buildLayer(createTestDb(trackedDbs))
		const tenant = makeTenant()
		const compiled = rawCompiledQuery<{ readonly count: number }>({
			reason: "test-fixture",
			justification: "Synthetic SQL asserting executor/compile behaviour, not a product query.",
			tenantScope: "single-tenant",
			sql: "SELECT count() AS count FROM traces WHERE OrgId = 'org_test'",
			rowSchema: Schema.Struct({ count: RowNumber }),
		})

		return Effect.gen(function* () {
			const exit = yield* Effect.exit(
				WarehouseQueryService.use((service) => service.compiledQueryFirst(tenant, compiled)),
			)

			assert.isTrue(Exit.isFailure(exit))
			const failure = getError(exit)
			assert.instanceOf(failure, WarehouseResultDecodeError)
		}).pipe(Effect.provide(layer))
	})
})

describe("WarehouseQueryService.ingest writes through the SQL client", () => {
	it.effect("forwards datasource + rows to the client's insert", () => {
		const calls: Array<{ datasource: string; rows: ReadonlyArray<unknown> }> = []
		setClientFactory(() =>
			Effect.succeed({
				sql: () => Effect.succeed({ data: [] }),
				insert: (datasource, rows) =>
					Effect.try({
						try: () => {
							calls.push({ datasource, rows })
						},
						catch: (cause) => WarehouseDriverError.fromUnknown(cause),
					}),
			}),
		)

		const layer = buildLayer(createTestDb(trackedDbs))
		const tenant = makeTenant()
		const rows = [
			{ OrgId: "org_test", trace_id: "a" },
			{ OrgId: "org_test", trace_id: "b" },
		]

		return Effect.gen(function* () {
			yield* WarehouseQueryService.use((service) => service.ingest(tenant, "traces", rows))

			assert.strictEqual(calls.length, 1)
			assert.strictEqual(calls[0]?.datasource, "traces")
			assert.deepStrictEqual(calls[0]?.rows, rows)
		}).pipe(Effect.provide(layer))
	})

	it.effect("short-circuits without calling insert when there are no rows", () => {
		let inserts = 0
		setClientFactory(() =>
			Effect.succeed({
				sql: () => Effect.succeed({ data: [] }),
				insert: () =>
					Effect.try({
						try: () => {
							inserts++
						},
						catch: (cause) => WarehouseDriverError.fromUnknown(cause),
					}),
			}),
		)

		const layer = buildLayer(createTestDb(trackedDbs))
		const tenant = makeTenant()

		return Effect.gen(function* () {
			yield* WarehouseQueryService.use((service) => service.ingest(tenant, "traces", []))
			assert.strictEqual(inserts, 0)
		}).pipe(Effect.provide(layer))
	})

	// Inserts classify with the read path's default "caller" authorship (the
	// rows, not Maple's SQL, are what usually earned the rejection), so a
	// syntax-shaped complaint takes the caller-authored invalid-SQL tag.
	it.effect("maps a failed insert through the classifier", () => {
		setClientFactory(() =>
			Effect.succeed({
				sql: () => Effect.succeed({ data: [] }),
				insert: () =>
					Effect.try({
						try: () => {
							throw new Error("HTTP 400 Bad Request: DB::Exception: Syntax error")
						},
						catch: (cause) => WarehouseDriverError.fromUnknown(cause),
					}),
			}),
		)

		const layer = buildLayer(createTestDb(trackedDbs))
		const tenant = makeTenant()

		return Effect.gen(function* () {
			const exit = yield* Effect.exit(
				WarehouseQueryService.use((service) =>
					service.ingest(tenant, "traces", [{ OrgId: "org_test", trace_id: "a" }]),
				),
			)

			assert.isTrue(Exit.isFailure(exit))
			const failure = getError(exit)
			assert.instanceOf(failure, WarehouseInvalidSqlError)
		}).pipe(Effect.provide(layer))
	})
})

describe("createClickHouseSqlClient.insert is disabled (ClickHouse is read-only)", () => {
	// ClickHouse only serves reads for Maple; ingest goes to Tinybird. The CH
	// client's insert must fail loudly so it can never silently 500 against the
	// read-only query gateway ("Only SELECT or DESCRIBE … Got: InsertQuery").
	const chConfig = {
		kind: "clickhouse" as const,
		url: "https://ch.example.com",
		username: "u",
		password: "p",
		database: "default",
	}

	it.effect("fails as a config error pointing at Tinybird and issues no request", () =>
		Effect.gen(function* () {
			let fetched = 0
			const requestFetch: typeof fetch = async () => {
				fetched++
				return new Response("", { status: 200 })
			}
			const error = yield* Effect.flip(
				makeClickHouseTestClient(chConfig, requestFetch).insert("traces", [
					{ OrgId: "org_test", trace_id: "a" },
				]),
			)
			assert.instanceOf(error, WarehouseDriverError)
			assert.strictEqual(error.reason, "config")
			assert.match(error.message, /read-only|Tinybird/)
			assert.strictEqual(fetched, 0)
		}),
	)
})

describe("createTinybirdSqlClient.insert wire framing (the production insert path)", () => {
	// Inserts in the cloud only need to work on Tinybird. This pins that path so a
	// future change can't silently break ingest into the managed pipeline.
	const tbConfig = {
		kind: "tinybird" as const,
		host: "https://api.tinybird.co",
		token: "tok_123",
	}

	it("POSTs raw ndjson rows to the Tinybird Events API (/v0/events?name=<datasource>)", async () => {
		const captured: Array<{
			url: string
			method: string | undefined
			contentType: string | undefined
			auth: string | undefined
			body: string
		}> = []
		const requestFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const headers = new Headers(init?.headers)
			captured.push({
				url: String(input instanceof Request ? input.url : input),
				method: init?.method,
				contentType: headers.get("content-type") ?? undefined,
				auth: headers.get("authorization") ?? undefined,
				body: requestBodyText(init?.body),
			})
			return new Response("", { status: 202 })
		}) as typeof fetch

		const client = makeTinybirdTestClient(tbConfig, requestFetch)
		await Effect.runPromise(client.insert("traces", [{ trace_id: "a" }, { trace_id: "b" }]))

		assert.strictEqual(captured.length, 1)
		const req = captured[0]
		assert.isDefined(req)
		assert.strictEqual(req.method, "POST")
		assert.isTrue(Str.startsWith("https://api.tinybird.co/v0/events?name=traces")(req.url))
		assert.strictEqual(req.contentType, "application/x-ndjson")
		assert.strictEqual(req.auth, "Bearer tok_123")
		assert.strictEqual(req.body, '{"trace_id":"a"}\n{"trace_id":"b"}')
		// Tinybird ingests raw rows — never an `INSERT … FORMAT` statement (CH only).
		assert.isFalse(Str.includes("INSERT INTO")(req.body))
		assert.include(req.url, "wait=false")
	})

	it("waits for the rows to be stored when the insert is durable", async () => {
		const urls: Array<string> = []
		const requestFetch = (async (input: RequestInfo | URL) => {
			urls.push(String(input instanceof Request ? input.url : input))
			return new Response("", { status: 200 })
		}) as typeof fetch
		const client = makeTinybirdTestClient(tbConfig, requestFetch)
		await Effect.runPromise(client.insert("traces", [{ trace_id: "a" }], { durable: true }))
		assert.deepStrictEqual(urls, ["https://api.tinybird.co/v0/events?name=traces&wait=true"])
	})

	it("no-ops on an empty row set (no request issued)", async () => {
		let calls = 0
		const requestFetch = (async () => {
			calls++
			return new Response("", { status: 202 })
		}) as typeof fetch

		const client = makeTinybirdTestClient(tbConfig, requestFetch)
		await Effect.runPromise(client.insert("traces", []))

		assert.strictEqual(calls, 0)
	})
})

describe("createTinybirdSqlClient.sql wire format", () => {
	// The FORMAT decision moved to the executor, which settles the statement's
	// terminal clauses from the backend's dialect before any driver sees it. This
	// driver's whole job is to render what it was handed — the double-FORMAT
	// syntax error that broke every alerting query against managed Tinybird can no
	// longer originate here, because nothing here inspects SQL text.
	const tbConfig = {
		kind: "tinybird" as const,
		host: "https://api.tinybird.co",
		token: "tok_123",
	}

	const captureSql = async (statement: ClickHouseStatement): Promise<string> => {
		const sent: string[] = []
		const requestFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input instanceof Request ? input.url : input))
			if (Str.endsWith("/v0/sql")(url.pathname)) {
				const fromParam = url.searchParams.get("q")
				sent.push(fromParam ?? requestBodyText(init?.body))
			}
			return new Response(JSON.stringify({ meta: [], data: [], rows: 0 }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})
		}) as typeof fetch

		const client = makeTinybirdTestClient(tbConfig, requestFetch)
		await Effect.runPromise(client.sql(statement, undefined))

		assert.strictEqual(sent.length, 1)
		return defined(sent[0])
	}

	it("sends the statement as the executor rendered it", async () => {
		const sent = await captureSql(parseStatement("SELECT 1\nFORMAT JSON"))
		assert.strictEqual(sent, "SELECT 1\nFORMAT JSON")
	})

	it("keeps SETTINGS ahead of FORMAT", async () => {
		const sent = await captureSql(parseStatement("SELECT 1 SETTINGS max_execution_time=15\nFORMAT JSON"))
		assert.strictEqual(sent, "SELECT 1\nSETTINGS max_execution_time=15\nFORMAT JSON")
	})

	it("does not add a format the executor left off", async () => {
		const sent = await captureSql(parseStatement("SELECT 1"))
		assert.strictEqual(sent, "SELECT 1")
	})

	it("leaves a nested FORMAT alone", async () => {
		const sent = await captureSql(parseStatement("SELECT * FROM (SELECT 1 FORMAT JSON) AS x"))
		assert.strictEqual(sent, "SELECT * FROM (SELECT 1 FORMAT JSON) AS x")
	})
})

describe("ingest routes writes to the managed pipeline, not a per-org read override", () => {
	const clickhouseReadOverride = {
		config: {
			kind: "clickhouse" as const,
			url: "https://byo-clickhouse.example.com",
			username: "u",
			password: "p",
			database: "d",
		},
		clientCacheKey: "read:org_test",
	}
	const tinybirdManaged = {
		config: {
			kind: "tinybird" as const,
			host: "https://managed.tinybird.co",
			token: "tok",
		},
		clientCacheKey: "write:managed",
	}

	it.effect("ingest routes with purpose 'ingest' (Tinybird) while reads route to the override", () => {
		const used: Array<{ op: "sql" | "insert"; kind: string }> = []
		const purposes: Array<string> = []
		const executor = makeWarehouseExecutor({
			createClient: (config) =>
				Effect.succeed({
					sql: () =>
						Effect.try({
							try: () => {
								used.push({ op: "sql", kind: config.kind })
								return { data: [] }
							},
							catch: warehouseDriverFailure,
						}),
					insert: () =>
						Effect.try({
							try: () => {
								used.push({ op: "insert", kind: config.kind })
							},
							catch: (cause) => WarehouseDriverError.fromUnknown(cause),
						}),
				}),
			resolveRoute: (_tenant, purpose) => {
				purposes.push(purpose)
				return Effect.succeed(
					purpose === "ingest"
						? { source: "managed" as const, ...tinybirdManaged }
						: { source: "org-byo" as const, ...clickhouseReadOverride },
				)
			},
		})
		const tenant = makeTenant()

		return Effect.gen(function* () {
			yield* executor.compiledQuery(tenant, scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_test'"))
			yield* executor.ingest(tenant, "traces", [{ OrgId: "org_test", trace_id: "a" }])

			assert.deepStrictEqual(purposes, ["read", "ingest"])
			assert.deepStrictEqual(used, [
				{ op: "sql", kind: "clickhouse" },
				{ op: "insert", kind: "tinybird" },
			])
		})
	})
})

describe("ingest pins writes to Tinybird even when CLICKHOUSE_URL makes managed reads ClickHouse", () => {
	// Reproduces the prod incident: CLICKHOUSE_URL is set, so the managed READ
	// backend is a read-only ClickHouse query gateway. Inserts there are rejected
	// ("Only SELECT or DESCRIBE queries are supported. Got: InsertQuery"). Writes
	// MUST resolve to Tinybird regardless. Routing ingest through the managed
	// resolver (which prefers ClickHouse) is what kept demo-seed onboarding broken.
	it.effect("reads resolve to managed ClickHouse, but ingest resolves to Tinybird", () => {
		const used: Array<{ op: "sql" | "insert"; kind: string }> = []
		setClientFactory((config) =>
			Effect.succeed({
				sql: () =>
					Effect.try({
						try: () => {
							used.push({ op: "sql", kind: config.kind })
							return { data: [] }
						},
						catch: warehouseDriverFailure,
					}),
				insert: () =>
					Effect.try({
						try: () => {
							used.push({ op: "insert", kind: config.kind })
						},
						catch: (cause) => WarehouseDriverError.fromUnknown(cause),
					}),
			}),
		)

		const layer = buildLayer(createTestDb(trackedDbs), {
			CLICKHOUSE_URL: "https://readonly-ch.example.com",
			CLICKHOUSE_USER: "reader",
			CLICKHOUSE_DATABASE: "default",
		})
		const tenant = makeTenant()

		return Effect.gen(function* () {
			yield* WarehouseQueryService.use((service) =>
				service.compiledQuery(tenant, scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_test'")),
			)
			yield* WarehouseQueryService.use((service) =>
				service.ingest(tenant, "traces", [{ OrgId: "org_test", trace_id: "a" }]),
			)

			// CLICKHOUSE_PROVIDER defaults to "tinybird", so a bare CLICKHOUSE_URL is
			// the Tinybird CH-gateway.
			assert.deepStrictEqual(used, [
				{ op: "sql", kind: "tinybird-gateway" },
				{ op: "insert", kind: "tinybird" },
			])
		}).pipe(Effect.provide(layer))
	})
})

describe("Tinybird response decoding", () => {
	const tbConfig = { kind: "tinybird" as const, host: "https://api.tinybird.co", token: "tok" }
	const statement = parseStatement("SELECT 1 FORMAT JSON")

	// A successful (2xx) query that matches zero rows can come back with an empty
	// body. That is zero rows, so alert rules (and every compiledQuery caller) hit
	// the no-data path instead of surfacing a spurious WarehouseClientError.
	it.effect("treats an empty 2xx body as zero rows", () =>
		Effect.gen(function* () {
			const client = makeTinybirdTestClient(tbConfig, async () => new Response("", { status: 200 }))
			assert.deepStrictEqual((yield* client.sql(statement)).data, [])
		}),
	)

	it.effect("reports an HTML error page as a protocol failure, not zero rows", () =>
		Effect.gen(function* () {
			const client = makeTinybirdTestClient(
				tbConfig,
				async () => new Response("<html>upstream</html>", { status: 200 }),
			)
			const error = yield* Effect.flip(client.sql(statement))
			assert.instanceOf(error, WarehouseDriverError)
			assert.strictEqual(error.reason, "protocol")
		}),
	)

	it.effect("lifts the JSON error field and the HTTP status off a rejected query", () =>
		Effect.gen(function* () {
			const client = makeTinybirdTestClient(
				tbConfig,
				async () =>
					new Response(JSON.stringify({ error: "invalid authentication token" }), { status: 403 }),
			)
			const error = yield* Effect.flip(client.sql(statement))
			assert.instanceOf(error, WarehouseDriverError)
			const driver = error
			assert.strictEqual(driver.reason, "server")
			assert.strictEqual(driver.status, 403)
			assert.strictEqual(driver.message, "invalid authentication token")
		}),
	)

	it.effect("keeps a non-JSON error body with its status", () =>
		Effect.gen(function* () {
			const client = makeTinybirdTestClient(
				tbConfig,
				async () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
			)
			const error = yield* Effect.flip(client.sql(statement))
			assert.instanceOf(error, WarehouseDriverError)
			const driver = error
			assert.strictEqual(driver.status, 502)
			assert.match(driver.message, /^Request failed with status 502: /)
		}),
	)

	it.effect("keeps the first 16 KiB of an oversized error body instead of dropping it", () =>
		Effect.gen(function* () {
			const client = makeTinybirdTestClient(
				tbConfig,
				async () => new Response(`access denied ${Str.repeat(32 * 1024)("x")}`, { status: 403 }),
			)
			const error = yield* Effect.flip(client.sql(statement))
			assert.instanceOf(error, WarehouseDriverError)
			const driver = error
			assert.strictEqual(driver.status, 403)
			assert.match(driver.message, /^Request failed with status 403: access denied/)
			assert.strictEqual(String(driver.cause).length, 16 * 1024)
		}),
	)
})

describe("BYO ClickHouse redirect refusal", () => {
	// A BYO endpoint is validated when saved, not when used, so a target that
	// passed validation and then answers a query with a 307 must not be followed
	// into the internal network.
	const chConfig = {
		kind: "clickhouse" as const,
		url: "https://ch.example.com",
		username: "u",
		password: "p",
		database: "default",
	}

	it.effect("refuses a 3xx from the query endpoint and never follows the Location", () =>
		Effect.gen(function* () {
			const seen: RequestInit[] = []
			const requestFetch: typeof fetch = async (_input, init) => {
				seen.push(init ?? {})
				return new Response("", { status: 307, headers: { location: "http://169.254.169.254/" } })
			}

			const driver = yield* Effect.flip(
				makeClickHouseTestClient(chConfig, requestFetch).sql(parseStatement("SELECT 1"), undefined),
			)

			assert.instanceOf(driver, WarehouseDriverError)
			// A refused redirect is configuration, never an ordinary 4xx from the cluster.
			assert.strictEqual(driver.reason, "config")
			assert.strictEqual(driver.status, 307)
			assert.match(driver.message, /redirect responses are not allowed \(307\)/)
			// The Location is kept as context, so a refusal is diagnosable.
			assert.instanceOf(driver.cause, ClickHouseHttp.ClickHouseRedirectError)
			assert.strictEqual(driver.cause.location, "http://169.254.169.254/")
			// Exactly one request, and it opted out of automatic redirect following.
			assert.strictEqual(seen.length, 1)
			assert.strictEqual(seen[0]?.redirect, "manual")
		}),
	)

	it.effect("decodes an ordinary 2xx response through the native client", () =>
		Effect.gen(function* () {
			const requestFetch: typeof fetch = async () => new Response('{"n":1}\n', { status: 200 })
			const result = yield* makeClickHouseTestClient(chConfig, requestFetch).sql(
				parseStatement("SELECT 1"),
			)
			assert.deepStrictEqual(result.data, [{ n: 1 }])
		}),
	)
})

describe("customer ClickHouse read-only raw SQL", () => {
	const chConfig = {
		kind: "clickhouse" as const,
		url: "https://ch.example.com",
		username: "u",
		password: "p",
		database: "default",
	}
	const limits = { max_execution_time: 10, max_memory_usage: 512_000_000 }
	const refusal = (setting: string) =>
		new Response(
			`Code: 164. DB::Exception: Cannot modify '${setting}' setting in readonly mode. (READONLY)`,
			{
				status: 500,
				headers: { "x-clickhouse-exception-code": "164" },
			},
		)
	/** A server whose account profile has this `readonly` value, recording each request. */
	const server = (profile: "0" | "1" | "2", seen: Array<{ params: URLSearchParams; body: string }>) => {
		const requestFetch: typeof fetch = async (input, init) => {
			const params = new URL(String(input instanceof Request ? input.url : input)).searchParams
			const body = requestBodyText(init?.body)
			seen.push({ params, body })
			if (Str.includes("getSetting('readonly')")(body)) {
				return new Response(`{"readonly":"${profile}"}\n`, { status: 200 })
			}
			if (profile === "1" && params.has("session_timezone")) return refusal("session_timezone")
			if (profile === "2" && params.has("readonly")) return refusal("readonly")
			// A statement that sets `readonly` itself is refused the same way under Maple's readonly=1.
			if (params.get("readonly") === "1" && /SETTINGS readonly/.test(body)) return refusal("readonly")
			return new Response('{"n":1}\n', { status: 200 })
		}
		return requestFetch
	}

	it.effect("sends readonly=1 and the limits with the request", () =>
		Effect.gen(function* () {
			const seen: Array<{ params: URLSearchParams; body: string }> = []
			const result = yield* makeClickHouseTestClient(chConfig, server("0", seen)).sql(
				parseStatement("SELECT 1 AS n"),
				{ readOnly: { settings: limits } },
			)
			assert.deepStrictEqual(result.data, [{ n: 1 }])
			assert.lengthOf(seen, 1)
			assert.strictEqual(seen[0]?.params.get("readonly"), "1")
			assert.strictEqual(seen[0]?.params.get("max_execution_time"), "10")
		}),
	)

	it.effect(
		"sends readonly=2 and cancel_http_readonly_queries_on_client_close=1 for compiled vanilla ClickHouse reads",
		() =>
			Effect.gen(function* () {
				const seen: Array<{ params: URLSearchParams; body: string }> = []
				yield* makeClickHouseTestClient(chConfig, server("0", seen)).sql(
					parseStatement("SELECT 1 AS n"),
				)
				assert.strictEqual(seen[0]?.params.get("readonly"), "2")
				assert.strictEqual(seen[0]?.params.get("cancel_http_readonly_queries_on_client_close"), "1")
			}),
	)

	it.effect("falls back cleanly on compiled reads when the ClickHouse profile is already readonly=2", () =>
		Effect.gen(function* () {
			const seen: Array<{ params: URLSearchParams; body: string }> = []
			const client = makeClickHouseTestClient(chConfig, server("2", seen))
			const first = yield* client.sql(parseStatement("SELECT 1 AS n"))
			const second = yield* client.sql(parseStatement("SELECT 1 AS n"))
			assert.deepStrictEqual([first.data, second.data], [[{ n: 1 }], [{ n: 1 }]])
			assert.lengthOf(seen, 4)
			const reruns = [seen[2], seen[3]]
			assert.isTrue(Arr.every(reruns, (request) => request?.params.has("readonly") === false))
			assert.isTrue(
				Arr.every(
					reruns,
					(request) => request?.params.get("cancel_http_readonly_queries_on_client_close") === "1",
				),
			)
		}),
	)

	it.effect("keeps the limits on an account whose profile is already read-only, and asks once", () =>
		Effect.gen(function* () {
			const seen: Array<{ params: URLSearchParams; body: string }> = []
			const client = makeClickHouseTestClient(chConfig, server("2", seen))
			const first = yield* client.sql(parseStatement("SELECT 1 AS n"), {
				readOnly: { settings: limits },
			})
			const second = yield* client.sql(parseStatement("SELECT 1 AS n"), {
				readOnly: { settings: limits },
			})
			assert.deepStrictEqual([first.data, second.data], [[{ n: 1 }], [{ n: 1 }]])
			// Refused, profile asked, rerun with the limits alone; the second query goes straight through.
			assert.lengthOf(seen, 4)
			const reruns = [seen[2], seen[3]]
			assert.isTrue(Arr.every(reruns, (request) => request?.params.has("readonly") === false))
			assert.isTrue(Arr.every(reruns, (request) => request?.params.get("max_execution_time") === "10"))
		}),
	)

	it.effect("reports the refusal when the profile cannot be read, without rerunning", () =>
		Effect.gen(function* () {
			const bodies: Array<string> = []
			const requestFetch: typeof fetch = async (_input, init) => {
				const body = requestBodyText(init?.body)
				bodies.push(body)
				return Str.includes("getSetting('readonly')")(body)
					? new Response("Code: 241. DB::Exception: Memory limit exceeded", { status: 500 })
					: refusal("readonly")
			}
			const error = yield* Effect.flip(
				makeClickHouseTestClient(chConfig, requestFetch).sql(parseStatement("SELECT 1 AS n"), {
					readOnly: { settings: limits },
				}),
			)
			assert.instanceOf(error, WarehouseDriverError)
			assert.strictEqual(error.code, "164")
			assert.lengthOf(
				Arr.filter(bodies, (body) => Str.includes("SELECT 1 AS n")(body)),
				1,
			)
		}),
	)

	it.effect("never drops readonly because the statement itself drew the refusal", () =>
		Effect.gen(function* () {
			const seen: Array<{ params: URLSearchParams; body: string }> = []
			const error = yield* Effect.flip(
				makeClickHouseTestClient(chConfig, server("0", seen)).sql(
					parseStatement("SELECT 1 AS n SETTINGS readonly = 0"),
					{ readOnly: { settings: limits } },
				),
			)
			assert.instanceOf(error, WarehouseDriverError)
			assert.strictEqual(error.code, "164")
			// The statement never ran without Maple's readonly=1.
			const statements = Arr.filter(seen, (request) => Str.includes("SETTINGS readonly")(request.body))
			assert.isTrue(Arr.every(statements, (request) => request.params.get("readonly") === "1"))
		}),
	)

	it.effect("maps a readonly=1 profile refusal to an actionable config error without retrying", () =>
		Effect.gen(function* () {
			const seen: Array<{ params: URLSearchParams; body: string }> = []
			const error = yield* Effect.flip(
				makeClickHouseTestClient(chConfig, server("1", seen)).sql(parseStatement("SELECT 1 AS n")),
			)
			assert.instanceOf(error, WarehouseDriverError)
			assert.strictEqual(error.reason, "config")
			assert.strictEqual(error.code, "164")
			assert.strictEqual(
				error.message,
				"This ClickHouse account's profile is readonly=1; use readonly=2 (see docs)",
			)
			assert.lengthOf(seen, 1)
		}),
	)

	it.effect("redacts password, header secrets, and base64 credentials from ClickHouse driver errors", () =>
		Effect.gen(function* () {
			const secretConfig = {
				...chConfig,
				username: "maple_reader",
				password: "ch-super-secret-password",
				headers: {
					"CF-Access-Client-Id": "cf-id-secret-value",
					"CF-Access-Client-Secret": "cf-secret-token-value",
				},
			}
			const basicB64 = Buffer.from("maple_reader:ch-super-secret-password").toString("base64")
			const leakyFetch: typeof fetch = async () =>
				new Response(
					`Auth failed for password=ch-super-secret-password auth=${basicB64} id=cf-id-secret-value sec=cf-secret-token-value`,
					{ status: 401 },
				)
			const error = yield* Effect.flip(
				makeClickHouseTestClient(secretConfig, leakyFetch).sql(parseStatement("SELECT 1 AS n")),
			)
			assert.instanceOf(error, WarehouseDriverError)
			assert.notInclude(error.message, "ch-super-secret-password")
			assert.notInclude(error.message, basicB64)
			assert.notInclude(error.message, "cf-id-secret-value")
			assert.notInclude(error.message, "cf-secret-token-value")
			assert.notInclude(String(error.cause), "ch-super-secret-password")
			assert.notInclude(String(error.cause), basicB64)
			assert.notInclude(String(error.cause), "cf-secret-token-value")
		}),
	)
})

describe("warehouse driver Effect boundaries", () => {
	const chConfig = {
		kind: "clickhouse" as const,
		url: "https://ch.example.com",
		username: "u",
		password: "p",
		database: "default",
	}
	const tbConfig = { kind: "tinybird" as const, host: "https://api.tinybird.co", token: "token" }
	const cases = [
		{
			name: "ClickHouse",
			make: (request: typeof fetch) => makeClickHouseTestClient(chConfig, request),
		},
		{
			name: "Tinybird",
			make: (request: typeof fetch) => makeTinybirdTestClient(tbConfig, request),
		},
	]

	for (const { name, make } of cases) {
		it.effect(`${name} defers requests and cancels each concurrent execution independently`, () =>
			Effect.gen(function* () {
				const started = yield* Deferred.make<void>()
				const signals: AbortSignal[] = []
				const request: typeof fetch = (_input, init) =>
					new Promise((_resolve, reject) => {
						const signal = init?.signal
						if (!signal) throw new Error("Expected cancellation signal")
						signals.push(signal)
						signal.addEventListener("abort", () => reject(signal.reason), { once: true })
						if (signals.length === 2) Deferred.doneUnsafe(started, Effect.void)
					})
				const query = make(request).sql(parseStatement("SELECT 1 FORMAT JSON"))
				assert.strictEqual(signals.length, 0)
				const first = yield* Effect.forkChild(query)
				const second = yield* Effect.forkChild(query)
				yield* Deferred.await(started)
				yield* Fiber.interrupt(first)
				assert.isTrue(defined(signals[0]).aborted)
				assert.isFalse(defined(signals[1]).aborted)
				yield* Fiber.interrupt(second)
				assert.isTrue(defined(signals[1]).aborted)
				assert.strictEqual(signals.length, 2)
			}),
		)

		for (const bounded of [false, true]) {
			it.effect(
				`${name} cancels while reading a ${bounded ? "bounded" : "buffered"} response body`,
				() =>
					Effect.gen(function* () {
						const reading = yield* Deferred.make<AbortSignal>()
						let aborted = false
						const request: typeof fetch = async (_input, init) => {
							const signal = init?.signal
							if (!signal) throw new Error("Expected cancellation signal")
							return new Response(
								new ReadableStream({
									start(controller) {
										signal.addEventListener(
											"abort",
											() => {
												aborted = true
												controller.error(signal.reason)
											},
											{ once: true },
										)
									},
									pull() {
										Deferred.doneUnsafe(reading, Effect.succeed(signal))
									},
								}),
							)
						}
						const fiber = yield* Effect.forkChild(
							make(request).sql(
								parseStatement("SELECT 1 FORMAT JSON"),
								bounded ? { responseLimits: { maxBytes: 1024, maxRows: 10 } } : undefined,
							),
						)
						const signal = yield* Deferred.await(reading)
						yield* Fiber.interrupt(fiber)
						assert.isTrue(signal.aborted)
						assert.isTrue(aborted)
					}),
			)
		}

		for (const kind of ["rows", "bytes"] as const) {
			it.effect(`${name} preserves the ${kind} limit error`, () =>
				Effect.gen(function* () {
					const request: typeof fetch = async () =>
						new Response(
							name === "ClickHouse"
								? '{"value":1}\n{"value":2}\n'
								: '{"data":[{"value":1},{"value":2}]}',
						)
					const error = yield* Effect.flip(
						make(request).sql(parseStatement("SELECT 1 FORMAT JSON"), {
							responseLimits: {
								maxBytes: kind === "bytes" ? 1 : 1024,
								maxRows: kind === "rows" ? 1 : 10,
							},
						}),
					)
					assert.instanceOf(error, WarehouseResponseLimitError)
					assert.strictEqual(error.kind, kind)
				}),
			)
		}
	}

	it.effect("ClickHouse reports a single oversized row as a row limit, not the total", () =>
		Effect.gen(function* () {
			// No response limits: the native client's 16 MiB per-row default applies.
			const request: typeof fetch = async () =>
				new Response(`{"value":"${Str.repeat(16 * 1024 * 1024)("x")}"}\n`)
			const error = yield* Effect.flip(
				makeClickHouseTestClient(chConfig, request).sql(parseStatement("SELECT 1 FORMAT JSON")),
			)
			assert.instanceOf(error, WarehouseResponseLimitError)
			assert.strictEqual(error.kind, "bytes")
			assert.match(error.message, /^A single result row exceeded 16777216 encoded bytes$/)
		}),
	)

	it.effect("Tinybird inserts are lazy and abort on interruption", () =>
		Effect.gen(function* () {
			const started = yield* Deferred.make<AbortSignal>()
			let calls = 0
			const request: typeof fetch = (_input, init) =>
				new Promise((_resolve, reject) => {
					const signal = init?.signal
					if (!signal) throw new Error("Expected cancellation signal")
					calls++
					signal.addEventListener("abort", () => reject(signal.reason), { once: true })
					Deferred.doneUnsafe(started, Effect.succeed(signal))
				})
			const insert = makeTinybirdTestClient(tbConfig, request).insert("traces", [{ id: 1 }])
			assert.strictEqual(calls, 0)
			const fiber = yield* Effect.forkChild(insert)
			const signal = yield* Deferred.await(started)
			yield* Fiber.interrupt(fiber)
			assert.isTrue(signal.aborted)
			assert.strictEqual(calls, 1)
		}),
	)
})

it.effect("the executor's query budget aborts the adapter request without retrying", () =>
	Effect.gen(function* () {
		const started = yield* Deferred.make<AbortSignal>()
		let attempts = 0
		const request: typeof fetch = (_input, init) =>
			new Promise((_resolve, reject) => {
				const signal = init?.signal
				if (!signal) throw new Error("Expected cancellation signal")
				attempts++
				signal.addEventListener("abort", () => reject(signal.reason), { once: true })
				Deferred.doneUnsafe(started, Effect.succeed(signal))
			})
		const config = { kind: "tinybird" as const, host: "https://api.tinybird.co", token: "token" }
		const executor = makeWarehouseExecutor({
			createClient: () =>
				__testables.createTinybirdSqlClient(config).pipe(Effect.provide(httpWith(request))),
			resolveRoute: () =>
				Effect.succeed({ source: "managed" as const, config, clientCacheKey: "test" }),
		})
		const fiber = yield* Effect.forkChild(
			Effect.exit(
				executor.compiledQuery(
					makeTenant(),
					scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_test'"),
					{ profile: "discovery" },
				),
			),
		)
		const signal = yield* Deferred.await(started)
		yield* TestClock.adjust("11 seconds")
		const exit = yield* Fiber.join(fiber)
		assert.isTrue(Exit.isFailure(exit))
		assert.isTrue(signal.aborted)
		assert.strictEqual(attempts, 1)
	}),
)

describe("warehouse spans follow the database conventions", () => {
	const recordingTracer = () => {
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
	const okFetch: typeof fetch = async () => new Response('{"data":[]}')
	// By kind and method, not name: Effect names it by method alone, and the database span is a client too.
	const isHttpClientSpan = (span: Tracer.NativeSpan) =>
		span.kind === "client" && span.attributes.has("http.request.method")

	it.effect("emits one database span per query and no http.client span beneath it", () => {
		const layer = buildLayer(createTestDb(trackedDbs))
		return Effect.gen(function* () {
			const { spans, tracer } = recordingTracer()
			yield* WarehouseQueryService.use((service) =>
				service.compiledQuery(makeTenant(), scopedSql("SELECT 1 WHERE OrgId = 'org_test'"), {
					context: "spanShape",
				}),
			).pipe(Effect.withTracer(tracer))
			assert.include(
				Arr.map(spans, (span) => span.name),
				"WarehouseQueryService.executeSql",
			)
			assert.isFalse(Arr.some(spans, isHttpClientSpan))
		}).pipe(Effect.provide(layer), Effect.provideService(FetchHttpClient.Fetch, okFetch))
	})

	// Proves the assertion above can see an HTTP span at all: the same fetch on
	// a bare Effect HttpClient does produce one.
	it.effect("a driver on the bare fetch client would emit an http.client span", () =>
		Effect.gen(function* () {
			const { spans, tracer } = recordingTracer()
			const client = makeTinybirdTestClient(
				{ kind: "tinybird", host: "https://api.tinybird.co", token: "token" },
				okFetch,
			)
			yield* client.sql(parseStatement("SELECT 1 FORMAT JSON")).pipe(Effect.withTracer(tracer))
			assert.isTrue(Arr.some(spans, isHttpClientSpan))
		}),
	)
})

/** An HttpClient whose transport is the given fetch stand-in. */
const httpWith = (request: typeof fetch) =>
	FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, request)))

// Driver construction reads its HttpClient from context and touches no network,
// so building a test client synchronously is exact.
const makeClickHouseTestClient = (
	config: Parameters<typeof __testables.createClickHouseSqlClient>[0],
	requestFetch: typeof fetch = fetch,
) =>
	Effect.runSync(__testables.createClickHouseSqlClient(config).pipe(Effect.provide(httpWith(requestFetch))))

const makeTinybirdTestClient = (
	config: Parameters<typeof __testables.createTinybirdSqlClient>[0],
	requestFetch: typeof fetch = fetch,
) => Effect.runSync(__testables.createTinybirdSqlClient(config).pipe(Effect.provide(httpWith(requestFetch))))

/** The Effect HttpClient hands fetch a `Uint8Array` body; decode it for assertions. */
const requestBodyText = (body: RequestInit["body"]): string =>
	body instanceof Uint8Array ? new TextDecoder().decode(body) : typeof body === "string" ? body : ""
