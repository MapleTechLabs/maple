import * as Policy from "@maple/domain/policy"
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Schema, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"
import { clickHouseVersionAtLeast } from "@maple/domain/clickhouse"
import { OrgId, RawSqlValidationError, UserId, type TenantContext } from "@maple/domain/http"
import { prepareRawSql } from "@maple/query-engine/runtime"
import { unsafePreparedRawSqlForTests } from "@maple/query-engine/testing/raw-sql"
import { parseStatement } from "@maple-dev/effect-orm/sql"
import { EdgeCacheService, MemoryCacheBackendLive } from "@maple/cache"
import { OrgClickHouseRuntimeConfig } from "@maple/backend-core/org/OrgClickHouseRuntimeConfig"
import { TinybirdOrgTokenService } from "@maple/backend-core/warehouse/TinybirdOrgTokenService"
import { RetentionService } from "@maple/backend-core/retention/RetentionService"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import {
	cleanupTestDbs,
	createTestDb,
	type TestDb,
	TestEdgeCacheLive,
} from "@maple/backend-testing/test-pglite"
import { WarehouseQueryService } from "./WarehouseQueryService"
import { createClickHouseSqlClient } from "./clickhouse-client"
import {
	applyRealMigrations,
	clickhouseE2eEnabled,
	clickhouseExec,
	clickhousePassword,
	clickhouseUrl,
	clickhouseUser,
	uniqueDatabase,
} from "@maple/backend-testing/clickhouse-e2e-support"

const enabled = clickhouseE2eEnabled
const database = uniqueDatabase("maple_raw_sql_e2e")
const orgId = OrgId.make("org_raw_sql_e2e")

const assertSearchSchemaApplied = async (): Promise<void> => {
	const migrationRevision = Str.trim(
		await clickhouseExec(
			"SELECT count() FROM _maple_schema_migrations WHERE version = 10 FORMAT TabSeparated",
			database,
		),
	)
	assert.strictEqual(migrationRevision, "1", "performance migration 10 was not recorded")

	const portableIndexCount = Str.trim(
		await clickhouseExec(
			`SELECT count()
FROM system.data_skipping_indices
WHERE database = currentDatabase()
  AND (
    (table = 'logs' AND name IN (
      'idx_resource_attr_keys', 'idx_resource_attr_vals',
      'idx_scope_attr_keys', 'idx_scope_attr_vals',
      'idx_log_attr_keys', 'idx_log_attr_vals', 'idx_lower_body'
    ))
    OR
    (table = 'traces' AND name IN ('idx_scope_attr_keys', 'idx_scope_attr_vals'))
  )
FORMAT TabSeparated`,
			database,
		),
	)
	assert.strictEqual(portableIndexCount, "9", "portable search indexes are incomplete")

	const computedColumnCount = Str.trim(
		await clickhouseExec(
			`SELECT count()
FROM system.columns
WHERE database = currentDatabase()
  AND (
    (table = 'logs' AND name IN ('ResourceAttributeItems', 'ScopeAttributeItems', 'LogAttributeItems'))
    OR
    (table = 'traces' AND name IN ('ResourceAttributeItems', 'ScopeAttributeItems', 'SpanAttributeItems'))
  )
FORMAT TabSeparated`,
			database,
		),
	)
	assert.strictEqual(computedColumnCount, "6", "computed search columns are incomplete")

	const serverVersion = Str.trim(await clickhouseExec("SELECT version() FORMAT TabSeparated", database))
	if (!clickHouseVersionAtLeast(serverVersion, "26.2.0")) return

	const textFeatureRevision = Str.trim(
		await clickhouseExec(
			"SELECT max(revision) FROM _maple_schema_features WHERE id = 'search_text_v1' FORMAT TabSeparated",
			database,
		),
	)
	assert.strictEqual(textFeatureRevision, "1", "text search feature was not recorded")

	const textIndexCount = Str.trim(
		await clickhouseExec(
			`SELECT count()
FROM system.data_skipping_indices
WHERE database = currentDatabase()
  AND name IN (
    'idx_resource_attr_items_text', 'idx_scope_attr_items_text',
    'idx_log_attr_items_text', 'idx_span_attr_items_text', 'idx_lower_body_text'
  )
FORMAT TabSeparated`,
			database,
		),
	)
	assert.strictEqual(textIndexCount, "7", "text search indexes are incomplete")

	await clickhouseExec(
		`INSERT INTO logs (
  OrgId, Timestamp, TimestampTime, TraceId, SpanId, TraceFlags,
  SeverityText, SeverityNumber, ServiceName, Body,
  ResourceSchemaUrl, ResourceAttributes,
  ScopeSchemaUrl, ScopeName, ScopeVersion, ScopeAttributes, LogAttributes
) VALUES (
  '${orgId}', now64(9), now(), 'trace-search', 'span-search', 1,
  'ERROR', 17, 'api', 'Connection timeout while contacting database',
  '', map('deployment.environment', 'e2e'),
  '', 'e2e', '1', map(), map('db.system', 'postgresql')
)`,
		database,
	)
	const scanCount = Str.trim(
		await clickhouseExec(
			`SELECT count()
FROM logs
WHERE OrgId = '${orgId}' AND Body ILIKE '%connection timeout%'
FORMAT TabSeparated`,
			database,
		),
	)
	const indexedCount = Str.trim(
		await clickhouseExec(
			`SELECT count()
FROM logs
WHERE OrgId = '${orgId}' AND hasAllTokens(lower(Body), 'connection timeout')
SETTINGS enable_full_text_index = 1
FORMAT TabSeparated`,
			database,
		),
	)
	assert.strictEqual(indexedCount, scanCount, "indexed and fallback log search disagree")

	const explain = await clickhouseExec(
		`EXPLAIN indexes = 1
SELECT count()
FROM logs
WHERE OrgId = '${orgId}' AND hasAllTokens(lower(Body), 'connection timeout')
SETTINGS enable_full_text_index = 1`,
		database,
	)
	assert.include(explain, "idx_lower_body_text")
}

const trackedDbs: TestDb[] = []
const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
const tenant: TenantContext = {
	orgId: asOrgId(orgId),
	userId: asUserId("user_raw_sql_e2e"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const buildLayer = () => {
	const testDb = createTestDb(trackedDbs)
	const configLive = ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			TINYBIRD_HOST: "http://127.0.0.1:7181",
			TINYBIRD_TOKEN: "unused-for-vanilla-clickhouse",
			CLICKHOUSE_URL: clickhouseUrl,
			CLICKHOUSE_PROVIDER: "clickhouse",
			CLICKHOUSE_USER: clickhouseUser,
			CLICKHOUSE_PASSWORD: clickhousePassword,
			CLICKHOUSE_DATABASE: database,
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: orgId,
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "raw-sql-e2e-lookup-key",
			MAPLE_INGEST_PUBLIC_URL: "http://127.0.0.1:3474",
			MAPLE_APP_BASE_URL: "http://127.0.0.1:3471",
		}),
	)
	const envLive = EnvTestLive.pipe(Layer.provide(configLive))
	const edgeCacheLive = EdgeCacheService.layer.pipe(Layer.provide(MemoryCacheBackendLive))
	const orgSettingsLive = OrgClickHouseRuntimeConfig.layer.pipe(
		Layer.provide(Layer.mergeAll(envLive, testDb.layer, edgeCacheLive)),
	)
	const retentionLive = RetentionService.layer.pipe(
		Layer.provide(Layer.merge(testDb.layer, TestEdgeCacheLive)),
	)
	const tokensLive = TinybirdOrgTokenService.layerWithoutDependencies.pipe(
		Layer.provide(Layer.mergeAll(envLive, retentionLive)),
	)
	return Layer.effect(WarehouseQueryService, WarehouseQueryService.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(Layer.mergeAll(envLive, orgSettingsLive, tokensLive, retentionLive)),
	)
}

const expand = (sql: string) =>
	prepareRawSql({
		sql,
		orgId,
		startTime: "2026-01-01 00:00:00",
		endTime: "2026-01-01 01:00:00",
		granularitySeconds: 60,
		workload: "interactive",
	})

describe.skipIf(!enabled)("WarehouseQueryService ClickHouse raw-SQL E2E", () => {
	beforeAll(async () => {
		await clickhouseExec(`CREATE DATABASE ${database}`)
		await applyRealMigrations(database)
		await assertSearchSchemaApplied()
		await clickhouseExec(
			`INSERT INTO traces
			 (OrgId, Timestamp, TraceId, SpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode)
			 VALUES
			 ('${orgId}', now64(9), 'trace-a', 'span-a', 'GET /a', 'Server', 'api', 1000, 'Ok'),
			 ('${orgId}', now64(9), 'trace-b', 'span-b', 'GET /b', 'Server', 'worker', 2000, 'Error')`,
			database,
		)
	}, 120_000)

	afterAll(async () => {
		await cleanupTestDbs(trackedDbs)
		await clickhouseExec(`DROP DATABASE IF EXISTS ${database}`)
	}, 30_000)

	it.effect(
		"uses the configured ClickHouse password for raw SQL",
		() => {
			const layer = buildLayer()
			return Effect.gen(function* () {
				const query = yield* expand(
					"SELECT TraceId, ServiceName FROM traces WHERE $__orgFilter ORDER BY TraceId",
				)
				const rows = yield* WarehouseQueryService.use((service) =>
					service.rawSqlQuery(tenant, query.sql, {
						profile: "rawInteractive",
						context: "clickhouse.e2e.fixture",
					}),
				)
				assert.deepStrictEqual(rows, [
					{ TraceId: "trace-a", ServiceName: "api" },
					{ TraceId: "trace-b", ServiceName: "worker" },
				])
			}).pipe(Effect.provide(layer))
		},
		120_000,
	)

	it.effect(
		"accepts exactly 1,000 rows and aborts on the 1,001st streamed row",
		() => {
			const layer = buildLayer()
			return Effect.gen(function* () {
				// `traces` holds 2 rows for `orgId`, so crossing with numbers(500) yields 1,000 rows.
				const exact = yield* expand(
					"SELECT n.number FROM traces CROSS JOIN numbers(500) AS n WHERE $__orgFilter",
				)
				const rows = yield* WarehouseQueryService.use((service) =>
					service.rawSqlQuery(tenant, exact.sql),
				)
				assert.strictEqual(rows.length, 1000)

				const overflow = yield* expand(
					"SELECT n.number FROM traces CROSS JOIN numbers(25000) AS n WHERE $__orgFilter LIMIT 50000",
				)
				const error = yield* Effect.flip(
					WarehouseQueryService.use((service) => service.rawSqlQuery(tenant, overflow.sql)),
				)
				assert.instanceOf(error, RawSqlValidationError)
				assert.strictEqual(error.code, "ResourceLimit")
			}).pipe(Effect.provide(layer))
		},
		120_000,
	)

	it.effect(
		"aborts a streamed JSONEachRow response above five megabytes",
		() => {
			const layer = buildLayer()
			return Effect.gen(function* () {
				const query = yield* expand(
					"SELECT n.number, repeat('x', 10000) AS payload FROM traces CROSS JOIN numbers(300) AS n WHERE $__orgFilter",
				)
				const error = yield* Effect.flip(
					WarehouseQueryService.use((service) => service.rawSqlQuery(tenant, query.sql)),
				)
				assert.instanceOf(error, RawSqlValidationError)
				assert.match(error.message, /5000000 encoded bytes/)
			}).pipe(Effect.provide(layer))
		},
		120_000,
	)

	// Sent past the text checks on purpose: this is the server refusing, not the validator.
	it.effect(
		"runs raw SQL in the server's read-only mode, under Maple's limits",
		() => {
			const layer = buildLayer()
			return Effect.gen(function* () {
				const settings = yield* WarehouseQueryService.use((service) =>
					service.rawSqlQuery(
						tenant,
						unsafePreparedRawSqlForTests(
							"SELECT toString(getSetting('readonly')) AS readonly, toString(getSetting('max_execution_time')) AS seconds",
						),
						{ profile: "rawInteractive" },
					),
				)
				assert.deepStrictEqual(settings, [{ readonly: "1", seconds: "10" }])

				const reader = yield* Effect.flip(
					WarehouseQueryService.use((service) =>
						service.rawSqlQuery(
							tenant,
							unsafePreparedRawSqlForTests(
								"SELECT * FROM file('maple_raw_sql_e2e_absent.csv', 'CSV', 'a String')",
							),
						),
					),
				)
				assert.match(reader.message, /readonly mode/)

				const lifted = yield* Effect.flip(
					WarehouseQueryService.use((service) =>
						service.rawSqlQuery(
							tenant,
							unsafePreparedRawSqlForTests("SELECT 1 AS n SETTINGS readonly = 0"),
						),
					),
				)
				assert.match(lifted.message, /Cannot modify 'readonly'/)
			}).pipe(Effect.provide(layer))
		},
		120_000,
	)

	// Pins the wire-format parity fix itself, independent of catalog coverage:
	// the production ClickHouse client must receive 64-bit ints as JSON numbers
	// (output_format_json_quote_64bit_integers=0), exactly like the Tinybird SDK,
	// so schema-less queries decode identically on both backends.
	it("returns 64-bit integers as JSON numbers through the production client", async () => {
		const client = await Effect.runPromise(
			createClickHouseSqlClient({
				kind: "clickhouse",
				url: clickhouseUrl,
				username: clickhouseUser,
				password: clickhousePassword,
				database,
			}).pipe(Effect.provide(FetchHttpClient.layer)),
		)
		// A parsed statement, not SQL text: the driver port takes a
		// `ClickHouseStatement` so the executor owns the terminal clauses. Passing
		// a bare string reached the client as `query: undefined`, and apps/api's
		// tsconfig excludes `*.test.ts`, so only this job saw it.
		//
		// No trailing FORMAT: the client owns the output format (the executor's
		// normalizeSqlForClickHouseClient strips it on the real path).
		const result = await Effect.runPromise(
			client.sql(parseStatement("SELECT toUInt64(42) AS wide, count() AS c FROM system.one")),
		)
		const row = result.data[0]
		assert.isDefined(row)
		assert.strictEqual(typeof row.wide, "number", "UInt64 arrived as a string — the quote pin is gone")
		assert.strictEqual(row.wide, 42)
		assert.strictEqual(typeof row.c, "number")
	}, 60_000)

	// A BYO server in any zone must read zone-less literals and columns as UTC.
	// `getSetting` is '' unless the session sets it, so this fails without the
	// pin even on the UTC servers CI and local dev run.
	it("resolves zone-less DateTime literals as UTC through the production client", async () => {
		const client = await Effect.runPromise(
			createClickHouseSqlClient({
				kind: "clickhouse",
				url: clickhouseUrl,
				username: clickhouseUser,
				password: clickhousePassword,
				database,
			}).pipe(Effect.provide(FetchHttpClient.layer)),
		)
		const result = await Effect.runPromise(
			client.sql(
				parseStatement(
					"SELECT getSetting('session_timezone') AS pinned, timezone() AS tz, toUnixTimestamp(toDateTime('2026-10-07 10:00:00')) AS ts FROM system.one",
				),
			),
		)
		const row = result.data[0]
		assert.isDefined(row)
		assert.strictEqual(row.pinned, "UTC", "session_timezone was not sent")
		assert.strictEqual(row.tz, "UTC")
		assert.strictEqual(row.ts, 1791367200)
	}, 60_000)
})
