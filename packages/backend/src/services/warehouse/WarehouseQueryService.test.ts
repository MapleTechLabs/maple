// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
// BOUNDARY-FILE: Test doubles preserve opaque values so the consuming boundary can be exercised.
import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	Cause,
	ConfigProvider,
	Effect,
	Exit,
	Layer,
	Option,
	Schema,
	Tracer,
	Array as Arr,
	String as Str,
} from "effect"
import {
	OrgClickHouseSettingsEncryptionError,
	OrgClickHouseSettingsPersistenceError,
	OrgClickHouseSettingsStoredConfigInvalidError,
	TinybirdOrgTokenConfigError,
	WarehouseConfigError,
	WarehouseInvalidSqlError,
	WarehouseResultDecodeError,
	WarehouseScopeError,
	WarehouseUpstreamError,
} from "@maple/domain/http"
import { FetchHttpClient } from "effect/http"
import { unsafePreparedRawSqlForTests } from "@maple/query-engine/testing/raw-sql"
import { rawCompiledQuery } from "@maple/query-engine/ch"
import { parseStatement } from "@maple-dev/effect-orm/sql"
import { EdgeCacheService, MemoryCacheBackendLive } from "@maple/cache"
import {
	makeWarehouseExecutor,
	WarehouseDriverError,
	warehouseDriverFailure,
	type ResolvedWarehouseConfig,
} from "@maple/query-engine/execution"
import { WarehouseQueryService, WarehouseSqlClientFactory } from "./WarehouseQueryService"
import { OrgClickHouseRuntimeConfig } from "@maple/backend/services/org/OrgClickHouseRuntimeConfig"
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
import { makeOrgClickHouseRuntimeConfigStub } from "../../testing/org-clickhouse-settings-test-support"
import type { RetentionOverrides } from "@maple/domain/retention"
import { makeTinybirdTestClient } from "./warehouse-driver-test-support"
import { makeTenant, scopedSql } from "./warehouse-query-test-support"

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
	const orgSettingsLive = OrgClickHouseRuntimeConfig.layer.pipe(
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

const decodeJwtPayload = (token: string): Record<string, unknown> =>
	JSON.parse(Buffer.from(Str.split(".")(token)[1] ?? "", "base64url").toString("utf8")) as Record<
		string,
		unknown
	>

const isolatedRead = () =>
	WarehouseQueryService.use((service) =>
		service.compiledQueryBounded(
			makeTenant(),
			scopedSql("SELECT 1 FROM traces WHERE OrgId = 'org_test'"),
			{ requireOrgCredentials: true, responseLimits: { maxRows: 1000, maxBytes: 5000000 } },
		),
	)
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
			yield* isolatedRead()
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
			const denied = yield* Effect.flip(isolatedRead())
			assert.instanceOf(denied, WarehouseConfigError)
			assert.include(denied.message, "organization-scoped")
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
			OrgClickHouseRuntimeConfig,
			makeOrgClickHouseRuntimeConfigStub({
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
				OrgClickHouseRuntimeConfig,
				makeOrgClickHouseRuntimeConfigStub({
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
			OrgClickHouseRuntimeConfig,
			makeOrgClickHouseRuntimeConfigStub({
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
					OrgClickHouseRuntimeConfig,
					makeOrgClickHouseRuntimeConfigStub({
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
		RetentionService.use((retention) => {
			const { orgId, userId } = makeTenant()
			return retention.setOrganization(orgId, userId, overrides)
		}).pipe(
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
