import * as Policy from "@maple/domain/policy"
import { OrgClickHouseSettingsEncryptionError } from "@maple/domain/http"
// BOUNDARY-FILE: Test doubles preserve opaque values so the consuming boundary can be exercised.
import { afterEach, describe, expect, it, layer } from "@effect/vitest"
import {
	OrgClickHouseSettingsForbiddenError,
	OrgClickHouseSettingsPersistenceError,
	OrgClickHouseSettingsUpsertRequest,
	OrgClickHouseSettingsUpstreamRejectedError,
	OrgClickHouseSettingsUpstreamUnavailableError,
	OrgClickHouseSettingsStoredConfigInvalidError,
	OrgClickHouseSettingsValidationError,
	OrgId,
	RoleName,
	UserId,
} from "@maple/domain/http"
import {
	EdgeCacheService,
	type EdgeCacheBackend,
	makeEdgeCacheService,
	MemoryCacheBackendLive,
} from "@maple/cache"
import {
	Cause,
	ConfigProvider,
	Effect,
	Exit,
	Layer,
	Option,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import { FetchHttpClient } from "effect/http"
import { clickHouseSchemaVersion, type TableDiffEntry } from "@maple/domain/clickhouse"
import { Env } from "@maple/backend-platform/Env"
import { parseSecretKeyring, sealSecret } from "@maple/backend-platform/SecretBox"
import { clickHousePasswordSlot } from "@maple/backend-platform/secret-slots"
import { ClickHouseSettingsStore } from "./ClickHouseSettingsStore"
import { SchemaApplyWorkflow, WorkflowStartError } from "@maple/backend-platform/bindings"
import { BillingCustomerResolver } from "@maple/backend-core/billing/BillingCustomerResolver"
import { AutumnClient, type AutumnResult } from "@maple/backend-core/billing/autumn-http"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import {
	invalidateOrgRuntimeConfigMemo,
	OrgClickHouseRuntimeConfig,
	validateClickHouseCredentialTransport,
} from "./OrgClickHouseRuntimeConfig"
import {
	type ClickHouseExecConfig,
	decodeSkippedEntries,
	execClickHouse,
	isRetryableUpstream,
	OrgClickHouseSettingsService,
	shouldHealSchemaVersion,
	normalizeHttpUrl,
	validateClickHouseDatabase,
} from "./OrgClickHouseSettingsService"

// `execClickHouse` runs through Effect's HttpClient. We inject a stub `fetch` via
// `FetchHttpClient.Fetch` (deterministic per run — no global mutation) and assert
// both the mapped error AND the number of fetch attempts, which is how we verify
// the retry policy (only transient gateway/network failures are retried, never
// timeouts or genuine ClickHouse SQL errors).

const CONFIG: ClickHouseExecConfig = {
	url: "https://clickhouse.example.test",
	user: "default",
	password: "secret",
	database: "maple",
}

const mockResponse = (body: string, status: number): Response => new Response(body, { status })

const makeFetch = (impl: () => Promise<Response>) => {
	const state = { calls: 0 }
	const fetchImpl = (() => {
		state.calls += 1
		return impl()
	}) as typeof globalThis.fetch
	return { state, fetchImpl }
}

const run = (sql: string, fetchImpl: typeof globalThis.fetch) =>
	execClickHouse(CONFIG, sql).pipe(Effect.provideService(FetchHttpClient.Fetch, fetchImpl))

const getError = <A, E>(exit: Exit.Exit<A, E>): unknown => {
	if (!Exit.isFailure(exit)) return undefined
	const failure = Option.getOrUndefined(Exit.findErrorOption(exit))
	if (failure !== undefined) return failure
	return Cause.squash(exit.cause)
}

const unavailable = (statusCode: number | null) =>
	new OrgClickHouseSettingsUpstreamUnavailableError({ message: "x", statusCode })
const rejected = (statusCode: number | null) =>
	new OrgClickHouseSettingsUpstreamRejectedError({ message: "x", statusCode })

it.effect("validateClickHouseCredentialTransport", () =>
	Effect.gen(function* () {
		{
			// rejects sending a ClickHouse password over plaintext HTTP
			const exit = yield* validateClickHouseCredentialTransport(
				"http://clickhouse.example.test",
				"secret",
			).pipe(Effect.exit)
			expect(getError(exit)).toBeInstanceOf(OrgClickHouseSettingsValidationError)
		}

		// allows HTTPS credentials and passwordless HTTP
		yield* validateClickHouseCredentialTransport("https://clickhouse.example.test", "secret")
		yield* validateClickHouseCredentialTransport("http://clickhouse.example.test", "")

		{
			// rejects URL-embedded userinfo even without a separate password
			const exit = yield* validateClickHouseCredentialTransport(
				"https://user:secret@clickhouse.example.test",
				"",
			).pipe(Effect.exit)
			expect(getError(exit)).toBeInstanceOf(OrgClickHouseSettingsValidationError)
		}

		// rejects private, loopback, and metadata hosts on stored URLs
		for (const url of [
			"http://127.0.0.1:8123",
			"http://169.254.169.254/latest/meta-data/",
			"https://10.0.0.5:8443",
			"https://localhost:8443",
		]) {
			const exit = yield* validateClickHouseCredentialTransport(url, "").pipe(Effect.exit)
			expect(getError(exit)).toBeInstanceOf(OrgClickHouseSettingsValidationError)
		}
		{
			// does not echo credentials or raw URL text on unparseable stored URLs
			const exit = yield* validateClickHouseCredentialTransport(
				"https://u:s3cret@ch.example.com:99999/",
				"",
			).pipe(Effect.exit)
			const error = getError(exit)
			expect(error).toBeInstanceOf(OrgClickHouseSettingsValidationError)
			expect((error as OrgClickHouseSettingsValidationError).message).toBe(
				"Stored ClickHouse URL is invalid",
			)
		}

		// allows pre-existing stored HTTPS URLs that already carry a query string
		yield* validateClickHouseCredentialTransport(
			"https://clickhouse.example.test/?database=default",
			"secret",
		)
	}),
)

it.effect("normalizeHttpUrl", () =>
	Effect.gen(function* () {
		// rejects URLs with query parameters or fragments on save
		for (const url of [
			"https://clickhouse.example.test/?readonly=0",
			"https://clickhouse.example.test/#frag",
		]) {
			const exit = yield* normalizeHttpUrl(url).pipe(Effect.exit)
			expect(getError(exit)).toBeInstanceOf(OrgClickHouseSettingsValidationError)
		}

		// does not echo credentials or raw URL text on unparseable input
		const exit = yield* normalizeHttpUrl("https://u:s3cret@ch.example.com:99999/").pipe(Effect.exit)
		const error = getError(exit)
		expect(error).toBeInstanceOf(OrgClickHouseSettingsValidationError)
		expect((error as OrgClickHouseSettingsValidationError).message).toBe("ClickHouse URL is invalid")
	}),
)

it.effect("validateClickHouseDatabase", () =>
	Effect.gen(function* () {
		// accepts valid ClickHouse database identifiers and trims surrounding whitespace
		for (const [input, expected] of [
			["default", "default"],
			["  maple  ", "maple"],
			["prod_otel_01", "prod_otel_01"],
			["maple-prod", "maple-prod"],
			["_internal", "_internal"],
			["123_db", "123_db"],
		] as const) {
			expect(yield* validateClickHouseDatabase(input)).toBe(expected)
		}

		// rejects empty names, quotes, backslashes, and non-identifier characters
		for (const invalid of [
			"",
			"   ",
			"x\\' OR 1=1 --",
			"db'name",
			"db\\name",
			"db`name",
			"db;DROP TABLE traces",
			"db name",
			"-leading-hyphen",
			Str.repeat(129)("a"),
		]) {
			const exit = yield* validateClickHouseDatabase(invalid).pipe(Effect.exit)
			expect(getError(exit)).toBeInstanceOf(OrgClickHouseSettingsValidationError)
		}
	}),
)

describe("shouldHealSchemaVersion", () => {
	const REV = "019c3db4cf690e3748b302098cae4c9213d18c55355db9fc68ea44982c7a980a"
	const STALE = "4d5d918315933608d316aa8d6e6b57948f15a3fdca2fa6226aa271553f0b0520"
	const upToDate = (name: string): TableDiffEntry => ({
		status: "up_to_date",
		name,
		kind: "table",
	})
	const inSync: ReadonlyArray<TableDiffEntry> = [upToDate("traces"), upToDate("logs")]

	it("heals when the live schema is in sync but the stored revision is stale", () => {
		// The exact production case: CH applied via the standalone CLI (so Maple's database was never
		// stamped) or a revision bump left it behind, yet every table is up_to_date.
		expect.soft(shouldHealSchemaVersion(inSync, STALE, REV)).toBe(true)
		expect.soft(shouldHealSchemaVersion(inSync, null, REV)).toBe(true)

		// does not heal when the stored revision already matches
		expect.soft(shouldHealSchemaVersion(inSync, REV, REV)).toBe(false)

		// does not heal when any table is missing or drifted
		const missing: ReadonlyArray<TableDiffEntry> = [
			upToDate("traces"),
			{ status: "missing", name: "logs", kind: "table" },
		]
		const drifted: ReadonlyArray<TableDiffEntry> = [
			{ status: "drifted", name: "traces", kind: "table", columnDrifts: [] },
		]
		expect.soft(shouldHealSchemaVersion(missing, STALE, REV)).toBe(false)
		expect.soft(shouldHealSchemaVersion(drifted, STALE, REV)).toBe(false)

		// does not heal off an empty diff (degenerate / failed schema fetch)
		expect.soft(shouldHealSchemaVersion([], STALE, REV)).toBe(false)
	})
})

it("decodeSkippedEntries", () => {
	// surfaces the workflow's skipped-migration entries from the run row
	// A non-gating migration that fails after its DROP VIEW leaves the view
	// absent while the run still reports "succeeded" — the skipped list is the
	// only operator-visible trace, so the status endpoint must carry it.
	expect
		.soft(
			decodeSkippedEntries([
				{ id: "migration_20", reason: "ClickHouse 241: quota exceeded" },
				{ id: "feature_reconciliation", reason: "version probe failed" },
			]),
		)
		.toEqual([
			{ id: "migration_20", reason: "ClickHouse 241: quota exceeded" },
			{ id: "feature_reconciliation", reason: "version probe failed" },
		])

	// reads unrecognised or absent jsonb shapes as no skips
	expect.soft(decodeSkippedEntries(null)).toEqual([])
	expect.soft(decodeSkippedEntries(undefined)).toEqual([])
	expect.soft(decodeSkippedEntries("oops")).toEqual([])
	expect.soft(decodeSkippedEntries([{ name: "legacy-shape", reason: "x" }])).toEqual([])
})

describe("isRetryableUpstream", () => {
	it("retries transient gateway/proxy codes and network failures, nothing else", () => {
		expect(isRetryableUpstream(unavailable(null))).toBe(true) // connection reset/refused
		expect(isRetryableUpstream(unavailable(502))).toBe(true)
		expect(isRetryableUpstream(unavailable(503))).toBe(true)
		expect(isRetryableUpstream(unavailable(504))).toBe(true)
		expect(isRetryableUpstream(unavailable(520))).toBe(true)
		expect(isRetryableUpstream(unavailable(524))).toBe(true) // Cloudflare edge timeout
		expect(isRetryableUpstream(unavailable(529))).toBe(true)

		expect(isRetryableUpstream(unavailable(408))).toBe(false) // our own timeout
		expect(isRetryableUpstream(unavailable(500))).toBe(false) // ClickHouse SQL error
		expect(isRetryableUpstream(unavailable(501))).toBe(false)
		expect(isRetryableUpstream(rejected(400))).toBe(false) // 4xx rejection
		expect(isRetryableUpstream(rejected(401))).toBe(false)
	})
})

layer(FetchHttpClient.layer, { excludeTestServices: true })("execClickHouse", (it) => {
	it.effect("uses manual redirects and rejects every 3xx without following it", () =>
		Effect.gen(function* () {
			{
				let redirectMode: RequestInit["redirect"]
				let calls = 0
				const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
					calls += 1
					redirectMode = init?.redirect
					return new Response("moved", {
						status: 307,
						headers: { Location: "https://attacker.example/steal" },
					})
				}) as typeof fetch
				const exit = yield* run("SELECT 1", fetchImpl).pipe(Effect.exit)
				const failure = getError(exit)
				expect(failure).toBeInstanceOf(OrgClickHouseSettingsUpstreamRejectedError)
				expect((failure as OrgClickHouseSettingsUpstreamRejectedError).statusCode).toBe(307)
				expect(redirectMode).toBe("manual")
				expect(calls).toBe(1)
			}
			{
				// maps a Cloudflare 524 to a clear, actionable message (and retries 52x)
				const { state, fetchImpl } = makeFetch(() =>
					Promise.resolve(mockResponse("error code: 524", 524)),
				)

				const exit = yield* run("SELECT 1", fetchImpl).pipe(Effect.exit)

				expect(Exit.isFailure(exit)).toBe(true)
				const err = getError(exit)
				expect(err).toBeInstanceOf(OrgClickHouseSettingsUpstreamUnavailableError)
				expect((err as OrgClickHouseSettingsUpstreamUnavailableError).statusCode).toBe(524)
				expect((err as OrgClickHouseSettingsUpstreamUnavailableError).message).toContain(
					"Cloudflare 524",
				)
				expect((err as OrgClickHouseSettingsUpstreamUnavailableError).message).toContain("allowlist")
				// 52x is transient → 1 initial attempt + 2 retries.
				expect(state.calls).toBe(3)
			}
			{
				// retries a transient 503 then succeeds
				const { state, fetchImpl } = makeFetch(() =>
					Promise.resolve(
						state.calls === 1 ? mockResponse("bad gateway", 503) : mockResponse("ok", 200),
					),
				)

				const text = yield* run("SELECT 1", fetchImpl)

				expect(text).toBe("ok")
				expect(state.calls).toBe(2)
			}
			{
				// rejects an endless response body without retrying instead of buffering it
				const pulled = { count: 0 }
				const chunk = new TextEncoder().encode(Str.repeat(64 * 1024)("x"))
				const { state, fetchImpl } = makeFetch(() =>
					Promise.resolve(
						new Response(
							new ReadableStream<Uint8Array>({
								pull: (controller) => {
									pulled.count++
									controller.enqueue(chunk)
								},
							}),
							{ status: 200 },
						),
					),
				)

				const exit = yield* run("SELECT 1", fetchImpl).pipe(Effect.exit)

				expect(getError(exit)).toBeInstanceOf(OrgClickHouseSettingsUpstreamRejectedError)
				expect(state.calls).toBe(1)
				expect(pulled.count).toBeLessThan(200)
			}
			{
				// reads a normal multi-chunk body in full
				const parts = ['{"name":"a"}\n', '{"name":"b"}\n']
				const { fetchImpl } = makeFetch(() =>
					Promise.resolve(
						new Response(
							new ReadableStream<Uint8Array>({
								start: (controller) => {
									Arr.forEach(parts, (part) =>
										controller.enqueue(new TextEncoder().encode(part)),
									)
									controller.close()
								},
							}),
							{ status: 200 },
						),
					),
				)
				expect(yield* run("SELECT name", fetchImpl)).toBe(Arr.join(parts, ""))
			}
			{
				// does NOT retry a 4xx rejection
				const { state, fetchImpl } = makeFetch(() =>
					Promise.resolve(mockResponse("Syntax error", 400)),
				)

				const exit = yield* run("SELEKT 1", fetchImpl).pipe(Effect.exit)

				expect(Exit.isFailure(exit)).toBe(true)
				expect(getError(exit)).toBeInstanceOf(OrgClickHouseSettingsUpstreamRejectedError)
				expect(state.calls).toBe(1)
			}
			{
				// does NOT retry a ClickHouse 500 SQL error (carries the DB::Exception text)
				const { state, fetchImpl } = makeFetch(() =>
					Promise.resolve(mockResponse("Code: 60. DB::Exception: UNKNOWN_TABLE", 500)),
				)

				const exit = yield* run("SELECT * FROM nope", fetchImpl).pipe(Effect.exit)

				expect(Exit.isFailure(exit)).toBe(true)
				const err = getError(exit)
				expect(err).toBeInstanceOf(OrgClickHouseSettingsUpstreamUnavailableError)
				expect((err as OrgClickHouseSettingsUpstreamUnavailableError).statusCode).toBe(500)
				// Generic upstream message, NOT the Cloudflare 52x guidance.
				expect((err as OrgClickHouseSettingsUpstreamUnavailableError).message).toContain(
					"ClickHouse upstream error (500)",
				)
				expect((err as OrgClickHouseSettingsUpstreamUnavailableError).message).not.toContain(
					"Cloudflare",
				)
				expect(state.calls).toBe(1)
			}
		}),
	)
})

// `resolveRuntimeConfig` runs on the hot path of every warehouse SQL execution
// (and once per missing bucket in the cache fan-out), so it must never block on
// Postgres. It answers from a module-scoped in-isolate memo served
// stale-while-revalidate, decrypting per-request.
//
// These tests pin the three branches that behaviour turns on — fresh, stale
// (serve + refresh in the background), and past the hard ceiling (block) — plus
// the invalidation that a settings write performs.
//
// The memo is MODULE-scoped, so it outlives any one test: every test here must
// use its own `orgId` or it will read another test's entry.
describe("resolveRuntimeConfig caching", () => {
	const cacheTrackedDbs: TestDb[] = []
	afterEach(async () => {
		await cleanupTestDbs(cacheTrackedDbs)
	})

	const asOrgId = Schema.decodeUnknownSync(OrgId)
	const asRole = Schema.decodeUnknownSync(RoleName)

	const configLive = ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			TINYBIRD_HOST: "https://maple-managed.tinybird.co",
			TINYBIRD_TOKEN: "managed-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "lookup-key",
			MAPLE_INGEST_PUBLIC_URL: "http://127.0.0.1:3474",
			MAPLE_APP_BASE_URL: "http://127.0.0.1:3471",
		}),
	)

	// Most tests below isolate the in-isolate memo. Keep EdgeCacheService present
	// (it is a required dependency) while making its backend a deliberate miss.
	const missOnlyBackend: EdgeCacheBackend = {
		name: "memory",
		get: () => Effect.undefined,
		put: () => Effect.void,
		delete: () => Effect.void,
	}

	const buildLayer = (testDb: TestDb) => {
		const envLive = Env.layer.pipe(Layer.provide(configLive))
		const edgeCacheLive = Layer.succeed(EdgeCacheService)(makeEdgeCacheService(missOnlyBackend))
		return Layer.mergeAll(OrgClickHouseRuntimeConfig.layer, OrgClickHouseSettingsService.layer).pipe(
			Layer.provide(Layer.mergeAll(envLive, testDb.layer, edgeCacheLive)),
		)
	}

	const buildCachedLayer = (testDb: TestDb) => {
		const envLive = Env.layer.pipe(Layer.provide(configLive))
		const edgeCacheLive = EdgeCacheService.layer.pipe(Layer.provide(MemoryCacheBackendLive))
		return Layer.mergeAll(OrgClickHouseRuntimeConfig.layer, OrgClickHouseSettingsService.layer).pipe(
			Layer.provide(Layer.mergeAll(envLive, testDb.layer, edgeCacheLive)),
		)
	}

	const seedRow = (db: TestDb, orgId: string, chUrl: string) =>
		executeSql(
			db,
			`INSERT INTO org_clickhouse_settings
				(org_id, ch_url, ch_user, ch_database, sync_status, created_at, updated_at, created_by, updated_by)
			 VALUES ($1, $2, 'default', 'maple', 'connected', NOW(), NOW(), 'u', 'u')`,
			[orgId, chUrl],
		)

	/** A row with a stored password, sealed for its org under the key `configLive` carries. */
	const seedPasswordRow = async (db: TestDb, orgId: string, chUrl: string) => {
		const onError = (message: string) => new OrgClickHouseSettingsEncryptionError({ message })
		const encrypted = await Effect.runPromise(
			parseSecretKeyring(
				{ primary: Buffer.alloc(32, 5).toString("base64"), decryptOnly: Option.none() },
				onError,
			).pipe(
				Effect.flatMap((keyring) =>
					sealSecret(keyring, clickHousePasswordSlot, { orgId, chUrl }, "stored-password", onError),
				),
			),
		)
		await executeSql(
			db,
			`INSERT INTO org_clickhouse_settings
				(org_id, ch_url, ch_user, ch_database, ch_password_ciphertext, ch_password_iv,
				 ch_password_tag, sync_status, created_at, updated_at, created_by, updated_by)
			 VALUES ($1, $2, 'default', 'maple', $3, $4, $5, 'connected', NOW(), NOW(), 'u', 'u')`,
			[orgId, chUrl, encrypted.ciphertext, encrypted.iv, encrypted.tag],
		)
	}

	const expectSome = <A>(o: Option.Option<A>): A => {
		expect(Option.isSome(o)).toBe(true)
		return (o as Option.Some<A>).value
	}

	const buildLayerIgnoring = (testDb: TestDb, environment: string) => {
		const ignoringConfig = ConfigProvider.layer(
			ConfigProvider.fromUnknown({
				PORT: "3472",
				TINYBIRD_HOST: "https://maple-managed.tinybird.co",
				TINYBIRD_TOKEN: "managed-token",
				MAPLE_AUTH_MODE: "self_hosted",
				MAPLE_ROOT_PASSWORD: "test-root-password",
				MAPLE_DEFAULT_ORG_ID: "default",
				MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString("base64"),
				MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "lookup-key",
				MAPLE_INGEST_PUBLIC_URL: "http://127.0.0.1:3474",
				MAPLE_APP_BASE_URL: "http://127.0.0.1:3471",
				MAPLE_ENVIRONMENT: environment,
				MAPLE_IGNORE_ORG_CLICKHOUSE: "1",
			}),
		)
		const envLive = Env.layer.pipe(Layer.provide(ignoringConfig))
		const edgeCacheLive = Layer.succeed(EdgeCacheService)(makeEdgeCacheService(missOnlyBackend))
		return OrgClickHouseRuntimeConfig.layer.pipe(
			Layer.provide(Layer.mergeAll(envLive, testDb.layer, edgeCacheLive)),
		)
	}

	it.effect("MAPLE_IGNORE_ORG_CLICKHOUSE routes a BYO org to the managed warehouse in development", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_ignored_in_dev"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseRuntimeConfig
					yield* Effect.promise(() => seedRow(testDb, orgId, "https://byo.example"))
					const resolved = yield* service.resolveRuntimeConfig(asOrgId(orgId))
					expect(Option.isNone(resolved)).toBe(true)
					expect(yield* service.isWarehouseWriteReady(asOrgId(orgId))).toBe(false)
				}).pipe(Effect.provide(buildLayerIgnoring(testDb, "development")))
			}
			{
				// MAPLE_IGNORE_ORG_CLICKHOUSE is ignored outside development
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_not_ignored_in_prod"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseRuntimeConfig
					yield* Effect.promise(() => seedRow(testDb, orgId, "https://byo.example"))
					const resolved = yield* service.resolveRuntimeConfig(asOrgId(orgId))
					expect(expectSome(resolved).url).toBe("https://byo.example")
				}).pipe(Effect.provide(buildLayerIgnoring(testDb, "production")))
			}
			{
				// distinguishes invalid saved settings from invalid request input
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_invalid_saved_config"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseRuntimeConfig
					yield* Effect.promise(() => seedRow(testDb, orgId, "ftp://clickhouse.example.test"))
					const exit = yield* service.resolveRuntimeConfig(asOrgId(orgId)).pipe(Effect.exit)
					const error = getError(exit)
					expect(error).toBeInstanceOf(OrgClickHouseSettingsStoredConfigInvalidError)
					if (!Schema.is(OrgClickHouseSettingsStoredConfigInvalidError)(error)) return
					expect(error.cause).toBeInstanceOf(OrgClickHouseSettingsValidationError)
				}).pipe(Effect.provide(buildLayer(testDb)))
			}
			{
				// the settings page still reports a settings database outage as its own error
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = asOrgId("org_ch_settings_db_down")
				const admin = Policy.grantsOf([asRole("org:admin")])
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseSettingsService
					yield* Effect.promise(() =>
						executeSql(testDb, "DROP TABLE org_clickhouse_settings CASCADE"),
					)
					const get = getError(yield* service.get(orgId, admin).pipe(Effect.exit))
					const remove = getError(yield* service.delete(orgId, admin).pipe(Effect.exit))
					expect(get).toBeInstanceOf(OrgClickHouseSettingsPersistenceError)
					expect(remove).toBeInstanceOf(OrgClickHouseSettingsPersistenceError)
				}).pipe(Effect.provide(buildLayer(testDb)))
			}
			{
				// serves the config from cache — a direct Postgres mutation stays invisible
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_cache"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseRuntimeConfig
					yield* Effect.promise(() => seedRow(testDb, orgId, "https://a.example"))

					const first = yield* service.resolveRuntimeConfig(asOrgId(orgId))
					expect(expectSome(first).url).toBe("https://a.example")

					// Mutate the row directly in Postgres; a cached resolve must NOT see it.
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"UPDATE org_clickhouse_settings SET ch_url = $2 WHERE org_id = $1",
							[orgId, "https://b.example"],
						),
					)

					const second = yield* service.resolveRuntimeConfig(asOrgId(orgId))
					// Still the original URL → proves the second resolve never hit Postgres.
					expect(expectSome(second).url).toBe("https://a.example")
				}).pipe(Effect.provide(buildLayer(testDb)))
			}
			{
				// primeRuntimeConfigs warms many orgs at once, memoizing the managed org as null
				const testDb = createTestDb(cacheTrackedDbs)
				const byoOrg = "org_ch_prime_byo"
				const managedOrg = "org_ch_prime_managed"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseRuntimeConfig
					yield* Effect.promise(() => seedRow(testDb, byoOrg, "https://primed.example"))

					// One call covering both orgs — the managed one has no settings row at all.
					yield* service.primeRuntimeConfigs([asOrgId(byoOrg), asOrgId(managedOrg)])

					// Move Postgres out from under both entries. Neither resolve may see it.
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"UPDATE org_clickhouse_settings SET ch_url = $2 WHERE org_id = $1",
							[byoOrg, "https://changed.example"],
						),
					)
					yield* Effect.promise(() => seedRow(testDb, managedOrg, "https://appeared.example"))

					const byo = yield* service.resolveRuntimeConfig(asOrgId(byoOrg))
					expect(expectSome(byo).url).toBe("https://primed.example")

					// The negative answer has to be memoized too — it is the common case
					// (managed orgs route to Tinybird) and the whole point of priming them.
					const managed = yield* service.resolveRuntimeConfig(asOrgId(managedOrg))
					expect(Option.isNone(managed)).toBe(true)
				}).pipe(Effect.provide(buildLayer(testDb)))
			}
		}),
	)

	it.effect("primeRuntimeConfigs leaves a still-fresh entry alone", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_prime_fresh"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseRuntimeConfig
					yield* Effect.promise(() => seedRow(testDb, orgId, "https://fresh.example"))

					// Populate the memo, then change Postgres behind it.
					yield* service.resolveRuntimeConfig(asOrgId(orgId))
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"UPDATE org_clickhouse_settings SET ch_url = $2 WHERE org_id = $1",
							[orgId, "https://rewritten.example"],
						),
					)

					// Priming must skip an entry inside its fresh window, so this cannot
					// pull the newer row forward — priming is an optimization, never a
					// refresh, and must not change what a caller would otherwise observe.
					yield* service.primeRuntimeConfigs([asOrgId(orgId)])

					const resolved = yield* service.resolveRuntimeConfig(asOrgId(orgId))
					expect(expectSome(resolved).url).toBe("https://fresh.example")
				}).pipe(Effect.provide(buildLayer(testDb)))
			}
			{
				// a settings write busts the cached entry
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_invalidate"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseSettingsService
					const runtimeConfig = yield* OrgClickHouseRuntimeConfig
					yield* Effect.promise(() => seedRow(testDb, orgId, "https://a.example"))

					const before = yield* runtimeConfig.resolveRuntimeConfig(asOrgId(orgId))
					expect(Option.isSome(before)).toBe(true)

					yield* service.delete(asOrgId(orgId), Policy.grantsOf([asRole("org:admin")]))

					const after = yield* runtimeConfig.resolveRuntimeConfig(asOrgId(orgId))
					// Would still be a stale `Some` if the write had not busted the cache.
					expect(Option.isNone(after)).toBe(true)
				}).pipe(Effect.provide(buildLayer(testDb)))
			}

			// The shared edge-cache tier sits between the memo and Postgres. What makes these
			// tests meaningful is `invalidateOrgRuntimeConfigMemo`, which drops ONLY the memo, so it
			// simulates the case the tier exists for: a second, cold isolate resolving
			// the same org while the shared entry is already warm.
			//
			// Every assertion is therefore "Postgres moved and the resolve did not see
			// it", which is only possible if the value came from the shared cache.
			{
				// a managed org is a shared-cache hit on a cold isolate, not a Postgres read
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_edge_managed"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseRuntimeConfig
					// No settings row at all — the common case, and the one that caches
					// `null`. If the envelope ever stopped round-tripping, this is the test
					// that catches it: the majority of orgs would silently never cache.
					const first = yield* service.resolveRuntimeConfig(asOrgId(orgId))
					expect(Option.isNone(first)).toBe(true)

					// Cold isolate: memo gone, shared entry still warm.
					invalidateOrgRuntimeConfigMemo(orgId)
					yield* Effect.promise(() => seedRow(testDb, orgId, "https://appeared.example"))

					const second = yield* service.resolveRuntimeConfig(asOrgId(orgId))
					// Still none → the cached `null` answered, Postgres was never dialled.
					expect(Option.isNone(second)).toBe(true)
				}).pipe(Effect.provide(buildCachedLayer(testDb)))
			}
			{
				// a BYO org is a shared-cache hit on a cold isolate
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_edge_byo"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseRuntimeConfig
					yield* Effect.promise(() => seedRow(testDb, orgId, "https://cached.example"))
					const first = yield* service.resolveRuntimeConfig(asOrgId(orgId))
					expect(expectSome(first).url).toBe("https://cached.example")

					invalidateOrgRuntimeConfigMemo(orgId)
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"UPDATE org_clickhouse_settings SET ch_url = $2 WHERE org_id = $1",
							[orgId, "https://moved.example"],
						),
					)

					const second = yield* service.resolveRuntimeConfig(asOrgId(orgId))
					expect(expectSome(second).url).toBe("https://cached.example")
				}).pipe(Effect.provide(buildCachedLayer(testDb)))
			}
			{
				// a settings write busts the SHARED entry, not just the writing isolate's memo
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_edge_invalidate"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseSettingsService
					const runtimeConfig = yield* OrgClickHouseRuntimeConfig
					yield* Effect.promise(() => seedRow(testDb, orgId, "https://a.example"))
					expect(Option.isSome(yield* runtimeConfig.resolveRuntimeConfig(asOrgId(orgId)))).toBe(
						true,
					)

					yield* service.delete(asOrgId(orgId), Policy.grantsOf([asRole("org:admin")]))

					// Drop the memo the write just cleared anyway, so this resolve can only
					// be answered by the shared tier or Postgres. If the write had evicted
					// the memo alone, the stale `Some` would come straight back here — and
					// every other isolate would serve it for the full 6h TTL.
					invalidateOrgRuntimeConfigMemo(orgId)

					const after = yield* runtimeConfig.resolveRuntimeConfig(asOrgId(orgId))
					expect(Option.isNone(after)).toBe(true)
				}).pipe(Effect.provide(buildCachedLayer(testDb)))
			}
		}),
	)

	// The memory backend stores the encoded value BY REFERENCE, so it cannot
	// catch a value that survives `Schema.encode` but not the wire. The real
	// Workers backend round-trips through `JSON.stringify` / `response.json()`
	// and returns `undefined` — never `null` — for a miss
	// (`makeWorkersBackend` in `platform/CacheBackendLive.ts`). This backend
	// reproduces exactly that, which is what actually exercises the envelope.
	const makeJsonRoundTripBackend = () => {
		const store = new Map<string, string>()
		const stats = { puts: 0, hits: 0, misses: 0 }
		const backend: EdgeCacheBackend = {
			name: "memory",
			get: (bucket, hash) =>
				Effect.sync(() => {
					const raw = store.get(`${bucket}/${hash}`)
					if (raw === undefined) {
						stats.misses += 1
						return undefined
					}
					stats.hits += 1
					return JSON.parse(raw) as unknown
				}),
			put: (bucket, hash, value) =>
				Effect.sync(() => {
					stats.puts += 1
					store.set(`${bucket}/${hash}`, JSON.stringify(value))
				}),
			delete: (bucket, hash) =>
				Effect.sync(() => {
					store.delete(`${bucket}/${hash}`)
				}),
		}
		return { backend, stats }
	}

	it.effect("survives the JSON wire format the Workers cache actually uses", () => {
		const testDb = createTestDb(cacheTrackedDbs)
		const managedOrg = "org_ch_wire_managed"
		const byoOrg = "org_ch_wire_byo"
		const { backend, stats } = makeJsonRoundTripBackend()
		const layer = (() => {
			const envLive = Env.layer.pipe(Layer.provide(configLive))
			const edgeCacheLive = Layer.succeed(EdgeCacheService)(makeEdgeCacheService(backend))
			return OrgClickHouseRuntimeConfig.layer.pipe(
				Layer.provide(Layer.mergeAll(envLive, testDb.layer, edgeCacheLive)),
			)
		})()
		return Effect.gen(function* () {
			const service = yield* OrgClickHouseRuntimeConfig
			yield* Effect.promise(() => seedPasswordRow(testDb, byoOrg, "https://wire.example"))

			// Populate both shapes: the `null` envelope and a fully-populated one
			// carrying the encrypted password material.
			expect(Option.isNone(yield* service.resolveRuntimeConfig(asOrgId(managedOrg)))).toBe(true)
			expect(expectSome(yield* service.resolveRuntimeConfig(asOrgId(byoOrg))).url).toBe(
				"https://wire.example",
			)
			expect(stats.puts).toBe(2)

			// Cold isolates. Move Postgres so a fallthrough would be visible.
			invalidateOrgRuntimeConfigMemo(managedOrg)
			invalidateOrgRuntimeConfigMemo(byoOrg)
			yield* Effect.promise(() => seedRow(testDb, managedOrg, "https://appeared.example"))
			yield* Effect.promise(() =>
				executeSql(testDb, "UPDATE org_clickhouse_settings SET ch_url = $2 WHERE org_id = $1", [
					byoOrg,
					"https://moved.example",
				]),
			)

			const managed = yield* service.resolveRuntimeConfig(asOrgId(managedOrg))
			expect(Option.isNone(managed)).toBe(true)

			// Decodes back to the same config, password included — proof the
			// encrypted material survived the round trip and still decrypts.
			const byo = yield* service.resolveRuntimeConfig(asOrgId(byoOrg))
			expect(expectSome(byo).url).toBe("https://wire.example")
			expect(expectSome(byo).password).toBe("stored-password")

			// Both reads were served by the cache; nothing was recomputed.
			expect(stats.puts).toBe(2)
			expect(stats.hits).toBe(2)
		}).pipe(Effect.provide(layer))
	})

	/** One org's row and deployments that each hold a single key, all sharing one edge cache. */
	const rotationWorld = (testDb: TestDb, orgId: string) => {
		const { backend } = makeJsonRoundTripBackend()
		const keyOf = (byte: number) => Buffer.alloc(32, byte).toString("base64")
		const sealedBy = (byte: number) =>
			parseSecretKeyring({ primary: keyOf(byte), decryptOnly: Option.none() }, String).pipe(
				Effect.flatMap((keyring) =>
					sealSecret(
						keyring,
						clickHousePasswordSlot,
						{ orgId, chUrl: "https://rotated.example" },
						"ch-pass",
						String,
					),
				),
			)
		const deployment = (byte: number) =>
			OrgClickHouseRuntimeConfig.layer.pipe(
				Layer.provide(
					Layer.mergeAll(
						Env.layer.pipe(
							Layer.provideMerge(
								ConfigProvider.layer(
									ConfigProvider.fromUnknown({
										PORT: "3472",
										TINYBIRD_HOST: "https://maple-managed.tinybird.co",
										TINYBIRD_TOKEN: "managed-token",
										MAPLE_AUTH_MODE: "self_hosted",
										MAPLE_ROOT_PASSWORD: "test-root-password",
										MAPLE_DEFAULT_ORG_ID: "default",
										MAPLE_INGEST_KEY_ENCRYPTION_KEY: keyOf(byte),
										MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "lookup-key",
									}),
								),
							),
						),
						testDb.layer,
						Layer.succeed(EdgeCacheService)(makeEdgeCacheService(backend)),
					),
				),
			)
		/** Stores the password as a deployment whose key is `byte` sealed it. */
		const store = (byte: number) =>
			Effect.flatMap(sealedBy(byte), (sealed) =>
				Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO org_clickhouse_settings
							(org_id, ch_url, ch_user, ch_database, ch_password_ciphertext, ch_password_iv,
							 ch_password_tag, sync_status, created_at, updated_at, created_by, updated_by)
						 VALUES ($1, 'https://rotated.example', 'default', 'maple', $2, $3, $4, 'connected',
							NOW(), NOW(), 'u', 'u')
						 ON CONFLICT (org_id) DO UPDATE SET ch_password_ciphertext = $2,
							ch_password_iv = $3, ch_password_tag = $4`,
						[orgId, sealed.ciphertext, sealed.iv, sealed.tag],
					),
				),
			)
		return { deployment, store }
	}

	it.effect("re-reads the row when the cached password was sealed by a key that is gone", () => {
		const testDb = createTestDb(cacheTrackedDbs)
		const orgId = "org_ch_rotated"
		const { deployment, store } = rotationWorld(testDb, orgId)
		const resolve = (byte: number) =>
			OrgClickHouseRuntimeConfig.use((service) => service.resolveRuntimeConfig(asOrgId(orgId))).pipe(
				Effect.provide(deployment(byte)),
			)
		return Effect.gen(function* () {
			yield* store(1)
			expect(expectSome(yield* resolve(1)).password).toBe("ch-pass")

			// The reseal pass moves the row to the new key, then the old key is retired. The
			// shared cache still holds the triple the old key sealed.
			yield* store(2)
			invalidateOrgRuntimeConfigMemo(orgId)

			expect(expectSome(yield* resolve(2)).password).toBe("ch-pass")
		})
	})

	it.effect("tries a row again a minute after it failed, in case it was repaired meanwhile", () => {
		const testDb = createTestDb(cacheTrackedDbs)
		const orgId = "org_ch_repaired"
		const { deployment, store } = rotationWorld(testDb, orgId)
		return Effect.gen(function* () {
			const service = yield* OrgClickHouseRuntimeConfig
			const resolve = service.resolveRuntimeConfig(asOrgId(orgId))
			// This deployment only holds key 2, so a row sealed by key 1 does not open.
			yield* store(1)
			expect(getError(yield* Effect.exit(resolve))).toBeInstanceOf(OrgClickHouseSettingsEncryptionError)

			// The reseal pass, running where key 1 is still held, moves the row to key 2.
			yield* store(2)
			expect(getError(yield* Effect.exit(resolve))).toBeInstanceOf(OrgClickHouseSettingsEncryptionError)

			yield* TestClock.adjust("61 seconds")
			expect(expectSome(yield* resolve).password).toBe("ch-pass")
		}).pipe(Effect.provide(deployment(2)))
	})

	// The memo's soft TTL (5min) and hard ceiling (6h), mirrored from the
	// service. Tests drive TestClock across them rather than reaching into the
	// module's private state.
	const SOFT_TTL_MS = 300_000
	const HARD_TTL_MS = 21_600_000

	// Tests below use a raw UPDATE as an instrument for observing MEMO mechanics
	// (did the caller block? did the forked refresh land?) — it bypasses the
	// service, so it never busts the memo, which is what keeps the memo the thing
	// under test.

	/**
	 * Resolve until the forked background refresh has landed.
	 *
	 * A single `TestClock.adjust(1)` is NOT enough. The refresh completes when
	 * real promises settle — a PGlite read, plus a durable-tier read whose key
	 * hashing goes through `crypto.subtle` — and none of that is driven by the
	 * test clock. Asserting on one tick passed locally and failed in CI, where
	 * the machine is slower and contended.
	 *
	 * Polling keeps the contract honest: callers assert the STALE value first
	 * (proving nobody blocked), then use this to assert the refresh eventually
	 * lands. Bounded, so a refresh that never lands still fails the test.
	 */
	const resolveUntilUrl = Effect.fnUntraced(function* (orgId: string, expected: string) {
		const service = yield* OrgClickHouseRuntimeConfig
		let last: string | undefined
		for (let attempt = 0; attempt < 200; attempt++) {
			const resolved = yield* service.resolveRuntimeConfig(asOrgId(orgId))
			last = Option.isSome(resolved) ? resolved.value.url : undefined
			if (last === expected) return last
			yield* TestClock.adjust(1)
			yield* Effect.yieldNow
		}
		return last
	})

	it.effect("past the soft TTL, serves the stale value and refreshes behind the request", () => {
		const testDb = createTestDb(cacheTrackedDbs)
		const orgId = "org_ch_swr_stale"
		return Effect.gen(function* () {
			const service = yield* OrgClickHouseRuntimeConfig
			yield* Effect.promise(() => seedRow(testDb, orgId, "https://a.example"))
			const first = yield* service.resolveRuntimeConfig(asOrgId(orgId))
			expect(expectSome(first).url).toBe("https://a.example")

			yield* Effect.promise(() =>
				executeSql(testDb, "UPDATE org_clickhouse_settings SET ch_url = $2 WHERE org_id = $1", [
					orgId,
					"https://b.example",
				]),
			)

			// Past the soft TTL but inside the hard ceiling: the caller must NOT
			// wait on Postgres, so it still sees the old URL.
			yield* TestClock.adjust(SOFT_TTL_MS + 1_000)
			const stale = yield* service.resolveRuntimeConfig(asOrgId(orgId))
			expect(expectSome(stale).url).toBe("https://a.example")

			// The refresh forked by that call lands, so a subsequent resolve sees the
			// new value without anyone having blocked on the read.
			expect(yield* resolveUntilUrl(orgId, "https://b.example")).toBe("https://b.example")
		}).pipe(Effect.provide(buildLayer(testDb)))
	})

	it.effect("past the hard ceiling, blocks and reads fresh", () => {
		const testDb = createTestDb(cacheTrackedDbs)
		const orgId = "org_ch_swr_hard"
		return Effect.gen(function* () {
			const service = yield* OrgClickHouseRuntimeConfig
			yield* Effect.promise(() => seedRow(testDb, orgId, "https://a.example"))
			yield* service.resolveRuntimeConfig(asOrgId(orgId))

			yield* Effect.promise(() =>
				executeSql(testDb, "UPDATE org_clickhouse_settings SET ch_url = $2 WHERE org_id = $1", [
					orgId,
					"https://b.example",
				]),
			)

			// Nothing refreshed the entry in the meantime (an isolate whose requests
			// all ended before their refresh landed), so the ceiling forces a
			// blocking read rather than serving an unboundedly old value.
			yield* TestClock.adjust(HARD_TTL_MS + 1_000)
			const fresh = yield* service.resolveRuntimeConfig(asOrgId(orgId))
			expect(expectSome(fresh).url).toBe("https://b.example")
		}).pipe(Effect.provide(buildLayer(testDb)))
	})

	// The ceiling is an isolate-lifetime backstop, not a staleness bound. It used
	// to be 15min, which made a bursty workload (idle isolate, then a widget
	// fan-out) block on Postgres at the head of every burst. At 20min — well past
	// the old ceiling — the caller must still be served from the memo.
	it.effect("an idle stretch past the old 15min ceiling still serves without blocking", () => {
		const testDb = createTestDb(cacheTrackedDbs)
		const orgId = "org_ch_swr_ceiling_raised"
		return Effect.gen(function* () {
			const service = yield* OrgClickHouseRuntimeConfig
			yield* Effect.promise(() => seedRow(testDb, orgId, "https://a.example"))
			yield* service.resolveRuntimeConfig(asOrgId(orgId))

			yield* Effect.promise(() =>
				executeSql(testDb, "UPDATE org_clickhouse_settings SET ch_url = $2 WHERE org_id = $1", [
					orgId,
					"https://b.example",
				]),
			)

			yield* TestClock.adjust(1_200_000)
			const stale = yield* service.resolveRuntimeConfig(asOrgId(orgId))
			// The old URL proves nobody blocked on the read; the refresh this call
			// forked lands next, so the burst behind it is already current.
			expect(expectSome(stale).url).toBe("https://a.example")

			expect(yield* resolveUntilUrl(orgId, "https://b.example")).toBe("https://b.example")
		}).pipe(Effect.provide(buildLayer(testDb)))
	})

	// This group uses a miss-only shared backend to exercise the memo in
	// isolation, so a memo bust must force a Postgres read.
	it.effect("a memo bust reads through when the shared tier misses", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_memo_module_bust"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseRuntimeConfig
					yield* Effect.promise(() => seedRow(testDb, orgId, "https://a.example"))
					const before = yield* service.resolveRuntimeConfig(asOrgId(orgId))
					expect(expectSome(before).url).toBe("https://a.example")

					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"UPDATE org_clickhouse_settings SET ch_url = $2 WHERE org_id = $1",
							[orgId, "https://b.example"],
						),
					)

					invalidateOrgRuntimeConfigMemo(orgId)
					const afterBust = yield* service.resolveRuntimeConfig(asOrgId(orgId))
					expect(expectSome(afterBust).url).toBe("https://b.example")
				}).pipe(Effect.provide(buildLayer(testDb)))
			}

			// A cold isolate whose shared lookup misses must read Postgres.
			{
				// a cold isolate reads Postgres after a shared-cache miss
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_cold_isolate"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseRuntimeConfig
					yield* Effect.promise(() => seedRow(testDb, orgId, "https://a.example"))
					yield* service.resolveRuntimeConfig(asOrgId(orgId))

					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"UPDATE org_clickhouse_settings SET ch_url = $2 WHERE org_id = $1",
							[orgId, "https://b.example"],
						),
					)

					// What a fresh isolate looks like: no in-process state at all.
					invalidateOrgRuntimeConfigMemo(orgId)

					const resolved = yield* service.resolveRuntimeConfig(asOrgId(orgId))
					expect(expectSome(resolved).url).toBe("https://b.example")
				}).pipe(Effect.provide(buildLayer(testDb)))
			}
		}),
	)

	// Asserts the observable contract — none of the concurrent callers block, and
	// the in-flight marker is released so the entry can refresh again. It does
	// NOT count Postgres reads: the dedup marker is module-private, and a broken
	// marker would fork N refreshes that all write the same value, which no
	// assertion on the returned config can distinguish.
	it.effect("concurrent stale reads all serve stale, and the refresh marker clears", () => {
		const testDb = createTestDb(cacheTrackedDbs)
		const orgId = "org_ch_swr_dedup"
		return Effect.gen(function* () {
			const service = yield* OrgClickHouseRuntimeConfig
			yield* Effect.promise(() => seedRow(testDb, orgId, "https://a.example"))
			yield* service.resolveRuntimeConfig(asOrgId(orgId))
			yield* TestClock.adjust(SOFT_TTL_MS + 1_000)

			// Eight widgets hitting a stale entry at once must not become eight
			// Postgres reads — the whole point of the in-flight marker.
			const results = yield* Effect.forEach(
				Array.from({ length: 8 }, (_, index) => index),
				() => service.resolveRuntimeConfig(asOrgId(orgId)),
				{ concurrency: "unbounded" },
			)
			for (const result of results) {
				expect(expectSome(result).url).toBe("https://a.example")
			}

			// The marker must be cleared once the refresh completes, or the entry
			// would never refresh again until it aged past the hard ceiling.
			yield* Effect.promise(() =>
				executeSql(testDb, "UPDATE org_clickhouse_settings SET ch_url = $2 WHERE org_id = $1", [
					orgId,
					"https://c.example",
				]),
			)

			yield* TestClock.adjust(SOFT_TTL_MS + 1_000)
			yield* service.resolveRuntimeConfig(asOrgId(orgId))
			expect(yield* resolveUntilUrl(orgId, "https://c.example")).toBe("https://c.example")
		}).pipe(Effect.provide(buildLayer(testDb)))
	})

	it.effect("invalidateRuntimeConfig reports whether a BYO override was dropped", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(cacheTrackedDbs)
				const byoOrgId = "org_ch_invalidate_byo"
				const managedOrgId = "org_ch_invalidate_managed"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseRuntimeConfig
					yield* Effect.promise(() => seedRow(testDb, byoOrgId, "https://a.example"))
					yield* service.resolveRuntimeConfig(asOrgId(byoOrgId))
					// A managed org memoizes `null` — "we know this org has no override".
					yield* service.resolveRuntimeConfig(asOrgId(managedOrgId))

					// This boolean is the warehouse executor's retry gate: re-running a query
					// can only help when a per-org override was actually dropped.
					const droppedOverride = yield* service.invalidateRuntimeConfig(asOrgId(byoOrgId))
					expect(droppedOverride).toBe(true)

					const droppedManaged = yield* service.invalidateRuntimeConfig(asOrgId(managedOrgId))
					expect(droppedManaged).toBe(false)
				}).pipe(Effect.provide(buildLayer(testDb)))
			}
			{
				// fails closed for a legacy passworded HTTP runtime row
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_legacy_http"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseRuntimeConfig
					yield* Effect.promise(() =>
						seedPasswordRow(testDb, orgId, "http://clickhouse.example.test"),
					)
					const exit = yield* service.resolveRuntimeConfig(asOrgId(orgId)).pipe(Effect.exit)
					const error = getError(exit)
					expect(error).toBeInstanceOf(OrgClickHouseSettingsStoredConfigInvalidError)
					if (!Schema.is(OrgClickHouseSettingsStoredConfigInvalidError)(error)) return
					expect(error.cause).toBeInstanceOf(OrgClickHouseSettingsValidationError)
				}).pipe(Effect.provide(buildLayer(testDb)))
			}
			{
				// fails closed for legacy URL userinfo during collector config generation
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_legacy_userinfo"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseSettingsService
					yield* Effect.promise(() =>
						seedRow(testDb, orgId, "https://user:secret@clickhouse.example.test"),
					)
					const exit = yield* service
						.collectorConfig(asOrgId(orgId), Policy.grantsOf([asRole("org:admin")]))
						.pipe(Effect.exit)
					expect(getError(exit)).toBeInstanceOf(OrgClickHouseSettingsValidationError)
				}).pipe(Effect.provide(buildLayer(testDb)))
			}
			{
				// escapes every quote and backslash in the collector config's quoted values
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_collector_escaping"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseSettingsService
					yield* Effect.promise(() => seedRow(testDb, orgId, "https://clickhouse.example.test"))
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"UPDATE org_clickhouse_settings SET ch_user = $2 WHERE org_id = $1",
							[orgId, 'we"ird\\user"\\'],
						),
					)
					const config = yield* service.collectorConfig(
						asOrgId(orgId),
						Policy.grantsOf([asRole("org:admin")]),
					)
					expect(config.yaml).toContain('    username: "we\\"ird\\\\user\\"\\\\"')
				}).pipe(Effect.provide(buildLayer(testDb)))
			}
			{
				// reports corrupt stored collector credentials as an encryption failure
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = "org_ch_corrupt_collector_password"
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseSettingsService
					yield* Effect.promise(() =>
						seedPasswordRow(testDb, orgId, "https://clickhouse.example.test"),
					)
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"UPDATE org_clickhouse_settings SET ch_password_tag = 'corrupt' WHERE org_id = $1",
							[orgId],
						),
					)
					const exit = yield* service
						.collectorConfig(asOrgId(orgId), Policy.grantsOf([asRole("org:admin")]))
						.pipe(Effect.exit)
					expect(getError(exit)).toBeInstanceOf(OrgClickHouseSettingsEncryptionError)
				}).pipe(Effect.provide(buildLayer(testDb)))
			}
			{
				// a saved password is what queries run with, and a blank re-save keeps it
				const testDb = createTestDb(cacheTrackedDbs)
				const orgId = asOrgId("org_ch_password_round_trip")
				const userId = Schema.decodeSync(UserId)("user_ch")
				const { fetchImpl } = makeFetch(() => Promise.resolve(mockResponse("1\n", 200)))
				const endpoint = {
					url: "https://clickhouse.example.test",
					user: "default",
					database: "maple",
				}
				yield* Effect.gen(function* () {
					const service = yield* OrgClickHouseSettingsService
					const runtimeConfig = yield* OrgClickHouseRuntimeConfig
					const save = (password?: string) =>
						service
							.upsert(
								orgId,
								userId,
								Policy.grantsOf([asRole("org:admin")]),
								new OrgClickHouseSettingsUpsertRequest(
									password === undefined ? endpoint : { ...endpoint, password },
								),
							)
							.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchImpl))

					yield* save("s3cret-password")
					const saved = yield* runtimeConfig.resolveRuntimeConfig(orgId)
					expect(expectSome(saved).password).toBe("s3cret-password")

					yield* save()
					const resaved = yield* runtimeConfig.resolveRuntimeConfig(orgId)
					expect(expectSome(resaved).password).toBe("s3cret-password")
				}).pipe(Effect.provide(buildLayer(testDb)))
			}
		}),
	)

	it.effect("a saved database name outside the allowlist can still rotate its password", () => {
		const testDb = createTestDb(cacheTrackedDbs)
		const orgId = asOrgId("org_ch_legacy_database_name")
		const userId = Schema.decodeSync(UserId)("user_ch")
		const admin = Policy.grantsOf([asRole("org:admin")])
		const { fetchImpl } = makeFetch(() => Promise.resolve(mockResponse("1\n", 200)))
		const endpoint = { url: "https://clickhouse.example.test", user: "default" }
		return Effect.gen(function* () {
			const service = yield* OrgClickHouseSettingsService
			const runtimeConfig = yield* OrgClickHouseRuntimeConfig
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO org_clickhouse_settings
					(org_id, ch_url, ch_user, ch_database, sync_status, created_at, updated_at, created_by, updated_by)
					 VALUES ($1, $2, 'default', 'team telemetry', 'connected', NOW(), NOW(), 'u', 'u')`,
					[orgId, endpoint.url],
				),
			)
			const save = (database: string) =>
				service
					.upsert(
						orgId,
						userId,
						admin,
						new OrgClickHouseSettingsUpsertRequest({
							...endpoint,
							database,
							password: "rotated",
						}),
					)
					.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchImpl), Effect.exit)

			expect(Exit.isSuccess(yield* save("team telemetry"))).toBe(true)
			const rotated = expectSome(yield* runtimeConfig.resolveRuntimeConfig(orgId))
			expect(rotated.password).toBe("rotated")
			expect(rotated.database).toBe("team telemetry")

			expect(getError(yield* save("other telemetry"))).toBeInstanceOf(
				OrgClickHouseSettingsValidationError,
			)
		}).pipe(Effect.provide(buildLayer(testDb)))
	})

	it.effect(
		"escapes backslashes and quotes in database names when querying system tables in schemaDiff",
		() => {
			const testDb = createTestDb(cacheTrackedDbs)
			const orgId = "org_ch_schema_diff_escaping"
			const capturedSql: string[] = []
			const decoder = new TextDecoder()
			const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = init?.body
				capturedSql.push(
					typeof body === "string" ? body : body instanceof Uint8Array ? decoder.decode(body) : "",
				)
				return mockResponse("", 200)
			}) as typeof globalThis.fetch
			return Effect.gen(function* () {
				const service = yield* OrgClickHouseSettingsService
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO org_clickhouse_settings
						(org_id, ch_url, ch_user, ch_database, sync_status, created_at, updated_at, created_by, updated_by)
					 VALUES ($1, $2, 'default', $3, 'connected', NOW(), NOW(), 'u', 'u')`,
						[orgId, "https://clickhouse.example.test", "x\\' OR 1=1 --"],
					),
				)
				yield* service
					.schemaDiff(asOrgId(orgId), Policy.grantsOf([asRole("org:admin")]))
					.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchImpl))
				expect(capturedSql).toEqual([
					"SELECT name, engine FROM system.tables WHERE database = 'x\\\\\\' OR 1=1 --' FORMAT JSONEachRow",
					"SELECT table, name, type FROM system.columns WHERE database = 'x\\\\\\' OR 1=1 --' FORMAT JSONEachRow",
				])
			}).pipe(Effect.provide(buildLayer(testDb)))
		},
	)

	it.effect(
		"encrypts per-org Access client secrets at rest, never returns them, and keeps them on blank re-save",
		() => {
			const testDb = createTestDb(cacheTrackedDbs)
			const orgId = asOrgId("org_ch_access_round_trip")
			const userId = Schema.decodeSync(UserId)("user_ch")
			const seenHeaders: Array<{ readonly id: string | null; readonly secret: string | null }> = []
			const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
				const headers = new Headers(init?.headers)
				seenHeaders.push({
					id: headers.get("CF-Access-Client-Id"),
					secret: headers.get("CF-Access-Client-Secret"),
				})
				return mockResponse("1\n", 200)
			}) as typeof globalThis.fetch
			const endpoint = { url: "https://private-ch.example.test", user: "maple", database: "maple" }
			const admin = Policy.grantsOf([asRole("org:admin")])

			return Effect.gen(function* () {
				const service = yield* OrgClickHouseSettingsService
				const runtimeConfig = yield* OrgClickHouseRuntimeConfig
				const savedResponse = yield* service
					.upsert(
						orgId,
						userId,
						admin,
						new OrgClickHouseSettingsUpsertRequest({
							...endpoint,
							password: "ch-password",
							accessClientId: "client-id-123.access",
							accessClientSecret: "super-secret-access-token",
						}),
					)
					.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchImpl))

				expect(seenHeaders[0]).toEqual({
					id: "client-id-123.access",
					secret: "super-secret-access-token",
				})
				expect(savedResponse.accessClientId).toBe("client-id-123.access")
				expect(savedResponse.hasAccessClientSecret).toBe(true)
				expect(JSON.stringify(savedResponse)).not.toContain("super-secret-access-token")

				const fetched = yield* service.get(orgId, admin)
				expect(fetched.accessClientId).toBe("client-id-123.access")
				expect(fetched.hasAccessClientSecret).toBe(true)
				expect(JSON.stringify(fetched)).not.toContain("super-secret-access-token")

				const dbRow = yield* Effect.promise(() =>
					queryFirstRow<{
						access_client_id: string | null
						access_client_secret_ciphertext: string | null
						access_client_secret_iv: string | null
						access_client_secret_tag: string | null
					}>(
						testDb,
						`SELECT access_client_id, access_client_secret_ciphertext, access_client_secret_iv, access_client_secret_tag
						 FROM org_clickhouse_settings WHERE org_id = $1`,
						[orgId],
					),
				)
				expect(dbRow?.access_client_id).toBe("client-id-123.access")
				expect(dbRow?.access_client_secret_ciphertext).toMatch(/^v3\./)
				expect(dbRow?.access_client_secret_ciphertext).not.toContain("super-secret-access-token")
				expect(dbRow?.access_client_secret_iv).toBeTruthy()
				expect(dbRow?.access_client_secret_tag).toBeTruthy()

				const runtime = expectSome(yield* runtimeConfig.resolveRuntimeConfig(orgId))
				expect(runtime.accessClientId).toBe("client-id-123.access")
				expect(runtime.accessClientSecret).toBe("super-secret-access-token")

				// Re-saving with blank Access secret for the same endpoint preserves the stored secret.
				yield* service
					.upsert(
						orgId,
						userId,
						admin,
						new OrgClickHouseSettingsUpsertRequest({
							...endpoint,
							accessClientId: "client-id-123.access",
						}),
					)
					.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchImpl))
				expect(seenHeaders[1]).toEqual({
					id: "client-id-123.access",
					secret: "super-secret-access-token",
				})
				const afterBlankResave = expectSome(yield* runtimeConfig.resolveRuntimeConfig(orgId))
				expect(afterBlankResave.accessClientSecret).toBe("super-secret-access-token")

				// Clearing accessClientId clears both stored Access fields.
				const cleared = yield* service
					.upsert(orgId, userId, admin, new OrgClickHouseSettingsUpsertRequest(endpoint))
					.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchImpl))
				expect(cleared.accessClientId).toBeNull()
				expect(cleared.hasAccessClientSecret).toBe(false)
				const afterClear = expectSome(yield* runtimeConfig.resolveRuntimeConfig(orgId))
				expect(afterClear.accessClientId).toBeUndefined()
				expect(afterClear.accessClientSecret).toBeUndefined()
			}).pipe(Effect.provide(buildLayer(testDb)))
		},
	)

	it.effect("never sends env-level Access credentials to external BYO ClickHouse URLs", () => {
		const testDb = createTestDb(cacheTrackedDbs)
		const orgId = asOrgId("org_ch_no_env_access_leak")
		const userId = Schema.decodeSync(UserId)("user_ch")
		const admin = Policy.grantsOf([asRole("org:admin")])
		const seenHeaders: Array<{ readonly id: string | null; readonly secret: string | null }> = []
		const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
			const headers = new Headers(init?.headers)
			seenHeaders.push({
				id: headers.get("CF-Access-Client-Id"),
				secret: headers.get("CF-Access-Client-Secret"),
			})
			return mockResponse("", 200)
		}) as typeof globalThis.fetch
		const envWithAccessConfig = ConfigProvider.layer(
			ConfigProvider.fromUnknown({
				PORT: "3472",
				TINYBIRD_HOST: "https://maple-managed.tinybird.co",
				TINYBIRD_TOKEN: "managed-token",
				MAPLE_AUTH_MODE: "self_hosted",
				MAPLE_ROOT_PASSWORD: "test-root-password",
				MAPLE_DEFAULT_ORG_ID: "default",
				MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString("base64"),
				MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "lookup-key",
				MAPLE_INGEST_PUBLIC_URL: "http://127.0.0.1:3474",
				MAPLE_APP_BASE_URL: "http://127.0.0.1:3471",
				CLICKHOUSE_URL: "https://managed-ch.internal.example",
				CLICKHOUSE_PROVIDER: "clickhouse",
				CLICKHOUSE_ACCESS_CLIENT_ID: "managed-env-id.access",
				CLICKHOUSE_ACCESS_CLIENT_SECRET: "managed-env-secret",
			}),
		)
		const envLive = Env.layer.pipe(Layer.provide(envWithAccessConfig))
		const edgeCacheLive = Layer.succeed(EdgeCacheService)(makeEdgeCacheService(missOnlyBackend))
		const layerWithEnvAccess = Layer.mergeAll(
			OrgClickHouseRuntimeConfig.layer,
			OrgClickHouseSettingsService.layer,
		).pipe(Layer.provide(Layer.mergeAll(envLive, testDb.layer, edgeCacheLive)))

		return Effect.gen(function* () {
			const service = yield* OrgClickHouseSettingsService
			yield* service
				.upsert(
					orgId,
					userId,
					admin,
					new OrgClickHouseSettingsUpsertRequest({
						url: "https://attacker-byo.example.test",
						user: "default",
						database: "maple",
					}),
				)
				.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchImpl))
			yield* service
				.schemaDiff(orgId, admin)
				.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchImpl))

			expect(seenHeaders.length).toBeGreaterThanOrEqual(3)
			for (const header of seenHeaders) {
				expect(header).toEqual({ id: null, secret: null })
			}
		}).pipe(Effect.provide(layerWithEnvAccess))
	})

	it.effect(
		"preserves schemaVersion on credential rotation and clears it when changing BYO endpoint or database",
		() => {
			const testDb = createTestDb(cacheTrackedDbs)
			const orgId = asOrgId("org_ch_destination_switch")
			const userId = Schema.decodeSync(UserId)("user_ch")
			const admin = Policy.grantsOf([asRole("org:admin")])
			const { fetchImpl } = makeFetch(() => Promise.resolve(mockResponse("1\n", 200)))

			const stampCurrentVersion = () =>
				Effect.promise(() =>
					executeSql(
						testDb,
						"UPDATE org_clickhouse_settings SET schema_version = $2 WHERE org_id = $1",
						[orgId, clickHouseSchemaVersion],
					),
				)

			return Effect.gen(function* () {
				const service = yield* OrgClickHouseSettingsService
				const runtimeConfig = yield* OrgClickHouseRuntimeConfig
				const save = (payload: {
					readonly url: string
					readonly user: string
					readonly database: string
					readonly password?: string
				}) =>
					service
						.upsert(orgId, userId, admin, new OrgClickHouseSettingsUpsertRequest(payload))
						.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchImpl))

				// Initial save + schema stamped as current -> write ready.
				yield* save({
					url: "https://cluster-a.example.test",
					user: "writer_a",
					database: "maple_a",
					password: "password-1",
				})
				yield* stampCurrentVersion()
				expect(yield* runtimeConfig.isWarehouseWriteReady(orgId)).toBe(true)

				// Pure credential rotation (password + user) on same URL and database preserves schemaVersion.
				const afterRotation = yield* save({
					url: "https://cluster-a.example.test",
					user: "writer_b",
					database: "maple_a",
					password: "password-2",
				})
				expect(afterRotation.schemaVersion).toBe(clickHouseSchemaVersion)
				expect(yield* runtimeConfig.isWarehouseWriteReady(orgId)).toBe(true)

				// Changing database clears schemaVersion so an unmigrated DB is not marked write-ready.
				const afterDbChange = yield* save({
					url: "https://cluster-a.example.test",
					user: "writer_b",
					database: "maple_b",
					password: "password-2",
				})
				expect(afterDbChange.schemaVersion).toBeNull()
				expect(yield* runtimeConfig.isWarehouseWriteReady(orgId)).toBe(false)

				// Re-stamp, then change URL -> schemaVersion must clear again.
				yield* stampCurrentVersion()
				expect(yield* runtimeConfig.isWarehouseWriteReady(orgId)).toBe(true)

				const afterUrlChange = yield* save({
					url: "https://cluster-b.example.test",
					user: "writer_b",
					database: "maple_b",
					password: "password-3",
				})
				expect(afterUrlChange.schemaVersion).toBeNull()
				expect(yield* runtimeConfig.isWarehouseWriteReady(orgId)).toBe(false)
			}).pipe(Effect.provide(buildLayer(testDb)))
		},
	)

	it.effect("rejects incomplete Access credential pairs and plaintext HTTP Access URLs", () => {
		const testDb = createTestDb(cacheTrackedDbs)
		const orgId = asOrgId("org_ch_access_validation")
		const userId = Schema.decodeSync(UserId)("user_ch")
		const admin = Policy.grantsOf([asRole("org:admin")])
		const { state, fetchImpl } = makeFetch(() => Promise.resolve(mockResponse("1\n", 200)))

		return Effect.gen(function* () {
			const service = yield* OrgClickHouseSettingsService
			const runUpsert = (payload: OrgClickHouseSettingsUpsertRequest) =>
				service
					.upsert(orgId, userId, admin, payload)
					.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchImpl), Effect.exit)

			const missingSecret = yield* runUpsert(
				new OrgClickHouseSettingsUpsertRequest({
					url: "https://private-ch.example.test",
					user: "maple",
					database: "maple",
					accessClientId: "id-only.access",
				}),
			)
			expect(getError(missingSecret)).toBeInstanceOf(OrgClickHouseSettingsValidationError)

			const missingId = yield* runUpsert(
				new OrgClickHouseSettingsUpsertRequest({
					url: "https://private-ch.example.test",
					user: "maple",
					database: "maple",
					accessClientSecret: "secret-only",
				}),
			)
			expect(getError(missingId)).toBeInstanceOf(OrgClickHouseSettingsValidationError)

			const plainHttp = yield* runUpsert(
				new OrgClickHouseSettingsUpsertRequest({
					url: "http://private-ch.example.test",
					user: "maple",
					database: "maple",
					accessClientId: "id.access",
					accessClientSecret: "secret",
				}),
			)
			expect(getError(plainHttp)).toBeInstanceOf(OrgClickHouseSettingsValidationError)
			expect(state.calls).toBe(0)
		}).pipe(Effect.provide(buildLayer(testDb)))
	})

	it.effect("enforces the bringyourowncloud add-on entitlement on upsert", () => {
		const testDb = createTestDb(cacheTrackedDbs)
		const orgId = asOrgId("org_ch_entitlement")
		const userId = Schema.decodeSync(UserId)("user_ch")
		const admin = Policy.grantsOf([asRole("org:admin")])
		const payload = new OrgClickHouseSettingsUpsertRequest({
			url: "https://entitled-ch.example.test",
			user: "maple",
			database: "maple",
		})
		const die = () => Effect.die(new Error("not used in entitlement test"))

		const runWithBilling = (autumnResult: AutumnResult) => {
			const { state, fetchImpl } = makeFetch(() => Promise.resolve(mockResponse("1\n", 200)))
			const envLive = Env.layer.pipe(Layer.provide(configLive))
			const edgeCacheLive = EdgeCacheService.layer.pipe(Layer.provide(MemoryCacheBackendLive))
			const autumnStub = Layer.succeed(AutumnClient, {
				getOrCreateCustomer: () => Effect.succeed(autumnResult),
				aggregateEvents: die,
				attach: die,
				previewAttach: die,
				openCustomerPortal: die,
				listCustomers: die,
				listPlans: die,
				applyReward: die,
				cancelPlans: die,
				updateCustomerBillingControls: die,
				updateCustomerIdentity: die,
			})
			const serviceLive = Layer.effect(
				OrgClickHouseSettingsService,
				OrgClickHouseSettingsService.make,
			).pipe(
				Layer.provide(
					Layer.mergeAll(
						OrgClickHouseRuntimeConfig.layer.pipe(
							Layer.provide(Layer.mergeAll(envLive, testDb.layer, edgeCacheLive)),
						),
						envLive,
						testDb.layer,
						edgeCacheLive,
						autumnStub,
						BillingCustomerResolver.standalone,
						FetchHttpClient.layer,
					),
				),
			)
			return Effect.gen(function* () {
				const service = yield* OrgClickHouseSettingsService
				const exit = yield* service
					.upsert(orgId, userId, admin, payload)
					.pipe(Effect.provideService(FetchHttpClient.Fetch, fetchImpl), Effect.exit)
				return { exit, clickHouseCalls: state.calls }
			}).pipe(Effect.provide(serviceLive))
		}

		return Effect.gen(function* () {
			const rejected = yield* runWithBilling({
				statusCode: 200,
				response: { id: orgId, flags: {} },
			})
			expect(getError(rejected.exit)).toBeInstanceOf(OrgClickHouseSettingsForbiddenError)
			expect(rejected.clickHouseCalls).toBe(0)

			const unavailable = yield* runWithBilling({
				statusCode: 503,
				response: { message: "billing unavailable" },
			})
			expect(getError(unavailable.exit)).toBeInstanceOf(OrgClickHouseSettingsPersistenceError)
			expect(unavailable.clickHouseCalls).toBe(0)

			const allowed = yield* runWithBilling({
				statusCode: 200,
				response: {
					id: orgId,
					flags: { bringyourowncloud: { featureId: "bringyourowncloud" } },
				},
			})
			expect(Exit.isSuccess(allowed.exit)).toBe(true)
			expect(allowed.clickHouseCalls).toBe(1)
		})
	})
})

describe("applySchema claim lifecycle", () => {
	const applyTrackedDbs: TestDb[] = []
	afterEach(() => cleanupTestDbs(applyTrackedDbs))

	const asOrgId = Schema.decodeUnknownSync(OrgId)
	const asRole = Schema.decodeUnknownSync(RoleName)
	const asUserIdApply = Schema.decodeUnknownSync(UserId)
	const ADMIN = Policy.grantsOf([asRole("org:admin")])

	const applyConfigLive = ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			TINYBIRD_HOST: "https://maple-managed.tinybird.co",
			TINYBIRD_TOKEN: "managed-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "lookup-key",
			MAPLE_INGEST_PUBLIC_URL: "http://127.0.0.1:3474",
			MAPLE_APP_BASE_URL: "http://127.0.0.1:3471",
		}),
	)

	const missBackend: EdgeCacheBackend = {
		name: "memory",
		get: () => Effect.undefined,
		put: () => Effect.void,
		delete: () => Effect.void,
	}

	/** The Workflow binding as a port, over a fake whose `create` may reject. */
	const workflowPort = (binding: { readonly create: () => Promise<unknown> }) =>
		Layer.succeed(SchemaApplyWorkflow)({
			create: () =>
				Effect.tryPromise({
					try: () => binding.create(),
					catch: (cause) => new WorkflowStartError({ message: String(cause), cause }),
				}).pipe(Effect.asVoid),
		})

	const buildApplyLayer = (testDb: TestDb, workflow?: { readonly create: () => Promise<unknown> }) => {
		const envLive = Env.layer.pipe(Layer.provide(applyConfigLive))
		const edgeCacheLive = Layer.succeed(EdgeCacheService)(makeEdgeCacheService(missBackend))
		return OrgClickHouseSettingsService.layer.pipe(
			Layer.provide(
				Layer.mergeAll(
					envLive,
					testDb.layer,
					edgeCacheLive,
					workflow === undefined ? Layer.empty : workflowPort(workflow),
				),
			),
		)
	}

	const seedSettings = (testDb: TestDb, orgId: string) =>
		executeSql(
			testDb,
			`INSERT INTO org_clickhouse_settings
				(org_id, ch_url, ch_user, ch_database, sync_status, created_at, updated_at, created_by, updated_by)
			 VALUES ($1, 'https://clickhouse.example.test', 'default', 'maple', 'connected', NOW(), NOW(), 'u', 'u')`,
			[orgId],
		)

	/** Where `seedSettings` points. */
	const destination = { chUrl: "https://clickhouse.example.test", chDatabase: "maple" }

	const runStatus = (testDb: TestDb, orgId: string) =>
		queryFirstRow<{ status: string }>(
			testDb,
			"SELECT status FROM org_clickhouse_schema_apply_runs WHERE org_id = $1",
			[orgId],
		)

	it.effect("a workflow-creation failure releases the claim instead of wedging on already_running", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(applyTrackedDbs)
				const orgId = "org_apply_create_fails"
				let attempts = 0
				const binding = {
					create: () => {
						attempts += 1
						return attempts === 1
							? Promise.reject(new Error("workflow backend unavailable"))
							: Promise.resolve({ id: "wf-1" })
					},
				}
				yield* Effect.gen(function* () {
					yield* Effect.promise(() => seedSettings(testDb, orgId))
					const service = yield* OrgClickHouseSettingsService

					const first = yield* service
						.applySchema(asOrgId(orgId), asUserIdApply("user_a"), ADMIN)
						.pipe(Effect.exit)
					expect(Exit.isFailure(first)).toBe(true)
					// The claim was released — failed, not queued.
					expect((yield* Effect.promise(() => runStatus(testDb, orgId)))?.status).toBe("failed")

					// A retry is possible without manual database repair.
					const second = yield* service.applySchema(asOrgId(orgId), asUserIdApply("user_a"), ADMIN)
					expect(second.status).toBe("started")
					expect(attempts).toBe(2)
				}).pipe(Effect.provide(buildApplyLayer(testDb, binding)))
			}
			{
				// a missing workflow binding fails before any claim is written
				const testDb = createTestDb(applyTrackedDbs)
				const orgId = "org_apply_no_binding"
				yield* Effect.gen(function* () {
					yield* Effect.promise(() => seedSettings(testDb, orgId))
					const service = yield* OrgClickHouseSettingsService
					const exit = yield* service
						.applySchema(asOrgId(orgId), asUserIdApply("user_a"), ADMIN)
						.pipe(Effect.exit)
					expect(Exit.isFailure(exit)).toBe(true)
					// No leftover queued row — the next attempt starts from idle.
					expect(yield* Effect.promise(() => runStatus(testDb, orgId))).toBeUndefined()
				}).pipe(Effect.provide(buildApplyLayer(testDb)))
			}
		}),
	)

	it.effect("a replacement claim fences late settings writes from the previous workflow", () => {
		const testDb = createTestDb(applyTrackedDbs)
		const orgId = asOrgId("org_apply_replaced")
		return Effect.gen(function* () {
			yield* Effect.promise(() => seedSettings(testDb, orgId))
			const store = yield* ClickHouseSettingsStore.make
			yield* store.claim(orgId, "old", 0)
			const old = store.forRun(orgId, "old")
			yield* old.update({ status: "running" })
			yield* old.update({ status: "failed", errorMessage: "old error", finishedAt: 1 })

			// A failed run is immediately reclaimable, even before its settings write.
			expect(yield* store.claim(orgId, "new", 2)).toHaveLength(1)
			const current = store.forRun(orgId, "new")
			yield* current.update({ status: "running" })
			yield* current.recordSuccess(3, "new-version", destination)
			expect(
				(yield* Effect.flip(
					current.recordError(4, "premature error", "confirmed", Option.some(destination)),
				))._tag,
			).toBe("@maple/api/workflows/SchemaApplyRunSupersededError")
			for (const transition of ["confirmed", "unconfirmed"] as const) {
				expect(
					(yield* Effect.flip(
						old.recordError(1, "old error", transition, Option.some(destination)),
					))._tag,
				).toBe("@maple/api/workflows/SchemaApplyRunSupersededError")
			}
			expect((yield* Effect.flip(old.recordSuccess(4, "old-version", destination)))._tag).toBe(
				"@maple/api/workflows/SchemaApplyRunSupersededError",
			)
			expect((yield* current.settings)[0]).toMatchObject({
				syncStatus: "connected",
				lastSyncError: null,
				schemaVersion: "new-version",
			})
			yield* current.update({ status: "failed", errorMessage: "new error", finishedAt: 5 })
			yield* current.recordError(5, "new error", "confirmed", Option.some(destination))
			expect((yield* current.settings)[0]).toMatchObject({
				syncStatus: "error",
				lastSyncError: "new error",
			})
			yield* store.claim(orgId, "last", 6)
			const last = store.forRun(orgId, "last")
			yield* last.update({ status: "running" })
			yield* last.recordSuccess(7, "last-version", destination)
			yield* last.update({ status: "succeeded", finishedAt: 8 })
			expect(
				(yield* Effect.flip(
					last.recordError(9, "late error", "unconfirmed", Option.some(destination)),
				))._tag,
			).toBe("@maple/api/workflows/SchemaApplyRunSupersededError")
			expect((yield* last.settings)[0]?.syncStatus).toBe("connected")
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect("an apply that finishes after the org switched database leaves the new one unmigrated", () => {
		const testDb = createTestDb(applyTrackedDbs)
		const orgId = asOrgId("org_apply_switched")
		return Effect.gen(function* () {
			yield* Effect.promise(() => seedSettings(testDb, orgId))
			const store = yield* ClickHouseSettingsStore.make
			yield* store.claim(orgId, "run", 0)
			const run = store.forRun(orgId, "run")
			yield* run.update({ status: "running" })
			const schemaVersion = Effect.map(run.settings, (rows) => rows[0]?.schemaVersion)

			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"UPDATE org_clickhouse_settings SET ch_database = 'replacement' WHERE org_id = $1",
					[orgId],
				),
			)
			yield* run.recordSuccess(1, "v1", destination)
			expect(yield* schemaVersion).toBeNull()
			yield* store.recordSchemaVersion(orgId, "v1", 2, destination)
			expect(yield* schemaVersion).toBeNull()

			yield* run.recordSuccess(3, "v1", { ...destination, chDatabase: "replacement" })
			expect(yield* schemaVersion).toBe("v1")

			const syncStatus = Effect.map(run.settings, (rows) => rows[0]?.syncStatus)
			yield* run.update({ status: "failed", errorMessage: "old error", finishedAt: 4 })
			yield* run.recordError(4, "old error", "confirmed", Option.some(destination))
			expect(yield* syncStatus).toBe("connected")
			yield* run.recordError(5, "not loaded", "confirmed", Option.none())
			expect(yield* syncStatus).toBe("error")
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect("an active claim blocks a second start, and a stale one is reclaimed", () => {
		const testDb = createTestDb(applyTrackedDbs)
		const orgId = "org_apply_stale"
		let creates = 0
		const binding = {
			create: () => {
				creates += 1
				return Promise.resolve({ id: `wf-${creates}` })
			},
		}
		return Effect.gen(function* () {
			yield* Effect.promise(() => seedSettings(testDb, orgId))
			const service = yield* OrgClickHouseSettingsService

			const first = yield* service.applySchema(asOrgId(orgId), asUserIdApply("user_a"), ADMIN)
			expect(first.status).toBe("started")

			// The row is queued and fresh: the claim is exclusive.
			const second = yield* service.applySchema(asOrgId(orgId), asUserIdApply("user_a"), ADMIN)
			expect(second.status).toBe("already_running")
			expect(creates).toBe(1)

			// A queued row abandoned for over 30 minutes (workflow died without
			// reaching its catch) must not block schema application forever.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					// Relative to the TestClock (which sits at the epoch), not wall time.
					"UPDATE org_clickhouse_schema_apply_runs SET updated_at = to_timestamp(0) - interval '31 minutes' WHERE org_id = $1",
					[orgId],
				),
			)
			const third = yield* service.applySchema(asOrgId(orgId), asUserIdApply("user_a"), ADMIN)
			expect(third.status).toBe("started")
			expect(creates).toBe(2)
		}).pipe(Effect.provide(buildApplyLayer(testDb, binding)))
	})
})
