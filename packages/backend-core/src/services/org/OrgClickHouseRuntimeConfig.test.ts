import { afterEach, describe, expect, it } from "@effect/vitest"
import {
	EdgeCacheService,
	makeEdgeCacheService,
	makeMemoryBackend,
	type EdgeCacheBackend,
} from "@maple/cache"
import { clickHouseSchemaVersion, parseDesiredTables } from "@maple/domain/clickhouse"
import { OrgId, RoleName, UserId, OrgClickHouseSettingsUpsertRequest } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, ConfigProvider, Effect, Layer, Option, Schema, String as Str } from "effect"
import * as VendorFake from "@maple/backend-testing/vendor-fake"
import { Env } from "@maple/backend-platform/Env"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend-testing/test-pglite"
import {
	invalidateOrgRuntimeConfigMemo,
	ORG_CH_CONFIG_CACHE_BUCKET,
	OrgClickHouseRuntimeConfig,
	resolveClickHouseAccessHeaders,
} from "./OrgClickHouseRuntimeConfig"
import { OrgClickHouseSettingsService } from "./OrgClickHouseSettingsService"

describe("OrgClickHouseRuntimeConfig", () => {
	const trackedDbs: TestDb[] = []
	afterEach(() => cleanupTestDbs(trackedDbs))

	const asOrgId = Schema.decodeUnknownSync(OrgId)
	const asUserId = Schema.decodeUnknownSync(UserId)
	const asRole = Schema.decodeUnknownSync(RoleName)
	const ADMIN = Policy.grantsOf([asRole("org:admin")])

	const makeConfig = (extra: Record<string, string> = {}) =>
		ConfigProvider.layer(
			ConfigProvider.fromUnknown({
				PORT: "3472",
				TINYBIRD_HOST: "https://maple-managed.tinybird.co",
				TINYBIRD_TOKEN: "managed-token",
				MAPLE_AUTH_MODE: "self_hosted",
				MAPLE_ROOT_PASSWORD: "test-root-password",
				MAPLE_DEFAULT_ORG_ID: "default",
				MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
				MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "lookup-key",
				MAPLE_INGEST_PUBLIC_URL: "http://127.0.0.1:3474",
				MAPLE_APP_BASE_URL: "http://127.0.0.1:3471",
				...extra,
			}),
		)

	const makeTrackingCache = () => {
		const inner = makeMemoryBackend()
		const invalidatedKeys: Array<string> = []
		const backend: EdgeCacheBackend = {
			...inner,
			delete: (bucket, hash) =>
				Effect.andThen(
					bucket === ORG_CH_CONFIG_CACHE_BUCKET
						? Effect.sync(() => {
								invalidatedKeys.push(hash)
							})
						: Effect.void,
					inner.delete(bucket, hash),
				),
		}
		return { backend, invalidatedKeys }
	}

	/**
	 * Runtime-only layer: explicitly typed with `never` remaining requirements while providing
	 * ONLY `Database`, `Env`, and `EdgeCacheService` — proving no billing, HTTP client, or
	 * schema-apply workflow dependencies are required to construct `OrgClickHouseRuntimeConfig`.
	 */
	const makeRuntimeOnlyLayer = (
		testDb: TestDb,
		backend: EdgeCacheBackend,
		extraConfig: Record<string, string> = {},
	): Layer.Layer<OrgClickHouseRuntimeConfig, unknown> => {
		const envLive = Env.layer.pipe(Layer.provideMerge(makeConfig(extraConfig)))
		const edgeCacheLive = Layer.succeed(EdgeCacheService)(makeEdgeCacheService(backend))
		return OrgClickHouseRuntimeConfig.layer.pipe(
			Layer.provide(Layer.mergeAll(envLive, testDb.layer, edgeCacheLive)),
		)
	}

	const seedRow = (
		db: TestDb,
		orgId: string,
		chUrl: string,
		options: { readonly syncStatus?: string; readonly schemaVersion?: string | null } = {},
	) =>
		executeSql(
			db,
			`INSERT INTO org_clickhouse_settings
				(org_id, ch_url, ch_user, ch_database, sync_status, schema_version, created_at, updated_at, created_by, updated_by)
			 VALUES ($1, $2, 'default', 'maple', $3, $4, NOW(), NOW(), 'u', 'u')`,
			[orgId, chUrl, options.syncStatus ?? "connected", options.schemaVersion ?? null],
		)

	it.effect(
		"constructs and serves all runtime operations without billing, HTTP client, or workflow layers",
		() => {
			const testDb = createTestDb(trackedDbs)
			const { backend } = makeTrackingCache()
			const byoOrg = asOrgId("org_runtime_only_byo")
			const managedOrg = asOrgId("org_runtime_only_managed")

			return Effect.gen(function* () {
				const runtime = yield* OrgClickHouseRuntimeConfig
				yield* Effect.promise(() =>
					seedRow(testDb, byoOrg, "https://runtime-only.example", {
						syncStatus: "connected",
						schemaVersion: clickHouseSchemaVersion,
					}),
				)

				yield* runtime.primeRuntimeConfigs([byoOrg, managedOrg])

				const resolvedByo = yield* runtime.resolveRuntimeConfig(byoOrg)
				expect(Option.isSome(resolvedByo)).toBe(true)
				if (Option.isSome(resolvedByo)) {
					expect(resolvedByo.value.url).toBe("https://runtime-only.example")
				}
				expect(Option.isNone(yield* runtime.resolveRuntimeConfig(managedOrg))).toBe(true)
				expect(yield* runtime.isWarehouseWriteReady(byoOrg)).toBe(true)
				expect(yield* runtime.isWarehouseWriteReady(managedOrg)).toBe(false)

				// Retry gate boolean: true for BYO override, false for managed null entry.
				expect(yield* runtime.invalidateRuntimeConfig(byoOrg)).toBe(true)
				expect(yield* runtime.invalidateRuntimeConfig(managedOrg)).toBe(false)
			}).pipe(Effect.provide(makeRuntimeOnlyLayer(testDb, backend)))
		},
	)

	it.effect("reflects write-readiness flips immediately even while cached routing is still warm", () => {
		const testDb = createTestDb(trackedDbs)
		const { backend } = makeTrackingCache()
		const orgId = asOrgId("org_runtime_readiness_warm_cache")

		return Effect.gen(function* () {
			const runtime = yield* OrgClickHouseRuntimeConfig
			yield* Effect.promise(() =>
				seedRow(testDb, orgId, "https://initial.example", {
					syncStatus: "connected",
					schemaVersion: null,
				}),
			)

			// Warm the routing memo + shared cache while schema is not yet ready.
			const initialRoute = yield* runtime.resolveRuntimeConfig(orgId)
			expect(Option.isSome(initialRoute)).toBe(true)
			if (Option.isSome(initialRoute)) {
				expect(initialRoute.value.url).toBe("https://initial.example")
			}
			expect(yield* runtime.isWarehouseWriteReady(orgId)).toBe(false)

			// Flip readiness to ready AND change ch_url directly in Postgres without busting cache.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"UPDATE org_clickhouse_settings SET schema_version = $2, ch_url = $3 WHERE org_id = $1",
					[orgId, clickHouseSchemaVersion, "https://mutated-after-warm.example"],
				),
			)

			// Readiness must read fresh and flip to true immediately, while routing still serves warm cache.
			expect(yield* runtime.isWarehouseWriteReady(orgId)).toBe(true)
			const stillWarmAfterReady = yield* runtime.resolveRuntimeConfig(orgId)
			expect(Option.isSome(stillWarmAfterReady)).toBe(true)
			if (Option.isSome(stillWarmAfterReady)) {
				expect(stillWarmAfterReady.value.url).toBe("https://initial.example")
			}

			// Flip readiness back off via sync_status while the cached route is still warm.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"UPDATE org_clickhouse_settings SET sync_status = 'error' WHERE org_id = $1",
					[orgId],
				),
			)
			expect(yield* runtime.isWarehouseWriteReady(orgId)).toBe(false)
			const stillWarmAfterError = yield* runtime.resolveRuntimeConfig(orgId)
			expect(Option.isSome(stillWarmAfterError)).toBe(true)
			if (Option.isSome(stillWarmAfterError)) {
				expect(stillWarmAfterError.value.url).toBe("https://initial.example")
			}
		}).pipe(Effect.provide(makeRuntimeOnlyLayer(testDb, backend)))
	})

	it.effect("admin saves, schema repair and deletion invalidate local and shared routing caches", () => {
		const testDb = createTestDb(trackedDbs)
		const { backend, invalidatedKeys } = makeTrackingCache()
		const orgId = asOrgId("org_runtime_admin_invalidation")
		const userId = asUserId("user_admin")
		const envLive = Env.layer.pipe(Layer.provideMerge(makeConfig()))
		const edgeCacheLive = Layer.succeed(EdgeCacheService)(makeEdgeCacheService(backend))
		const layer = Layer.mergeAll(
			OrgClickHouseRuntimeConfig.layer,
			OrgClickHouseSettingsService.layer,
		).pipe(Layer.provide(Layer.mergeAll(envLive, testDb.layer, edgeCacheLive)))

		const desired = parseDesiredTables()
		const tablesBody = Arr.join(
			Arr.map(desired, (table) =>
				JSON.stringify({
					name: table.name,
					engine: table.kind === "materialized_view" ? "MaterializedView" : "MergeTree",
				}),
			),
			"\n",
		)
		const columnsBody = Arr.join(
			Arr.flatMap(desired, (table) =>
				Arr.map(table.columns, (column) =>
					JSON.stringify({ table: table.name, name: column.name, type: column.type }),
				),
			),
			"\n",
		)

		const clickHouse = VendorFake.make({
			routes: [
				{
					respond: ({ body }) => {
						if (Str.includes("FROM system.tables")(body)) return VendorFake.text(tablesBody)
						if (Str.includes("FROM system.columns")(body)) return VendorFake.text(columnsBody)
						return VendorFake.text("1\n")
					},
				},
			],
		})

		return Effect.gen(function* () {
			const settings = yield* OrgClickHouseSettingsService
			const runtime = yield* OrgClickHouseRuntimeConfig

			// Prime a managed `null` entry into both memo and shared cache.
			expect(Option.isNone(yield* runtime.resolveRuntimeConfig(orgId))).toBe(true)

			// Save via admin service -> must bust both memo and shared cache.
			yield* settings
				.upsert(
					orgId,
					userId,
					ADMIN,
					new OrgClickHouseSettingsUpsertRequest({
						url: "https://saved.example",
						user: "default",
						database: "maple",
					}),
				)
				.pipe(Effect.provide(clickHouse.layer))
			expect(invalidatedKeys.length).toBe(1)

			expect(Option.isSome(yield* runtime.resolveRuntimeConfig(orgId))).toBe(true)
			// A second isolate must also see the saved route.
			invalidateOrgRuntimeConfigMemo(orgId)
			const afterSave = yield* runtime.resolveRuntimeConfig(orgId)
			expect(Option.isSome(afterSave)).toBe(true)
			if (Option.isSome(afterSave)) {
				expect(afterSave.value.url).toBe("https://saved.example")
			}
			expect(yield* runtime.isWarehouseWriteReady(orgId)).toBe(false)

			// Schema repair via schemaDiff self-heal -> must bust both memo and shared cache again.
			const diff = yield* settings.schemaDiff(orgId, ADMIN).pipe(Effect.provide(clickHouse.layer))
			expect(diff.appliedSchemaVersion).toBe(clickHouseSchemaVersion)
			expect(invalidatedKeys.length).toBe(2)
			expect(yield* runtime.isWarehouseWriteReady(orgId)).toBe(true)

			// Warm the repaired route before deleting it. Both isolates must return to managed storage.
			expect(Option.isSome(yield* runtime.resolveRuntimeConfig(orgId))).toBe(true)
			yield* settings.delete(orgId, ADMIN)
			expect(invalidatedKeys.length).toBe(3)
			expect(Option.isNone(yield* runtime.resolveRuntimeConfig(orgId))).toBe(true)
			invalidateOrgRuntimeConfigMemo(orgId)
			expect(Option.isNone(yield* runtime.resolveRuntimeConfig(orgId))).toBe(true)
		}).pipe(Effect.provide(layer))
	})

	it("resolveClickHouseAccessHeaders emits only per-org credentials over HTTPS", () => {
		expect(
			resolveClickHouseAccessHeaders(
				{ accessClientId: "  org-id.access ", accessClientSecret: " org-secret " },
				"https://byo.example.test",
			),
		).toEqual({
			"CF-Access-Client-Id": "org-id.access",
			"CF-Access-Client-Secret": "org-secret",
		})
		// Never emits over plaintext HTTP.
		expect(
			resolveClickHouseAccessHeaders(
				{ accessClientId: "org-id.access", accessClientSecret: "org-secret" },
				"http://byo.example.test",
			),
		).toBeUndefined()
		// Never emits when per-org credentials are missing or partial.
		expect(resolveClickHouseAccessHeaders({}, "https://byo.example.test")).toBeUndefined()
		expect(
			resolveClickHouseAccessHeaders({ accessClientId: "org-id.access" }, "https://byo.example.test"),
		).toBeUndefined()
		expect(
			resolveClickHouseAccessHeaders({ accessClientSecret: "org-secret" }, "https://byo.example.test"),
		).toBeUndefined()
	})
})
