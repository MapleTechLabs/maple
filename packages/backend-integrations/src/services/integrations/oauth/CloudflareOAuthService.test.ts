import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Schema, Array as Arr, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"
import { OrgId, UserId } from "@maple/domain/http"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { CloudflareOAuthService, type CloudflareOAuthServiceApi } from "./CloudflareOAuthService"
import { useFreshTestDb, executeSql, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import { at } from "@maple/backend-testing/indexed"

const freshDb = useFreshTestDb()

const jsonResponse = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

/**
 * A `fetch` implementation, provided per-test via the `FetchHttpClient.Fetch` reference, that serves
 * both the OAuth token exchange and the distilled `listAccounts` call from fixtures. Providing it
 * through Effect context (rather than stubbing the global) keeps each test's fixture isolated.
 * `accounts` drives single-account enforcement.
 */
const mockCloudflareFetch =
	(
		accounts: ReadonlyArray<{ id: string; name: string; type: string }>,
		counters?: { revoked: number; revokeStatus?: number; revokedTokens?: Array<string> },
	): typeof globalThis.fetch =>
	(input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
		if (Str.includes("/oauth2/revoke")(url)) {
			if (counters) counters.revoked += 1
			const status = counters?.revokeStatus ?? 200
			return new Request(url, init).text().then((body) => {
				counters?.revokedTokens?.push(new URLSearchParams(body).get("token") ?? "")
				return new Response(null, { status })
			})
		}
		if (Str.includes("/oauth2/token")(url)) {
			return Promise.resolve(
				jsonResponse({
					access_token: "cf-access-token",
					refresh_token: "cf-refresh-token",
					token_type: "bearer",
					expires_in: 3600,
					scope: "account.settings:read workers_observability:write",
				}),
			)
		}
		if (Str.includes("/accounts")(url)) {
			return Promise.resolve(
				jsonResponse({
					success: true,
					errors: [],
					messages: [],
					result: accounts,
					result_info: {
						count: accounts.length,
						page: 1,
						per_page: 50,
						total_count: accounts.length,
					},
				}),
			)
		}
		return Promise.resolve(jsonResponse({ success: false, errors: [], messages: [], result: null }, 404))
	}

const withMockFetch = (
	accounts: ReadonlyArray<{ id: string; name: string; type: string }>,
	counters?: { revoked: number; revokeStatus?: number; revokedTokens?: Array<string> },
) => Layer.succeed(FetchHttpClient.Fetch, mockCloudflareFetch(accounts, counters))

const baseConfig = {
	PORT: "3472",
	TINYBIRD_HOST: "https://api.tinybird.co",
	TINYBIRD_TOKEN: "test-token",
	MAPLE_AUTH_MODE: "self_hosted",
	MAPLE_ROOT_PASSWORD: "test-root-password",
	MAPLE_DEFAULT_ORG_ID: "default",
	MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
	MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
	MAPLE_INGEST_PUBLIC_URL: "https://ingest.example.com",
}

const makeConfig = (extra: Record<string, string> = {}) =>
	ConfigProvider.layer(ConfigProvider.fromUnknown({ ...baseConfig, ...extra }))

const makeLayer = (testDb: TestDb, extra: Record<string, string> = {}) =>
	CloudflareOAuthService.layer.pipe(
		Layer.provide(testDb.layer),
		Layer.provide(EnvTestLive),
		Layer.provide(makeConfig(extra)),
	)

const withOAuthApp = {
	CLOUDFLARE_OAUTH_CLIENT_ID: "cf-client-id",
	CLOUDFLARE_OAUTH_CLIENT_SECRET: "cf-client-secret",
}

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
const initiatorA = { orgId: asOrgId("org_a"), userId: asUserId("user_a") }

describe("CloudflareOAuthService", () => {
	it.effect("reports not-connected for a fresh org", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* CloudflareOAuthService
					const status = yield* service.getStatus(asOrgId("org_a"))
					assert.strictEqual(status.connected, false)
				}).pipe(Effect.provide(makeLayer(testDb, withOAuthApp)))
			}
			{
				// startConnect fails when the OAuth app is not configured
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* CloudflareOAuthService
					const error = yield* service
						.startConnect(asOrgId("org_a"), asUserId("user_a"), {
							callbackUrl: "https://api.example.com/api/integrations/cloudflare/callback",
						})
						.pipe(Effect.flip)
					assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsValidationError")
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// startConnect builds an authorize URL and persists a state row
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* CloudflareOAuthService
					const { redirectUrl, state } = yield* service.startConnect(
						asOrgId("org_a"),
						asUserId("user_a"),
						{
							callbackUrl: "https://api.example.com/api/integrations/cloudflare/callback",
						},
					)

					const url = new URL(redirectUrl)
					assert.strictEqual(url.origin + url.pathname, "https://dash.cloudflare.com/oauth2/auth")
					assert.strictEqual(url.searchParams.get("client_id"), "cf-client-id")
					assert.strictEqual(url.searchParams.get("response_type"), "code")
					assert.strictEqual(url.searchParams.get("state"), state)
					assert.include(url.searchParams.get("scope") ?? "", "workers-observability.write")
					// offline_access must be REQUESTED for Cloudflare to issue a refresh token; the grant
					// only makes it available. Without it the connection dies at the ~16h expiry.
					assert.include(url.searchParams.get("scope") ?? "", "offline_access")
					// PKCE: the authorize URL carries an S256 challenge and the verifier is persisted.
					assert.strictEqual(url.searchParams.get("code_challenge_method"), "S256")
					const challenge = url.searchParams.get("code_challenge")
					assert.isTrue(typeof challenge === "string" && challenge.length > 0)

					const row = yield* Effect.promise(() =>
						queryFirstRow<{ org_id: string; provider: string; code_verifier: string | null }>(
							testDb,
							"SELECT org_id, provider, code_verifier FROM oauth_auth_states WHERE state = $1",
							[state],
						),
					)
					assert.strictEqual(row?.org_id, "org_a")
					assert.strictEqual(row?.provider, "cloudflare")
					assert.isTrue(typeof row?.code_verifier === "string" && row.code_verifier.length > 0)
				}).pipe(Effect.provide(makeLayer(testDb, withOAuthApp)))
			}
			{
				// startConnect works for a public client (client id only, no secret)
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* CloudflareOAuthService
					const { redirectUrl } = yield* service.startConnect(
						asOrgId("org_a"),
						asUserId("user_a"),
						{
							callbackUrl: "https://api.example.com/api/integrations/cloudflare/callback",
						},
					)
					const url = new URL(redirectUrl)
					assert.strictEqual(url.searchParams.get("client_id"), "cf-client-id")
					assert.strictEqual(url.searchParams.get("code_challenge_method"), "S256")
				}).pipe(
					// Only the client id is set: a Cloudflare public client carries no secret.
					Effect.provide(makeLayer(testDb, { CLOUDFLARE_OAUTH_CLIENT_ID: "cf-client-id" })),
				)
			}
			{
				// completeConnect exchanges the code and stores a single-account connection
				const testDb = freshDb()
				const accounts = [{ id: "acc_1", name: "Acme Inc", type: "standard" }]
				yield* Effect.gen(function* () {
					const service = yield* CloudflareOAuthService
					// Seed a state row via the real startConnect (writes the PKCE verifier), then complete.
					const { state } = yield* service.startConnect(asOrgId("org_a"), asUserId("user_a"), {
						callbackUrl: "https://api.example.com/api/integrations/cloudflare/callback",
					})
					const result = yield* service.completeConnect("auth-code", state, initiatorA)
					assert.strictEqual(result.orgId, "org_a")

					const status = yield* service.getStatus(asOrgId("org_a"))
					assert.strictEqual(status.connected, true)
					assert.strictEqual(status.accounts.length, 1)
					assert.strictEqual(status.accounts[0]?.accountId, "acc_1")
					assert.strictEqual(status.accounts[0]?.accountName, "Acme Inc")
					assert.strictEqual(status.accounts[0]?.revoked, false)

					const row = yield* Effect.promise(() =>
						queryFirstRow<{
							external_user_id: string
							external_account_name: string | null
							external_user_email: string | null
							access_token_ciphertext: string
						}>(
							testDb,
							"SELECT external_user_id, external_account_name, external_user_email, access_token_ciphertext FROM oauth_connections WHERE org_id = $1 AND provider = 'cloudflare'",
							["org_a"],
						),
					)
					assert.strictEqual(row?.external_user_id, "acc_1")
					// Account name lives in the dedicated column; the email column stays null (CF has no email).
					assert.strictEqual(row?.external_account_name, "Acme Inc")
					assert.strictEqual(row?.external_user_email, null)
					// Token is encrypted at rest, never stored verbatim.
					assert.isTrue(!!row && row.access_token_ciphertext !== "cf-access-token")
				}).pipe(Effect.provide([makeLayer(testDb, withOAuthApp), withMockFetch(accounts)]))
			}
		}),
	)

	it.effect("completeConnect refuses a valid state redeemed by a different Maple user or org", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const accounts = [{ id: "acc_victim", name: "Victim Inc", type: "standard" }]
				yield* Effect.gen(function* () {
					const service = yield* CloudflareOAuthService
					const { state } = yield* service.startConnect(asOrgId("org_a"), asUserId("user_a"), {
						callbackUrl: "https://api.example.com/api/integrations/cloudflare/callback",
					})
					const error = yield* service
						.completeConnect("victim-code", state, {
							orgId: asOrgId("org_b"),
							userId: asUserId("user_b"),
						})
						.pipe(Effect.flip)
					assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsValidationError")
					const status = yield* service.getStatus(asOrgId("org_a"))
					assert.strictEqual(status.connected, false)
				}).pipe(Effect.provide([makeLayer(testDb, withOAuthApp), withMockFetch(accounts)]))
			}
			{
				// completeConnect refuses the initiator's org redeemed by another member
				const testDb = freshDb()
				const accounts = [{ id: "acc_1", name: "Acme Inc", type: "standard" }]
				yield* Effect.gen(function* () {
					const service = yield* CloudflareOAuthService
					const { state } = yield* service.startConnect(asOrgId("org_a"), asUserId("user_a"), {
						callbackUrl: "https://api.example.com/api/integrations/cloudflare/callback",
					})
					const error = yield* service
						.completeConnect("auth-code", state, {
							orgId: asOrgId("org_a"),
							userId: asUserId("user_b"),
						})
						.pipe(Effect.flip)
					assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsValidationError")
					const status = yield* service.getStatus(asOrgId("org_a"))
					assert.strictEqual(status.connected, false)
				}).pipe(Effect.provide([makeLayer(testDb, withOAuthApp), withMockFetch(accounts)]))
			}
			{
				// completeConnect rejects an unknown or expired state
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* CloudflareOAuthService
					// No state row was ever seeded: a forged/expired-and-purged callback.
					const error = yield* service
						.completeConnect("auth-code", "state-that-was-never-issued", initiatorA)
						.pipe(Effect.flip)
					assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsValidationError")
					if (error._tag === "@maple/http/errors/IntegrationsValidationError") {
						assert.include(error.message, "OAuth state not recognized")
					}
					// Nothing was connected as a side effect.
					const status = yield* service.getStatus(asOrgId("org_a"))
					assert.strictEqual(status.connected, false)
				}).pipe(Effect.provide([makeLayer(testDb, withOAuthApp), withMockFetch([])]))
			}
			{
				// completeConnect accepts a grant spanning multiple accounts as one connection
				const testDb = freshDb()
				const accounts = [
					{ id: "acc_1", name: "Acme Inc", type: "standard" },
					{ id: "acc_2", name: "Beta LLC", type: "standard" },
				]
				yield* Effect.gen(function* () {
					const service = yield* CloudflareOAuthService
					const { state } = yield* service.startConnect(asOrgId("org_a"), asUserId("user_a"), {
						callbackUrl: "https://api.example.com/api/integrations/cloudflare/callback",
					})
					const result = yield* service.completeConnect("auth-code", state, initiatorA)
					assert.strictEqual(result.orgId, "org_a")

					// Both accounts surface, in the grant's order.
					const status = yield* service.getStatus(asOrgId("org_a"))
					assert.strictEqual(status.connected, true)
					assert.deepStrictEqual(
						Arr.map(status.accounts, (account) => account.accountId),
						["acc_1", "acc_2"],
					)
					assert.strictEqual(status.accounts[1]?.accountName, "Beta LLC")

					// One grant is one row; the account fan-out lives in granted_accounts_json.
					const row = yield* Effect.promise(() =>
						queryFirstRow<{ external_user_id: string; granted_accounts_json: string | null }>(
							testDb,
							"SELECT external_user_id, granted_accounts_json FROM oauth_connections WHERE org_id = $1 AND provider = 'cloudflare'",
							["org_a"],
						),
					)
					assert.strictEqual(row?.external_user_id, "acc_1")
					assert.deepStrictEqual(JSON.parse(row?.granted_accounts_json ?? "[]"), [
						{ id: "acc_1", name: "Acme Inc" },
						{ id: "acc_2", name: "Beta LLC" },
					])

					// Account-addressed tokens resolve for every granted account; an account outside
					// the grant refuses.
					const token = yield* service.getValidAccessToken(asOrgId("org_a"), "acc_2")
					assert.strictEqual(token.accountId, "acc_2")
					const outside = yield* service
						.getValidAccessToken(asOrgId("org_a"), "acc_3")
						.pipe(Effect.flip)
					assert.strictEqual(outside._tag, "@maple/http/errors/IntegrationsValidationError")
				}).pipe(Effect.provide([makeLayer(testDb, withOAuthApp), withMockFetch(accounts)]))
			}
		}),
	)

	it.effect("completeConnect refuses a token with no refresh token and revokes it", () => {
		const testDb = freshDb()
		const counters = { revoked: 0 }
		// Cloudflare returns an access token but NO refresh token (offline_access not granted). Such a
		// connection would silently die at the ~16h access-token expiry, so completeConnect must
		// refuse it up front instead of storing a doomed row.
		const fetchImpl: typeof globalThis.fetch = (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
			if (Str.includes("/oauth2/revoke")(url)) {
				counters.revoked += 1
				return Promise.resolve(new Response(null, { status: 200 }))
			}
			if (Str.includes("/oauth2/token")(url)) {
				return Promise.resolve(
					jsonResponse({
						access_token: "cf-access-token",
						token_type: "bearer",
						expires_in: 3600,
						scope: "account.settings:read workers_observability:write",
					}),
				)
			}
			if (Str.includes("/accounts")(url)) {
				return Promise.resolve(
					jsonResponse({
						success: true,
						errors: [],
						messages: [],
						result: [{ id: "acc_1", name: "Acme Inc", type: "standard" }],
						result_info: { count: 1, page: 1, per_page: 50, total_count: 1 },
					}),
				)
			}
			return Promise.resolve(
				jsonResponse({ success: false, errors: [], messages: [], result: null }, 404),
			)
		}
		return Effect.gen(function* () {
			const service = yield* CloudflareOAuthService
			const { state } = yield* service.startConnect(asOrgId("org_a"), asUserId("user_a"), {
				callbackUrl: "https://api.example.com/api/integrations/cloudflare/callback",
			})
			const error = yield* service.completeConnect("auth-code", state, initiatorA).pipe(Effect.flip)
			assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsValidationError")
			if (error._tag === "@maple/http/errors/IntegrationsValidationError") {
				assert.include(error.message, "refresh token")
			}
			// Nothing is persisted, and the doomed access token is revoked upstream.
			const status = yield* service.getStatus(asOrgId("org_a"))
			assert.strictEqual(status.connected, false)
			assert.strictEqual(counters.revoked, 1)
			const row = yield* Effect.promise(() =>
				queryFirstRow<{ id: string }>(
					testDb,
					"SELECT id FROM oauth_connections WHERE org_id = $1 AND provider = 'cloudflare'",
					["org_a"],
				),
			)
			assert.isUndefined(row)
		}).pipe(
			Effect.provide([
				makeLayer(testDb, withOAuthApp),
				Layer.succeed(FetchHttpClient.Fetch, fetchImpl),
			]),
		)
	})

	it.effect("disconnect on a connected org revokes upstream and removes the row", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const accounts = [{ id: "acc_1", name: "Acme Inc", type: "standard" }]
				const revokedTokens: Array<string> = []
				const counters = { revoked: 0, revokedTokens }
				yield* Effect.gen(function* () {
					const service = yield* CloudflareOAuthService
					const { state } = yield* service.startConnect(asOrgId("org_a"), asUserId("user_a"), {
						callbackUrl: "https://api.example.com/api/integrations/cloudflare/callback",
					})
					yield* service.completeConnect("auth-code", state, initiatorA)

					const result = yield* service.disconnect(asOrgId("org_a"))
					assert.deepStrictEqual(result, { disconnected: true, grantRevoked: true })
					// The refresh token is the live credential of an idle org, so it goes first.
					assert.deepStrictEqual(revokedTokens, ["cf-refresh-token", "cf-access-token"])

					const status = yield* service.getStatus(asOrgId("org_a"))
					assert.strictEqual(status.connected, false)
					const row = yield* Effect.promise(() =>
						queryFirstRow<{ id: string }>(
							testDb,
							"SELECT id FROM oauth_connections WHERE org_id = $1 AND provider = 'cloudflare'",
							["org_a"],
						),
					)
					assert.isUndefined(row)
				}).pipe(Effect.provide([makeLayer(testDb, withOAuthApp), withMockFetch(accounts, counters)]))
			}
			{
				// disconnect removes the row and says so when Cloudflare refuses the revoke
				const testDb = freshDb()
				const accounts = [{ id: "acc_1", name: "Acme Inc", type: "standard" }]
				const counters = { revoked: 0, revokeStatus: 503 }
				yield* Effect.gen(function* () {
					const service = yield* CloudflareOAuthService
					const { state } = yield* service.startConnect(asOrgId("org_a"), asUserId("user_a"), {
						callbackUrl: "https://api.example.com/api/integrations/cloudflare/callback",
					})
					yield* service.completeConnect("auth-code", state, initiatorA)

					const result = yield* service.disconnect(asOrgId("org_a"))
					assert.deepStrictEqual(result, { disconnected: true, grantRevoked: false })
					const status = yield* service.getStatus(asOrgId("org_a"))
					assert.strictEqual(status.connected, false)
				}).pipe(Effect.provide([makeLayer(testDb, withOAuthApp), withMockFetch(accounts, counters)]))
			}
			{
				// connects as one Cloudflare source that Logpush jobs send as, removed on disconnect
				const testDb = freshDb()
				const accounts = [{ id: "acc_1", name: "Acme Inc", type: "standard" }]
				const owners = () =>
					Effect.promise(() =>
						testDb.pglite.query<{
							source: string
							name: string
							connection: string | null
							logpush: string | null
						}>(
							`SELECT s.id AS source, s.name,
						(SELECT c.source_id FROM oauth_connections c WHERE c.org_id = 'org_a') AS connection,
						(SELECT l.source_id FROM cloudflare_logpush_connectors l WHERE l.id = 'lp_1') AS logpush
					FROM sources s WHERE s.kind = 'integration'`,
						),
					).pipe(Effect.map((result) => result.rows))
				yield* Effect.gen(function* () {
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							`INSERT INTO cloudflare_logpush_connectors (id, org_id, name, zone_name, service_name, secret_ciphertext,
						secret_iv, secret_tag, secret_hash, secret_rotated_at, created_at, updated_at, created_by, updated_by)
					VALUES ('lp_1', 'org_a', 'Zone', 'acme.com', 'edge', 'x', 'x', 'x', 'h', now(), now(), now(), 'u', 'u')`,
						),
					)
					const service = yield* CloudflareOAuthService
					const { state } = yield* service.startConnect(asOrgId("org_a"), asUserId("user_a"), {
						callbackUrl: "https://api.example.com/api/integrations/cloudflare/callback",
					})
					yield* service.completeConnect("auth-code", state, initiatorA)
					const connected = at(yield* owners(), 0)
					assert.deepStrictEqual(connected, {
						source: connected.source,
						name: "Acme Inc",
						connection: connected.source,
						logpush: connected.source,
					})

					yield* service.disconnect(asOrgId("org_a"))
					assert.deepStrictEqual(yield* owners(), [])
					// The Logpush job keeps running, unlinked.
					const job = yield* Effect.promise(() =>
						queryFirstRow<{ source_id: string | null }>(
							testDb,
							"SELECT source_id FROM cloudflare_logpush_connectors WHERE id = 'lp_1'",
						),
					)
					assert.deepStrictEqual(job, { source_id: null })
				}).pipe(Effect.provide([makeLayer(testDb, withOAuthApp), withMockFetch(accounts)]))
			}
			{
				// disconnect on a non-connected org reports nothing removed
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* CloudflareOAuthService
					const result = yield* service.disconnect(asOrgId("org_a"))
					assert.strictEqual(result.disconnected, false)
				}).pipe(Effect.provide(makeLayer(testDb, withOAuthApp)))
			}
		}),
	)

	it.effect("reconnecting with a different grant replaces the account set", () => {
		const testDb = freshDb()
		// Mutable fixture: each OAuth round-trip "grants" whatever accounts the test sets next,
		// mirroring the user re-ticking accounts in Cloudflare's authorize screen.
		const granted = { current: [{ id: "acc_1", name: "Acme Inc", type: "standard" }] }
		const fetchImpl: typeof globalThis.fetch = (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
			if (Str.includes("/oauth2/revoke")(url)) {
				return Promise.resolve(new Response(null, { status: 200 }))
			}
			if (Str.includes("/oauth2/token")(url)) {
				return Promise.resolve(
					jsonResponse({
						access_token: `cf-access-token-${granted.current[0]?.id}`,
						refresh_token: `cf-refresh-token-${granted.current[0]?.id}`,
						token_type: "bearer",
						expires_in: 3600,
						scope: "account.settings:read",
					}),
				)
			}
			if (Str.includes("/accounts")(url)) {
				return Promise.resolve(
					jsonResponse({
						success: true,
						errors: [],
						messages: [],
						result: granted.current,
						result_info: {
							count: granted.current.length,
							page: 1,
							per_page: 50,
							total_count: granted.current.length,
						},
					}),
				)
			}
			return Promise.resolve(
				jsonResponse({ success: false, errors: [], messages: [], result: null }, 404),
			)
		}
		const connect = (service: CloudflareOAuthServiceApi) =>
			Effect.gen(function* () {
				const { state } = yield* service.startConnect(asOrgId("org_a"), asUserId("user_a"), {
					callbackUrl: "https://api.example.com/api/integrations/cloudflare/callback",
				})
				return yield* service.completeConnect("auth-code", state, initiatorA)
			})

		return Effect.gen(function* () {
			const service = yield* CloudflareOAuthService
			yield* connect(service)

			// Reconnecting with a different grant REPLACES the account set: the old grant's
			// token is superseded, so its accounts must not linger as connected.
			granted.current = [
				{ id: "acc_2", name: "Beta LLC", type: "standard" },
				{ id: "acc_3", name: "Gamma GmbH", type: "standard" },
			]
			yield* connect(service)
			const status = yield* service.getStatus(asOrgId("org_a"))
			assert.strictEqual(status.connected, true)
			assert.deepStrictEqual(
				Arr.map(status.accounts, (account) => account.accountId),
				["acc_2", "acc_3"],
			)

			// Still one row: the new grant overwrote the old connection in place.
			const rowCount = yield* Effect.promise(() =>
				queryFirstRow<{ n: number }>(
					testDb,
					"SELECT count(*)::int AS n FROM oauth_connections WHERE org_id = $1 AND provider = 'cloudflare'",
					["org_a"],
				),
			)
			assert.strictEqual(rowCount?.n, 1)

			// Tokens are the new grant's, for every account it covers.
			const token = yield* service.getValidAccessToken(asOrgId("org_a"), "acc_3")
			assert.strictEqual(token.accessToken, "cf-access-token-acc_2")
			const stale = yield* service.getValidAccessToken(asOrgId("org_a"), "acc_1").pipe(Effect.flip)
			assert.strictEqual(stale._tag, "@maple/http/errors/IntegrationsValidationError")
		}).pipe(
			Effect.provide([
				makeLayer(testDb, withOAuthApp),
				Layer.succeed(FetchHttpClient.Fetch, fetchImpl),
			]),
		)
	})
})
