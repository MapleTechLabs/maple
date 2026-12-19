import { afterEach, assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Schema, Array as Arr } from "effect"

import { OrgId, UserId } from "@maple/domain/http"
import { SearchConsoleSiteUrl } from "@maple/primitives"
import { EnvTestLive } from "@maple/backend/testing/env-test-support"
import * as VendorFake from "@maple/backend/testing/vendor-fake"
import { cleanupTestDbs, createTestDb, queryFirstRow, type TestDb } from "@maple/backend/testing/test-pglite"
import { GoogleOAuthService } from "@maple/backend/services/auth/GoogleOAuthService"
import { SearchConsoleService } from "./SearchConsoleService"

const trackedDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(trackedDbs))

const SCOPE = "openid email https://www.googleapis.com/auth/webmasters.readonly"
const ID_TOKEN = `h.${Buffer.from(JSON.stringify({ sub: "g-1", email: "owner@acme.dev" })).toString("base64url")}.s`

const SITES = [
	{ siteUrl: "sc-domain:acme.dev", permissionLevel: "siteOwner" },
	{ siteUrl: "https://blog.acme.dev/", permissionLevel: "siteFullUser" },
	{ siteUrl: "https://unverified.acme.dev/", permissionLevel: "siteUnverifiedUser" },
]

const googleRoutes: ReadonlyArray<VendorFake.VendorFakeRoute> = [
	{
		path: "/token",
		respond: () =>
			VendorFake.json({
				access_token: "g-access",
				refresh_token: "g-refresh",
				expires_in: 3599,
				scope: SCOPE,
				id_token: ID_TOKEN,
			}),
	},
	{ path: "/revoke", respond: () => VendorFake.empty(200) },
	{ path: "/webmasters/v3/sites", respond: () => VendorFake.json({ siteEntry: SITES }) },
]

const config = {
	PORT: "3472",
	TINYBIRD_HOST: "https://api.tinybird.co",
	TINYBIRD_TOKEN: "test-token",
	MAPLE_AUTH_MODE: "self_hosted",
	MAPLE_ROOT_PASSWORD: "test-root-password",
	MAPLE_DEFAULT_ORG_ID: "default",
	MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
	MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
	MAPLE_INGEST_PUBLIC_URL: "https://ingest.example.com",
	GOOGLE_SEARCH_CONSOLE_CLIENT_ID: "g-client-id",
	GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: "g-client-secret",
}

const makeLayer = (testDb: TestDb, routes: ReadonlyArray<VendorFake.VendorFakeRoute> = googleRoutes) =>
	Layer.mergeAll(SearchConsoleService.layer, GoogleOAuthService.layer).pipe(
		Layer.provide(testDb.layer),
		Layer.provide(EnvTestLive),
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))),
		Layer.provideMerge(VendorFake.make({ routes }).layer),
	)

const orgA = Schema.decodeSync(OrgId)("org_a")
const userA = Schema.decodeSync(UserId)("user_a")
const siteUrl = Schema.decodeUnknownSync(SearchConsoleSiteUrl)

const connect = Effect.gen(function* () {
	const google = yield* GoogleOAuthService
	const { state } = yield* google.startConnect(orgA, userA, { callbackUrl: "https://api.example.com/cb" })
	yield* google.completeConnect("code", state, { orgId: orgA, userId: userA })
})

describe("SearchConsoleService", () => {
	it.effect("saves the selection and disables a property left out of the next save", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* connect
			const service = yield* SearchConsoleService
			yield* service.saveSites(orgA, [siteUrl("sc-domain:acme.dev"), siteUrl("https://blog.acme.dev/")])
			const saved = yield* service.saveSites(orgA, [siteUrl("https://blog.acme.dev/")])
			assert.deepStrictEqual(
				Arr.map(saved, (row) => [row.siteUrl, row.permissionLevel, row.enabled]),
				[
					["https://blog.acme.dev/", "siteFullUser", true],
					["sc-domain:acme.dev", "siteOwner", false],
				],
			)
			const choices = yield* service.listAvailableSites(orgA)
			assert.deepStrictEqual(
				Arr.map(
					Arr.filter(choices, (choice) => choice.enabled),
					(choice) => choice.siteUrl,
				),
				["https://blog.acme.dev/"],
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("refuses a property the account cannot see or has not verified", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* connect
			const service = yield* SearchConsoleService
			const unknown = yield* service.saveSites(orgA, [siteUrl("https://other.dev/")]).pipe(Effect.flip)
			assert.strictEqual(unknown._tag, "@maple/http/errors/IntegrationsValidationError")
			const unverified = yield* service
				.saveSites(orgA, [siteUrl("https://unverified.acme.dev/")])
				.pipe(Effect.flip)
			assert.strictEqual(unverified._tag, "@maple/http/errors/IntegrationsValidationError")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("drops the saved properties with the Google grant on disconnect", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* connect
			yield* (yield* SearchConsoleService).saveSites(orgA, [siteUrl("sc-domain:acme.dev")])
			yield* (yield* GoogleOAuthService).disconnect(orgA)
			const remaining = yield* Effect.promise(() =>
				queryFirstRow<{ count: string }>(
					testDb,
					"SELECT count(*)::text AS count FROM search_console_sites WHERE org_id = $1",
					["org_a"],
				),
			)
			assert.strictEqual(remaining?.count, "0")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})
