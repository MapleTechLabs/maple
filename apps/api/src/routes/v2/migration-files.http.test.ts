import { afterEach, expect, it } from "@effect/vitest"
import { Array as Arr, ConfigProvider, Context, Effect, Layer, ManagedRuntime, String as Str } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { encodePublicId, MapleApiV2, PublicIdPrefixes } from "@maple/domain/http/v2"
import { ENABLED_ORGANIZATION_FEATURE_FLAGS } from "@maple/domain/organization-feature-flags"
import { MIGRATION_FILE_LIMITS } from "@maple/domain/migration/spec"
import { inMemoryObjectStore, MigrationUploadBucket } from "@maple/backend-platform/bindings"
import { PollersClusterWake } from "@maple/backend-platform/cluster-wake"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { ApiAuthorizationV2Live } from "@maple/backend-core/auth/ApiAuthorizationV2Live"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { MigrationFilesService } from "@maple/backend-core/migration/import/MigrationFilesService"
import {
	gzipRecords,
	MIGRATION,
	ORG,
	seedMigration,
	USER,
} from "@maple/backend-core/migration/import/migration-test-support"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { executeSql, useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import { HttpV2MigrationFilesLive } from "./migration-files.http"
import { ApiV2RateLimiterAllowAllLayer, Phase1ResourceStubsLayer } from "./v2-test-support"

const freshDb = useFreshTestDb()

const testConfig = ConfigProvider.layer(
	ConfigProvider.fromUnknown({
		PORT: "3482",
		MCP_PORT: "3483",
		TINYBIRD_HOST: "https://api.tinybird.co",
		TINYBIRD_TOKEN: "test-token",
		MAPLE_AUTH_MODE: "self_hosted",
		MAPLE_ROOT_PASSWORD: "test-root-password",
		MAPLE_DEFAULT_ORG_ID: "default",
		MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
		MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
		INTERNAL_SERVICE_TOKEN: "test-internal-token",
	}),
)

const DAY = "2026-12-01"
const BASE = `/v2/migrations/${encodePublicId(PublicIdPrefixes.migration, MIGRATION)}`
const FILE = `${BASE}/files?tool=sentry&signal=logs&day=${DAY}&part=0`

const open: Array<() => Promise<void>> = []
afterEach(async () => {
	await Promise.all(Arr.map(open.splice(0), (close) => close()))
})

const makeHarness = async (options: {
	readonly flags?: Layer.Layer<OrganizationFeatureFlagsService>
	readonly roles?: ReadonlyArray<string>
}) => {
	const objects = new Map<string, Uint8Array>()
	const testDb = freshDb()
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		MigrationFilesService.layer,
		options.flags ?? OrganizationFeatureFlagsService.allEnabled,
	).pipe(
		Layer.provideMerge(
			Layer.mergeAll(
				EnvTestLive.pipe(Layer.provideMerge(testConfig)),
				testDb.layer,
				Layer.succeed(MigrationUploadBucket, inMemoryObjectStore(objects)),
				Layer.succeed(PollersClusterWake, { trigger: () => Effect.void }),
			),
		),
	)
	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(MapleApiV2.groups.migrationFiles),
	).pipe(
		Layer.provide(HttpV2MigrationFilesLive),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provide(Phase1ResourceStubsLayer),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provideMerge(AuditLogService.layerMemory),
		Layer.provideMerge(ApiV2RateLimiterAllowAllLayer),
		Layer.provideMerge(servicesLive),
	)
	const { handler, dispose } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{ disableLogger: true },
	)
	const runtime = ManagedRuntime.make(servicesLive)
	open.push(async () => {
		await dispose()
		await runtime.dispose()
	})
	const key = await runtime.runPromise(
		Effect.gen(function* () {
			yield* seedMigration({ now: Date.UTC(2026, 11, 10) })
			const keys = yield* ApiKeysService
			return yield* keys.create(ORG, USER, {
				name: "migration-files-test",
				metadataJson: {
					source: "maple_cli",
					roles: options.roles ?? ["org:admin"],
					deviceName: "laptop",
				},
			})
		}),
	)
	const post = async (path: string, body: BodyInit, headers: Record<string, string> = {}) => {
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${key.secret}`,
					"content-type": "application/gzip",
					...headers,
				},
				body,
			}),
			Context.empty(),
		)
		return {
			status: response.status,
			body: await response.json(),
			retryAfter: response.headers.get("retry-after"),
		}
	}
	const postJson = (path: string, body: unknown) =>
		post(path, JSON.stringify(body), { "content-type": "application/json" })
	return { testDb, objects, post, postJson }
}

const log = { type: "log", time: `${DAY}T10:00:00Z`, service: "api", body: "hello" }
const gzipped = (records: ReadonlyArray<unknown>) => new Blob([gzipRecords(records)])

it("takes a file and closes its day", async () => {
	const { objects, post, postJson } = await makeHarness({})
	const checked = await post(`${FILE}&check_only=true`, gzipped([log]))
	expect(checked).toMatchObject({ status: 200, body: { accepted: true, state: null } })
	expect(objects.size).toBe(0)

	const stored = await post(FILE, gzipped([log]))
	expect(stored.status).toBe(200)
	expect(stored.body).toEqual({
		object: "migration_file",
		tool: "sentry",
		signal: "logs",
		day: DAY,
		part: 0,
		accepted: true,
		state: "stored",
		records: 1,
		bytes: JSON.stringify(log).length,
		error_count: 0,
		errors: [],
	})
	expect(objects.size).toBe(1)

	const days = { tool: "sentry", days: [{ signal: "logs", day: DAY, parts: 1, source_records: 1 }] }
	expect(await postJson(`${BASE}/days`, days)).toMatchObject({
		status: 200,
		body: { object: "list", data: [{ object: "migration_day", uploaded: true, source_records: 1 }] },
	})
	const missing = { ...days, days: [{ ...days.days[0], parts: 2 }] }
	expect(await postJson(`${BASE}/days`, missing)).toMatchObject({
		status: 409,
		body: { error: { code: "migration_conflict", message: expect.stringContaining("Part 1 of logs") } },
	})
})

it("answers a wrong line with 200 and stores nothing", async () => {
	const { objects, post } = await makeHarness({})
	const wrong = await post(FILE, gzipped([log, { ...log, time: "2026-12-02T10:00:00Z" }]))
	expect(wrong).toMatchObject({
		status: 200,
		body: {
			accepted: false,
			state: null,
			error_count: 1,
			errors: [{ line: 2, field: "time", problem: `Not within ${DAY} UTC.` }],
		},
	})
	expect(objects.size).toBe(0)
})

it("refuses what it can't read with a 400", async () => {
	const { post } = await makeHarness({})
	const invalid = { status: 400, body: { error: { code: "migration_invalid" } } }
	expect(await post(FILE, JSON.stringify(log))).toMatchObject(invalid)
	// The header alone decides: the small body behind it is never read.
	expect(
		await post(FILE, gzipped([log]), {
			"content-length": String(MIGRATION_FILE_LIMITS.compressedBytes + 1),
		}),
	).toMatchObject(invalid)
	expect(await post(FILE, new Uint8Array(MIGRATION_FILE_LIMITS.compressedBytes + 1))).toMatchObject(invalid)
	const badQuery = await post(`${BASE}/files?tool=sentry&signal=logs&day=${DAY}&part=-1`, gzipped([log]))
	expect(badQuery.status).toBe(400)
	const other = encodePublicId(PublicIdPrefixes.migration, "22222222-2222-4222-8222-222222222222")
	const unknown = `/v2/migrations/${other}/files?tool=sentry&signal=logs&day=${DAY}&part=0`
	expect((await post(unknown, gzipped([log]))).status).toBe(404)
})

it("says when to come back while enough waits for the import", async () => {
	const { testDb, post } = await makeHarness({})
	expect((await post(FILE, gzipped([log]))).status).toBe(200)
	await executeSql(
		testDb,
		`insert into migration_files (org_id, migration_id, tool, signal, day, part, state, records, bytes, created_at, updated_at)
		select org_id, migration_id, tool, signal, day, n, state, records, 2000000000, now(), now()
		from migration_files, generate_series(1, 25) n`,
		[],
	)
	// The rest of that day still fits, a new one does not.
	expect((await post(Str.replace("part=0", "part=26")(FILE), gzipped([log]))).status).toBe(200)
	expect(await post(Str.replace(DAY, "2026-12-02")(FILE), gzipped([log]))).toMatchObject({
		status: 429,
		retryAfter: "60",
		body: { error: { code: "migration_import_busy" } },
	})
})

it("is closed to other roles and to organizations without migrations", async () => {
	const member = await makeHarness({ roles: ["org:member"] })
	expect((await member.post(FILE, gzipped([log]))).status).toBe(403)
	const off = await makeHarness({
		flags: OrganizationFeatureFlagsService.fixed({
			...ENABLED_ORGANIZATION_FEATURE_FLAGS,
			migrations: false,
		}),
	})
	expect(await off.post(FILE, gzipped([log]))).toMatchObject({
		status: 403,
		body: { error: { code: "migrations_disabled" } },
	})
})

it("asks for another try while the rollout can't be read, which the upload does by itself", async () => {
	const away = await makeHarness({ flags: OrganizationFeatureFlagsService.unreadable })
	expect(await away.post(FILE, gzipped([log]))).toMatchObject({
		status: 503,
		body: { error: { code: "migration_unavailable" } },
	})
})
