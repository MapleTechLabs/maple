import { afterEach, describe, expect, it } from "@effect/vitest"
import {
	DateTime,
	ConfigProvider,
	Context,
	Effect,
	Layer,
	ManagedRuntime,
	Option,
	Schema,
	Array as Arr,
} from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { type ApiKeyId, ApiKeyResponse, OrgId, RoleName, UserId } from "@maple/domain/http"
import { MapleApiV2 } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { API_CORS_OPTIONS } from "@maple/backend-platform/http/api-cors"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend-observability/dashboards/SharedDashboardService"
import { ApiAuthorizationV2Live } from "@maple/backend-core/auth/ApiAuthorizationV2Live"
import { AuditLogService, makeMemoryAuditLog } from "@maple/backend-core/audit/AuditLogService"
import { ApiV2RateLimiter, type RateLimiterApi } from "@maple/backend-core/auth/ApiV2RateLimiter"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import { HttpV2ApiKeysLive } from "./api-keys.http"
import { HttpV2OrganizationLive } from "./organization.http"
import { giveToMigration, Phase1ResourceStubsLayer } from "./v2-test-support"

/**
 * End-to-end HTTP tests for the v2 pilot: a real router (auth middleware, v2
 * error envelopes, public-ID codecs, list envelope) over an embedded PGlite,
 * exercised with fetch Requests exactly as a client would.
 */

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3478",
			MCP_PORT: "3479",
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

const makeHarness = (
	checkRateLimit: RateLimiterApi["check"] = () => Effect.succeed("allowed" as const),
	options: {
		readonly decorateApiKeys?: (
			service: Effect.Success<typeof ApiKeysService.make>,
		) => Effect.Success<typeof ApiKeysService.make>
	} = {},
) => {
	const testDb = createTestDb(createdDbs)
	// One instance shared by the router and the test, so a test can read what a request recorded.
	const audit = makeMemoryAuditLog()
	const auditLive = Layer.succeed(AuditLogService, audit)
	const envLive = EnvTestLive.pipe(Layer.provideMerge(testConfig()))
	const apiKeysLayer =
		options.decorateApiKeys === undefined
			? ApiKeysService.layer
			: Layer.effect(ApiKeysService, Effect.map(ApiKeysService.make, options.decorateApiKeys))
	const servicesLive = Layer.mergeAll(
		apiKeysLayer,
		AuthService.layer,
		DashboardPersistenceService.layer,
		SharedDashboardService.layer,
	).pipe(Layer.provideMerge(Layer.mergeAll(envLive, testDb.layer)))

	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(MapleApiV2.groups.apiKeys, MapleApiV2.groups.organization),
	).pipe(
		Layer.provide(
			Layer.mergeAll(
				HttpV2ApiKeysLive,
				// Inert, so a 429 proves the limiter answered before the handler ran.
				HttpV2OrganizationLive.pipe(Layer.provide(Phase1ResourceStubsLayer)),
			),
		),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provideMerge(auditLive),
		Layer.provideMerge(Layer.succeed(ApiV2RateLimiter, { check: checkRateLimit })),
		Layer.provideMerge(servicesLive),
		Layer.provideMerge(HttpRouter.cors(API_CORS_OPTIONS)),
	)

	const { handler, dispose: disposeHandler } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{
			disableLogger: true,
		},
	)
	// Seed runtime for direct service access (bootstrap keys without HTTP).
	const runtime = ManagedRuntime.make(servicesLive)

	const request = async (
		method: string,
		path: string,
		options: {
			token?: string
			body?: unknown
			origin?: string
			headers?: Record<string, string>
		} = {},
	) => {
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method,
				headers: {
					...Option.match(Option.fromUndefinedOr(options.token), {
						onNone: () => undefined,
						onSome: (token) => ({ authorization: `Bearer ${token}` }),
					}),
					...(options.body !== undefined ? { "content-type": "application/json" } : undefined),
					...Option.match(Option.fromUndefinedOr(options.origin), {
						onNone: () => undefined,
						onSome: (origin) => ({ origin }),
					}),
					...options.headers,
				},
				...Option.match(Option.fromUndefinedOr(options.body), {
					onNone: () => undefined,
					onSome: (body) => ({ body: JSON.stringify(body) }),
				}),
			}),
			Context.empty(),
		)
		const text = await response.text()
		return {
			status: response.status,
			headers: response.headers,
			body: text.length > 0 ? JSON.parse(text) : null,
		}
	}

	const ORG = Schema.decodeSync(OrgId)("org_e2e")
	const USER = Schema.decodeSync(UserId)("user_e2e")

	const bootstrapKey = (
		scopes?: ReadonlyArray<string>,
		kind: "standard" | "mcp" = "standard",
		options: { metadataJson?: unknown; userId?: UserId; expiresInSeconds?: number } = {},
	) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.create(ORG, options.userId ?? USER, {
					name: scopes === undefined ? "root-key" : `scoped:${Arr.join(scopes, ",")}`,
					...Option.match(Option.fromUndefinedOr(scopes), {
						onNone: () => undefined,
						onSome: (scopes) => ({ scopes }),
					}),
					kind,
					...Option.match(Option.fromUndefinedOr(options.metadataJson), {
						onNone: () => undefined,
						onSome: (metadataJson) => ({ metadataJson }),
					}),
					...Option.match(Option.fromUndefinedOr(options.expiresInSeconds), {
						onNone: () => undefined,
						onSome: (expiresInSeconds) => ({ expiresInSeconds }),
					}),
				})
			}),
		)

	/**
	 * A caller with a real, non-admin role. Keys resolve with `roles: null`
	 * (= `root`) unless their metadata pins roles, which is how the CLI login
	 * flow issues member-scoped credentials.
	 */
	const bootstrapMemberKey = (userId: UserId = USER) =>
		bootstrapKey(undefined, "standard", {
			userId,
			metadataJson: { source: "maple_cli", roles: ["org:member"], deviceName: "laptop" },
		})

	/** A widget credential, minted the way the phone's app mints it. */
	const bootstrapDeviceKey = (userId: UserId, deviceId: string) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.replaceDeviceKey(ORG, userId, {
					deviceId,
					name: "Home Screen widgets",
					scopes: ["widget_summary:read"],
					expiresInSeconds: 14 * 86_400,
					pinned: { roles: [Schema.decodeSync(RoleName)("org:member")] },
				})
			}),
		)

	const resolveKey = (secret: string) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.resolveByKey(secret)
			}),
		)

	const bootstrapSession = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* AuthService
				return (yield* service.loginSelfHosted("test-root-password")).token
			}),
		)

	const auditEntries = (action: string) =>
		Effect.runPromise(audit.list(ORG, { action, limit: 100, offset: 0 }))

	return {
		request,
		auditEntries,
		bootstrapKey,
		bootstrapMemberKey,
		bootstrapDeviceKey,
		bootstrapSession,
		giveToMigration: (id: ApiKeyId) => runtime.runPromise(giveToMigration(ORG, id)),
		resolveKey,
		ORG,
		USER,
		closeDatabase: () => testDb.close(),
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

describe("v2 api_keys over HTTP", () => {
	it("returns the list envelope for an authorized key", async () => {
		{
			const harness = makeHarness()
			const key = await harness.bootstrapKey()

			const { status, body } = await harness.request("GET", "/v2/api_keys", { token: key.secret })
			expect(status).toBe(200)
			expect(body.object).toBe("list")
			expect(body.has_more).toBe(false)
			expect(body.next_cursor).toBeNull()
			expect(body.data).toHaveLength(1)
			expect(body.data[0].object).toBe("api_key")
			expect(body.data[0].id.startsWith("key_")).toBe(true)
			expect(body.data[0].key_prefix.startsWith("maple_ak_")).toBe(true)
			expect(typeof body.data[0].created_at).toBe("string")
			expect("txid" in body.data[0]).toBe(false)
			await harness.dispose()
		}
		{
			// rejects missing credentials with a 401 envelope
			let rateLimitChecks = 0
			const harness = makeHarness(() => {
				rateLimitChecks += 1
				return Effect.succeed("allowed")
			})
			const { status, body } = await harness.request("GET", "/v2/api_keys")
			expect(status).toBe(401)
			expect(body.error.type).toBe("authentication_error")
			expect(rateLimitChecks).toBe(0)
			await harness.dispose()
		}
		{
			// rejects MCP-only keys on the HTTP API
			const harness = makeHarness()
			const key = await harness.bootstrapKey(undefined, "mcp")
			const { status, body } = await harness.request("GET", "/v2/api_keys", { token: key.secret })
			expect(status).toBe(401)
			expect(body.error).toMatchObject({
				type: "authentication_error",
				code: "invalid_credentials",
			})
			await harness.dispose()
		}
		{
			// returns the rate-limit envelope and Retry-After before executing the handler
			const harness = makeHarness(() => Effect.succeed("limited"))
			const key = await harness.bootstrapKey()

			// OrganizationService is deliberately an inert stub in this harness. A 429
			// proves authorization stopped before the route handler could execute it.
			const response = await harness.request("GET", "/v2/organization", {
				token: key.secret,
				origin: "https://app.maple.dev",
			})
			expect(response.status).toBe(429)
			expect(response.body).toEqual({
				error: {
					_tag: "@maple/http/v2/RateLimitError",
					type: "rate_limit_error",
					code: "rate_limited",
					title: "Too many requests",
					message: "Too many requests. Retry after the interval in the Retry-After header.",
					retryable: true,
					recovery: "retry",
					retry_after_seconds: 60,
				},
			})
			expect(response.headers.get("retry-after")).toBe("60")
			expect(response.headers.get("access-control-expose-headers")).toContain("Retry-After")
			await harness.dispose()
		}

		// Without Access-Control-Max-Age, Chrome caches a preflight for only 5s, so
		// nearly every browser call pays a second round trip to a worker pinned in
		// us-east-1 before the real request is even sent. Those OPTIONS never reach
		// our traces (the tracer is disabled for them), so only a test guards this.
		{
			// caches CORS preflights so every request doesn't pay a second round trip
			const harness = makeHarness()
			const response = await harness.request("OPTIONS", "/v2/api_keys", {
				origin: "https://app.maple.dev",
				headers: {
					"access-control-request-method": "GET",
					"access-control-request-headers": "authorization,content-type",
				},
			})

			expect(response.headers.get("access-control-max-age")).toBe(String(API_CORS_OPTIONS.maxAge))
			// `Authorization` must appear EXPLICITLY, not just via the `*` wildcard —
			// the Fetch spec excludes it from the wildcard, and with only `*` browsers
			// still allow the request but refuse to cache its preflight. Since every
			// browser call to this API is authenticated, that silently reduced maxAge
			// to a no-op. Verified in Chrome: 3 authenticated requests cost 3
			// preflights with `*` alone and 1 with `Authorization` listed.
			expect(response.headers.get("access-control-allow-headers")).toContain("Authorization")
			await harness.dispose()
		}
		{
			// bypasses API-key rate limiting for session tokens
			let rateLimitChecks = 0
			const harness = makeHarness(() => {
				rateLimitChecks += 1
				return Effect.succeed("limited")
			})
			const sessionToken = await harness.bootstrapSession()
			const response = await harness.request("GET", "/v2/api_keys", { token: sessionToken })
			expect(response.status).toBe(200)
			expect(rateLimitChecks).toBe(0)
			await harness.dispose()
		}

		// `x-maple-org-id` names an organization explicitly instead of relying on the
		// credential's own. This deployment is self-hosted, which has no membership
		// directory to check a selection against — so the header is REJECTED rather
		// than ignored. Silently ignoring it is the failure that would render one
		// organization's data under another's name.
		{
			// rejects an organization selection it cannot verify, in the v2 envelope
			const harness = makeHarness()
			const sessionToken = await harness.bootstrapSession()

			const { status, body } = await harness.request("GET", "/v2/api_keys", {
				token: sessionToken,
				headers: { "x-maple-org-id": "org_other" },
			})

			// 403, not the 401 a missing organization produces: the credential is fine.
			expect(status).toBe(403)
			expect((body as { error?: { code?: string } }).error?.code).toBe("organization_access_denied")
			await harness.dispose()
		}
	})

	it("serves the credential's own organization when the header names it", async () => {
		{
			const harness = makeHarness()
			const sessionToken = await harness.bootstrapSession()

			const { status } = await harness.request("GET", "/v2/api_keys", {
				token: sessionToken,
				// The free no-op, which is what lets a client send the header always.
				headers: { "x-maple-org-id": "default" },
			})

			expect(status).toBe(200)
			await harness.dispose()
		}
		{
			// rejects an organization selection made with an API key
			const harness = makeHarness()
			const key = await harness.bootstrapKey()

			const { status, body } = await harness.request("GET", "/v2/api_keys", {
				token: key.secret,
				headers: { "x-maple-org-id": "org_other" },
			})

			expect(status).toBe(403)
			expect((body as { error?: { code?: string } }).error?.code).toBe("organization_access_denied")
			await harness.dispose()
		}
		{
			// allows requests when the limiter fails open
			const harness = makeHarness(() => Effect.succeed("failed_open"))
			const key = await harness.bootstrapKey()
			const response = await harness.request("GET", "/v2/api_keys", { token: key.secret })
			expect(response.status).toBe(200)
			await harness.dispose()
		}
		{
			// counts valid-key requests that are later rejected for insufficient scope
			let rateLimitChecks = 0
			const harness = makeHarness(() => {
				rateLimitChecks += 1
				return Effect.succeed("allowed")
			})
			const readOnly = await harness.bootstrapKey(["api_keys:read"])
			const response = await harness.request("POST", "/v2/api_keys", {
				token: readOnly.secret,
				body: { name: "nope" },
			})
			expect(response.status).toBe(403)
			expect(rateLimitChecks).toBe(1)
			await harness.dispose()
		}
		{
			// returns a sanitized 503 when API-key lookup storage is unavailable
			const harness = makeHarness()
			const key = await harness.bootstrapKey()
			await harness.closeDatabase()
			const { status, body } = await harness.request("GET", "/v2/api_keys", { token: key.secret })
			expect(status).toBe(503)
			expect(body.error).toEqual({
				_tag: "@maple/http/errors/ApiKeyLookupPersistenceError",
				type: "api_error",
				code: "api_key_lookup_unavailable",
				title: "Service temporarily unavailable",
				message:
					"A service required for this operation is temporarily unavailable; retry with backoff.",
				retryable: true,
				recovery: "retry",
			})
			await harness.dispose()
		}
		{
			// enforces scopes: read-only key cannot create, and write implies read
			const harness = makeHarness()
			const readOnly = await harness.bootstrapKey(["api_keys:read"])

			const list = await harness.request("GET", "/v2/api_keys", { token: readOnly.secret })
			expect(list.status).toBe(200)

			const create = await harness.request("POST", "/v2/api_keys", {
				token: readOnly.secret,
				body: { name: "nope" },
			})
			expect(create.status).toBe(403)
			expect(create.body.error).toEqual({
				_tag: "@maple/http/v2/InsufficientScopeError",
				type: "permission_error",
				code: "insufficient_scope",
				title: "Permission required",
				message: 'This API key does not have the "api_keys:write" scope required for this request.',
				retryable: false,
				recovery: "request_access",
			})

			const writeKey = await harness.bootstrapKey(["api_keys:write"])
			const listViaWrite = await harness.request("GET", "/v2/api_keys", { token: writeKey.secret })
			expect(listViaWrite.status).toBe(200)
			await harness.dispose()
		}
	})

	// The scope check reads the router's matched route template, so a path the
	// router normalizes (case, percent-encoding, duplicate slashes, path
	// parameters) can no longer route to a handler while dodging the check.
	it.each([
		["/V2/api_keys", "uppercase segment"],
		["/v2/%61pi_keys", "percent-encoded segment"],
		["/v2//api_keys", "duplicate slash"],
		["/v2/api_keys;x", "path parameter suffix"],
		["/v2/api_keys/", "trailing slash"],
	])("rejects %s (%s) for a read-only key", async (path) => {
		const harness = makeHarness()
		const readOnly = await harness.bootstrapKey(["api_keys:read"])

		const created = await harness.request("POST", path, {
			token: readOnly.secret,
			body: { name: "nope" },
		})
		expect(created.status).toBe(403)
		expect(created.body.error.code).toBe("insufficient_scope")
		await harness.dispose()
	})

	// The mirror of the case above: a key that *does* hold the scope still
	// reaches the handler through a normalized path, so the fix denies on scope
	// rather than on the path shape.
	it("still serves a normalized path to a key that holds the scope", async () => {
		{
			const harness = makeHarness()
			const writeKey = await harness.bootstrapKey(["api_keys:write"])

			const created = await harness.request("POST", "/V2//api_keys", {
				token: writeKey.secret,
				body: { name: "normalized", scopes: ["api_keys:read"] },
			})
			expect(created.status).toBe(200)
			await harness.dispose()
		}
		{
			// keeps a scoped key from handing out or taking over broader access
			const harness = makeHarness()
			const scoped = await harness.bootstrapKey(["api_keys:write"])
			const unscoped = await harness.bootstrapKey()
			const listed = await harness.request("GET", "/v2/api_keys", { token: unscoped.secret })
			const unscopedId: string = listed.body.data.find(
				(key: { readonly name: string }) => key.name === "root-key",
			).id
			const request = (method: string, path: string, body?: unknown) =>
				harness.request(method, path, { token: scoped.secret, body })

			const statuses = [
				(await request("POST", "/v2/api_keys", { name: "full" })).status,
				(await request("POST", "/v2/api_keys", { name: "star", scopes: ["*"] })).status,
				(await request("POST", "/v2/api_keys", { name: "wider", scopes: ["traces:read"] })).status,
				(
					await request("POST", "/v2/api_keys", {
						name: "mcp",
						kind: "mcp",
						scopes: ["api_keys:read"],
					})
				).status,
				(await request("POST", `/v2/api_keys/${unscopedId}/roll`)).status,
				(await request("DELETE", `/v2/api_keys/${unscopedId}`)).status,
			]
			expect(statuses).toEqual([403, 403, 403, 403, 403, 403])

			const delegated = await harness.bootstrapKey([
				"api_keys:write",
				"probe_reports~checkout~prod:write",
			])
			const issue = (scope: string) =>
				harness.request("POST", "/v2/api_keys", {
					token: delegated.secret,
					body: { name: "SDK", scopes: [scope] },
				})
			expect((await issue("probe_reports~checkout~prod:write")).status).toBe(200)
			expect((await issue("probe_reports~checkout~staging:write")).status).toBe(403)
			expect((await issue("probe_reports:write")).status).toBe(400)
			const narrower = await request("POST", "/v2/api_keys", {
				name: "narrow",
				scopes: ["api_keys:read"],
			})
			expect(narrower.status).toBe(200)
			expect(narrower.body.scopes).toEqual(["api_keys:read"])
			await harness.dispose()
		}
		{
			// full CRUD round-trip: create with scopes, retrieve, roll, revoke
			const harness = makeHarness()
			const root = await harness.bootstrapKey()

			const created = await harness.request("POST", "/v2/api_keys", {
				token: root.secret,
				body: { name: "ci", scopes: ["telemetry:read"], expires_in_seconds: 3600 },
			})
			expect(created.status).toBe(200)
			expect(created.body.object).toBe("api_key")
			expect(created.body.scopes).toEqual(["telemetry:read"])
			expect(created.body.secret.startsWith("maple_ak_")).toBe(true)
			expect(created.body.expires_at).not.toBeNull()
			expect(created.body.txid).toMatch(/^\d+$/)

			const id: string = created.body.id
			const retrieved = await harness.request("GET", `/v2/api_keys/${id}`, { token: root.secret })
			expect(retrieved.status).toBe(200)
			expect(retrieved.body.id).toBe(id)
			expect("secret" in retrieved.body).toBe(false)
			expect("txid" in retrieved.body).toBe(false)

			const rolled = await harness.request("POST", `/v2/api_keys/${id}/roll`, { token: root.secret })
			expect(rolled.status).toBe(200)
			expect(rolled.body.scopes).toEqual(["telemetry:read"])
			expect(rolled.body.id).not.toBe(id)
			expect(rolled.body.txid).toMatch(/^\d+$/)

			const revoked = await harness.request("DELETE", `/v2/api_keys/${rolled.body.id}`, {
				token: root.secret,
			})
			expect(revoked.status).toBe(200)
			expect(revoked.body.revoked).toBe(true)
			expect(revoked.body.txid).toMatch(/^\d+$/)
			await harness.dispose()
		}
		{
			// lets a non-admin member create an MCP key that carries their own roles
			const harness = makeHarness()
			const member = await harness.bootstrapMemberKey()

			const created = await harness.request("POST", "/v2/api_keys", {
				token: member.secret,
				body: { name: "my editor", kind: "mcp" },
			})
			expect(created.status).toBe(200)
			expect(created.body.kind).toBe("mcp")

			// The minted key must not resolve as `root` — it inherits the member's roles.
			const resolved = await harness.resolveKey(created.body.secret)
			expect(Option.isSome(resolved)).toBe(true)
			if (Option.isSome(resolved)) {
				expect(resolved.value.roles).toEqual(["org:member"])
			}
			await harness.dispose()
		}
		{
			// still refuses standard API keys for a non-admin member
			const harness = makeHarness()
			const member = await harness.bootstrapMemberKey()

			const { status, body } = await harness.request("POST", "/v2/api_keys", {
				token: member.secret,
				body: { name: "ci" },
			})
			expect(status).toBe(403)
			expect(body.error).toEqual({
				_tag: "@maple/http/v2/InsufficientPermissionsError",
				type: "permission_error",
				code: "insufficient_permissions",
				title: "Permission required",
				message:
					"This needs the Create restricted API keys permission. Admin and Engineer have it. Ask an admin for access.",
				retryable: false,
				recovery: "request_access",
			})
			await harness.dispose()
		}
	})

	it("lets an engineer create a restricted key pinned to their role, within the scopes they can use", async () => {
		{
			const harness = makeHarness()
			const engineer = await harness.bootstrapKey(undefined, "standard", {
				metadataJson: { source: "maple_cli", roles: ["org:engineer"], deviceName: "laptop" },
			})
			const create = (scopes?: ReadonlyArray<string>) =>
				harness.request("POST", "/v2/api_keys", {
					token: engineer.secret,
					body: {
						name: "ci",
						...Option.match(Option.fromUndefinedOr(scopes), {
							onNone: () => undefined,
							onSome: (scopes) => ({ scopes }),
						}),
					},
				})

			const created = await create(["alerts:write", "traces:read", "ingest_keys:read"])
			expect(created.status).toBe(200)
			const resolved = await harness.resolveKey(created.body.secret)
			expect(Option.map(resolved, (key) => key.roles)).toEqual(Option.some(["org:engineer"]))

			for (const scopes of [undefined, ["*"], ["api_keys:write"], ["audit_log:read"]]) {
				const refused = await create(scopes)
				expect(refused.status).toBe(403)
				expect(refused.body.error.code).toBe("insufficient_permissions")
			}

			const rolled = await harness.request("POST", `/v2/api_keys/${created.body.id}/roll`, {
				token: engineer.secret,
			})
			expect(rolled.status).toBe(200)
			const successor = await harness.resolveKey(rolled.body.secret)
			expect(Option.map(successor, (key) => key.roles)).toEqual(Option.some(["org:engineer"]))

			const revoked = await harness.request("DELETE", `/v2/api_keys/${rolled.body.id}`, {
				token: engineer.secret,
			})
			expect(revoked.status).toBe(200)
			expect(revoked.body.revoked).toBe(true)
			await harness.dispose()
		}
		{
			// keeps a key minted with an engineer's expiring key inside that key's lifetime
			const harness = makeHarness()
			const day = 86_400
			const engineer = await harness.bootstrapKey(undefined, "standard", {
				metadataJson: { source: "maple_cli", roles: ["org:engineer"], deviceName: "laptop" },
				expiresInSeconds: 90 * day,
			})
			const create = (expiresInSeconds?: number) =>
				harness.request("POST", "/v2/api_keys", {
					token: engineer.secret,
					body: {
						name: "ci",
						scopes: ["traces:read"],
						...Option.match(Option.fromUndefinedOr(expiresInSeconds), {
							onNone: () => undefined,
							onSome: (expiresInSeconds) => ({ expires_in_seconds: expiresInSeconds }),
						}),
					},
				})

			for (const lifetime of [undefined, 91 * day]) {
				const refused = await create(lifetime)
				expect(refused.status).toBe(403)
				expect(refused.body.error.code).toBe("insufficient_permissions")
			}
			const within = await create(30 * day)
			expect(within.status).toBe(200)
			expect(within.body.expires_at).not.toBeNull()
			await harness.dispose()
		}
		{
			// refuses an engineer's expiring key a roll of their key that outlives it
			const harness = makeHarness()
			const day = 86_400
			const pinned = { source: "maple_api_key", roles: ["org:engineer"] }
			const engineer = await harness.bootstrapKey(undefined, "standard", {
				metadataJson: { source: "maple_cli", roles: ["org:engineer"], deviceName: "laptop" },
				expiresInSeconds: 90 * day,
			})
			const forever = await harness.bootstrapKey(["traces:read"], "standard", { metadataJson: pinned })
			const longer = await harness.bootstrapKey(["logs:read"], "standard", {
				metadataJson: pinned,
				expiresInSeconds: 120 * day,
			})
			const shorter = await harness.bootstrapKey(["metrics:read"], "standard", {
				metadataJson: pinned,
				expiresInSeconds: 30 * day,
			})
			const { encodePublicId } = await import("@maple/domain/http/v2")
			const roll = (id: string) =>
				harness.request("POST", `/v2/api_keys/${encodePublicId("key", id)}/roll`, {
					token: engineer.secret,
				})

			for (const key of [forever, longer]) {
				const refused = await roll(key.id)
				expect(refused.status).toBe(403)
				expect(refused.body.error.code).toBe("insufficient_permissions")
				// Refused before anything was written: the key still authenticates.
				expect(Option.isSome(await harness.resolveKey(key.secret))).toBe(true)
			}
			expect((await roll(shorter.id)).status).toBe(200)
			await harness.dispose()
		}
	})

	it("mints and rolls nothing for the key of a migration's agent", async () => {
		const harness = makeHarness()
		const agent = await harness.bootstrapKey()
		const other = await harness.bootstrapKey()
		await harness.giveToMigration(agent.id)

		const minted = await harness.request("POST", "/v2/api_keys", {
			token: agent.secret,
			body: { name: "outlives-the-migration" },
		})
		expect(minted.status).toBe(403)
		expect(minted.body.error.message).toContain("ends with the migration")

		const { body: keys } = await harness.request("GET", "/v2/api_keys", { token: agent.secret })
		expect(keys.data).toHaveLength(2)
		const statuses = await Promise.all(
			Arr.map(keys.data as ReadonlyArray<{ id: string }>, async ({ id }) => {
				const rolled = await harness.request("POST", `/v2/api_keys/${id}/roll`, {
					token: agent.secret,
				})
				return rolled.status
			}),
		)
		expect(statuses).toEqual([403, 403])
		expect((await harness.request("GET", "/v2/api_keys", { token: other.secret })).status).toBe(200)
		await harness.dispose()
	})

	it("keeps the successor of a migration's key a migration's key", async () => {
		const harness = makeHarness()
		const agent = await harness.bootstrapKey()
		await harness.giveToMigration(agent.id)
		const { body: keys } = await harness.request("GET", "/v2/api_keys", { token: agent.secret })
		const other = await harness.bootstrapKey()
		const rolled = await harness.request("POST", `/v2/api_keys/${keys.data[0].id}/roll`, {
			token: other.secret,
		})
		expect(rolled.status).toBe(200)
		const minted = await harness.request("POST", "/v2/api_keys", {
			token: rolled.body.secret,
			body: { name: "outlives-the-migration" },
		})
		expect(minted.status).toBe(403)
		expect(minted.body.error.message).toContain("ends with the migration")
		await harness.dispose()
	})

	it("keeps a key minted with an admin's expiring key inside its lifetime and pinned to its roles", async () => {
		{
			const harness = makeHarness()
			const day = 86_400
			const admin = await harness.bootstrapKey(undefined, "standard", {
				metadataJson: { source: "maple_cli", roles: ["org:admin"], deviceName: "laptop" },
				expiresInSeconds: 90 * day,
			})
			const create = (expiresInSeconds?: number) =>
				harness.request("POST", "/v2/api_keys", {
					token: admin.secret,
					body: {
						name: "service",
						...Option.match(Option.fromUndefinedOr(expiresInSeconds), {
							onNone: () => undefined,
							onSome: (expiresInSeconds) => ({ expires_in_seconds: expiresInSeconds }),
						}),
					},
				})

			for (const lifetime of [undefined, 91 * day]) {
				const refused = await create(lifetime)
				expect(refused.status).toBe(403)
				expect(refused.body.error.code).toBe("insufficient_permissions")
			}
			const within = await create(30 * day)
			expect(within.status).toBe(200)
			const resolved = await harness.resolveKey(within.body.secret)
			expect(Option.map(resolved, (key) => key.roles)).toEqual(Option.some(["org:admin"]))
			await harness.dispose()
		}
		{
			// pins the caller's roles on a key minted by a non-expiring API key
			const harness = makeHarness()
			const admin = await harness.bootstrapKey(undefined, "standard", {
				metadataJson: { source: "maple_api_key", roles: ["org:admin"] },
			})
			const created = await harness.request("POST", "/v2/api_keys", {
				token: admin.secret,
				body: { name: "service" },
			})
			expect(created.status).toBe(200)
			expect(created.body.expires_at).toBeNull()
			const resolved = await harness.resolveKey(created.body.secret)
			expect(Option.map(resolved, (key) => key.roles)).toEqual(Option.some(["org:admin"]))
			await harness.dispose()
		}
		{
			// lets a signed-in admin session mint an unpinned key that never expires
			const harness = makeHarness()
			const session = await harness.bootstrapSession()
			const created = await harness.request("POST", "/v2/api_keys", {
				token: session,
				body: { name: "service" },
			})
			expect(created.status).toBe(200)
			expect(created.body.expires_at).toBeNull()
			const resolved = await harness.resolveKey(created.body.secret)
			expect(Option.map(resolved, (key) => key.roles)).toEqual(Option.some(null))
			await harness.dispose()
		}
		{
			// refuses an admin's API key a roll of an unpinned key
			const harness = makeHarness()
			const admin = await harness.bootstrapKey(undefined, "standard", {
				metadataJson: { source: "maple_api_key", roles: ["org:admin"] },
			})
			const unpinned = await harness.bootstrapKey(["traces:read"], "standard")
			const { encodePublicId } = await import("@maple/domain/http/v2")
			const refused = await harness.request(
				"POST",
				`/v2/api_keys/${encodePublicId("key", unpinned.id)}/roll`,
				{ token: admin.secret },
			)
			expect(refused.status).toBe(403)
			expect(refused.body.error.code).toBe("insufficient_permissions")
			expect(Option.isSome(await harness.resolveKey(unpinned.secret))).toBe(true)
			await harness.dispose()
		}
		{
			// refuses an engineer's roll of their own key that carries more than their role
			const harness = makeHarness()
			const engineer = await harness.bootstrapKey(undefined, "standard", {
				metadataJson: { source: "maple_cli", roles: ["org:engineer"], deviceName: "laptop" },
			})
			// Made with no pinned roles, the way an admin's key is: it resolves as `root`.
			const unpinned = await harness.bootstrapKey(["traces:read"], "standard")
			const { encodePublicId } = await import("@maple/domain/http/v2")
			const refused = await harness.request(
				"POST",
				`/v2/api_keys/${encodePublicId("key", unpinned.id)}/roll`,
				{
					token: engineer.secret,
				},
			)
			expect(refused.status).toBe(403)
			expect(refused.body.error.message).toBe(
				"Only org admins can roll a key with more access than your role has.",
			)
			expect(Option.isSome(await harness.resolveKey(unpinned.secret))).toBe(true)
			await harness.dispose()
		}
		{
			// lets a member revoke their own MCP key but not anyone else's key
			const harness = makeHarness()
			const member = await harness.bootstrapMemberKey()

			const own = await harness.request("POST", "/v2/api_keys", {
				token: member.secret,
				body: { name: "my editor", kind: "mcp" },
			})
			expect(own.status).toBe(200)

			const revoked = await harness.request("DELETE", `/v2/api_keys/${own.body.id}`, {
				token: member.secret,
			})
			expect(revoked.status).toBe(200)
			expect(revoked.body.revoked).toBe(true)

			const other = Schema.decodeSync(UserId)("user_other")
			const foreign = await harness.bootstrapKey(undefined, "mcp", { userId: other })
			const { encodePublicId } = await import("@maple/domain/http/v2")
			const denied = await harness.request(
				"DELETE",
				`/v2/api_keys/${encodePublicId("key", foreign.id)}`,
				{
					token: member.secret,
				},
			)
			expect(denied.status).toBe(403)
			expect(denied.body.error.code).toBe("insufficient_permissions")
			await harness.dispose()
		}
	})

	it("lets a member revoke a device key their phone minted, and only an admin anyone else's", async () => {
		{
			const harness = makeHarness()
			const { encodePublicId } = await import("@maple/domain/http/v2")
			const member = await harness.bootstrapMemberKey()
			const own = await harness.bootstrapDeviceKey(harness.USER, "installation-own")
			const other = Schema.decodeSync(UserId)("user_other")
			const foreign = await harness.bootstrapDeviceKey(other, "installation-foreign")

			const revoked = await harness.request("DELETE", `/v2/api_keys/${encodePublicId("key", own.id)}`, {
				token: member.secret,
			})
			expect(revoked.status).toBe(200)
			expect(revoked.body.revoked).toBe(true)
			expect(Option.isNone(await harness.resolveKey(own.secret))).toBe(true)

			const denied = await harness.request(
				"DELETE",
				`/v2/api_keys/${encodePublicId("key", foreign.id)}`,
				{
					token: member.secret,
				},
			)
			expect(denied.status).toBe(403)
			expect(denied.body.error.code).toBe("insufficient_permissions")

			const admin = await harness.bootstrapKey()
			const byAdmin = await harness.request(
				"DELETE",
				`/v2/api_keys/${encodePublicId("key", foreign.id)}`,
				{
					token: admin.secret,
				},
			)
			expect(byAdmin.status).toBe(200)
			expect(byAdmin.body.revoked).toBe(true)
			await harness.dispose()
		}
		{
			// refuses a roll by a non-admin member and leaves the key live
			const harness = makeHarness()
			const member = await harness.bootstrapMemberKey()
			const target = await harness.bootstrapKey(["telemetry:read"])
			const { encodePublicId } = await import("@maple/domain/http/v2")

			const denied = await harness.request(
				"POST",
				`/v2/api_keys/${encodePublicId("key", target.id)}/roll`,
				{
					token: member.secret,
				},
			)
			expect(denied.status).toBe(403)
			expect(denied.body.error.code).toBe("insufficient_permissions")
			expect(Option.isSome(await harness.resolveKey(target.secret))).toBe(true)
			expect(await harness.auditEntries("api_key.rolled")).toEqual([])
			await harness.dispose()
		}
		{
			// records exactly one audit entry for an admin roll
			const harness = makeHarness()
			const root = await harness.bootstrapKey()
			const target = await harness.bootstrapKey(["telemetry:read"])
			const { encodePublicId } = await import("@maple/domain/http/v2")

			const rolled = await harness.request(
				"POST",
				`/v2/api_keys/${encodePublicId("key", target.id)}/roll`,
				{
					token: root.secret,
				},
			)
			expect(rolled.status).toBe(200)

			const entries = await harness.auditEntries("api_key.rolled")
			expect(Arr.map(entries, (entry) => [entry.resourceId, entry.apiKeyId, entry.outcome])).toEqual([
				[rolled.body.id, root.id, "allowed"],
			])
			await harness.dispose()
		}
		{
			// records who revoked which key in the audit log
			const harness = makeHarness()
			const root = await harness.bootstrapKey()
			const created = await harness.request("POST", "/v2/api_keys", {
				token: root.secret,
				body: { name: "to-revoke" },
			})
			expect(created.status).toBe(200)

			const revoked = await harness.request("DELETE", `/v2/api_keys/${created.body.id}`, {
				token: root.secret,
			})
			expect(revoked.status).toBe(200)

			const entries = await harness.auditEntries("api_key.revoked")
			expect(Arr.map(entries, (entry) => [entry.resourceId, entry.apiKeyId, entry.outcome])).toEqual([
				[created.body.id, root.id, "allowed"],
			])
			await harness.dispose()
		}
		{
			// returns envelope errors for malformed and unknown IDs
			const harness = makeHarness()
			const root = await harness.bootstrapKey()

			const malformed = await harness.request("GET", "/v2/api_keys/not-a-public-id", {
				token: root.secret,
			})
			expect(malformed.status).toBe(400)
			expect(malformed.body.error.type).toBe("invalid_request_error")
			expect(malformed.body.error.param).toBe("id")
			expect(malformed.body.error.code).toBe("parameter_invalid")
			expect(malformed.body.error._tag).toBe("@maple/http/v2/InvalidRequestError")

			// valid key_ encoding of a UUID that doesn't exist
			const { encodePublicId } = await import("@maple/domain/http/v2")
			const ghost = encodePublicId("key", "0f8fad5b-d9cb-469f-a165-70867728950e")
			const missing = await harness.request("GET", `/v2/api_keys/${ghost}`, { token: root.secret })
			expect(missing.status).toBe(404)
			expect(missing.body.error.type).toBe("not_found_error")
			expect(missing.body.error.code).toBe("api_key_not_found")
			await harness.dispose()
		}
	})

	it("refuses to create a device credential by name", async () => {
		{
			const harness = makeHarness()
			const root = await harness.bootstrapKey()

			const { status, body } = await harness.request("POST", "/v2/api_keys", {
				token: root.secret,
				body: { name: "Home Screen widgets", kind: "device" },
			})
			expect(status).toBe(400)
			expect(body.error.type).toBe("invalid_request_error")
			await harness.dispose()
		}
		{
			// rejects invalid scope strings on create with a 400 envelope
			const harness = makeHarness()
			const root = await harness.bootstrapKey()

			const { status, body } = await harness.request("POST", "/v2/api_keys", {
				token: root.secret,
				body: { name: "bad", scopes: ["dashboards:admin"] },
			})
			expect(status).toBe(400)
			expect(body.error.type).toBe("invalid_request_error")
			await harness.dispose()
		}
		{
			// paginates with limit + cursor
			const harness = makeHarness()
			const root = await harness.bootstrapKey()
			await harness.bootstrapKey(["api_keys:read"])
			await harness.bootstrapKey(["api_keys:read"])

			const first = await harness.request("GET", "/v2/api_keys?limit=2", { token: root.secret })
			expect(first.status).toBe(200)
			expect(first.body.data).toHaveLength(2)
			expect(first.body.has_more).toBe(true)

			const second = await harness.request(
				"GET",
				`/v2/api_keys?limit=2&cursor=${encodeURIComponent(first.body.next_cursor)}`,
				{ token: root.secret },
			)
			expect(second.status).toBe(200)
			expect(second.body.data).toHaveLength(1)
			expect(second.body.has_more).toBe(false)
			await harness.dispose()
		}
		{
			// hides device and MCP OAuth keys from GET /v2/api_keys/:id
			const harness = makeHarness()
			const { encodePublicId } = await import("@maple/domain/http/v2")
			const root = await harness.bootstrapKey()
			const device = await harness.bootstrapDeviceKey(harness.USER, "install-hidden-http")
			const mcpOAuth = await harness.bootstrapKey(["mcp:tools"], "mcp", {
				metadataJson: {
					source: "maple_mcp_oauth",
					roles: ["org:member"],
					clientId: "client_1",
					resource: "https://api.example.com/mcp",
				},
			})

			const deviceGet = await harness.request(
				"GET",
				`/v2/api_keys/${encodePublicId("key", device.id)}`,
				{
					token: root.secret,
				},
			)
			expect(deviceGet.status).toBe(404)
			expect(deviceGet.body.error.code).toBe("api_key_not_found")

			const oauthGet = await harness.request(
				"GET",
				`/v2/api_keys/${encodePublicId("key", mcpOAuth.id)}`,
				{
					token: root.secret,
				},
			)
			expect(oauthGet.status).toBe(404)
			expect(oauthGet.body.error.code).toBe("api_key_not_found")
			await harness.dispose()
		}
		{
			// lets key-creating custom roles without telemetry:read list and retrieve keys
			const harness = makeHarness()
			const { encodePublicId } = await import("@maple/domain/http/v2")
			const target = await harness.bootstrapKey()
			const targetPath = `/v2/api_keys/${encodePublicId("key", target.id)}`

			const customKey = (permissions: ReadonlyArray<Policy.Permission>) =>
				harness.bootstrapKey(undefined, "standard", {
					metadataJson: {
						source: "maple_cli",
						roles: [Policy.CUSTOM_ROLE_CLERK_KEY],
						permissions: [...Policy.encodePermissions(permissions)],
						deviceName: "laptop",
					},
				})

			// `api_keys:manage` has `customRoles: false`, so only these two key-creation permissions
			// can be held by a custom role without `telemetry:read`.
			for (const allowedPerms of [["api_keys:create_mcp"], ["api_keys:create_restricted"]] as const) {
				const caller = await customKey(allowedPerms)
				expect((await harness.request("GET", "/v2/api_keys", { token: caller.secret })).status).toBe(
					200,
				)
				expect((await harness.request("GET", targetPath, { token: caller.secret })).status).toBe(200)
			}

			const billingOnly = await customKey(["billing:manage"])
			const deniedList = await harness.request("GET", "/v2/api_keys", { token: billingOnly.secret })
			expect(deniedList.status).toBe(403)
			expect(deniedList.body.error.code).toBe("insufficient_permissions")

			const deniedGet = await harness.request("GET", targetPath, { token: billingOnly.secret })
			expect(deniedGet.status).toBe(403)
			expect(deniedGet.body.error.code).toBe("insufficient_permissions")
			await harness.dispose()
		}
	})

	it("refuses create and roll when the calling key was revoked or expired after auth", async () => {
		let simulate: "none" | "revoked" | "expired" = "none"
		let callerId: string | undefined
		const harness = makeHarness(undefined, {
			decorateApiKeys: (service) => ({
				...service,
				get: (orgId, keyId) =>
					Effect.map(service.get(orgId, keyId), (row) => {
						if (keyId !== callerId || simulate === "none") return row
						return simulate === "revoked"
							? new ApiKeyResponse({
									...row,
									revoked: true,
									revokedAt: DateTime.nowUnsafe().epochMilliseconds,
								})
							: new ApiKeyResponse({
									...row,
									expiresAt: DateTime.nowUnsafe().epochMilliseconds - 1000,
								})
					}),
			}),
		})
		const { encodePublicId } = await import("@maple/domain/http/v2")
		const caller = await harness.bootstrapKey()
		callerId = caller.id
		const target = await harness.bootstrapKey(["traces:read"])
		const rollPath = `/v2/api_keys/${encodePublicId("key", target.id)}/roll`

		for (const mode of ["revoked", "expired"] as const) {
			simulate = mode
			const createRes = await harness.request("POST", "/v2/api_keys", {
				token: caller.secret,
				body: { name: `should-fail-${mode}` },
			})
			expect(createRes.status).toBe(403)
			expect(createRes.body.error.code).toBe("insufficient_permissions")
			expect(createRes.body.error.message).toBe("The calling API key is no longer valid.")

			const rollRes = await harness.request("POST", rollPath, { token: caller.secret })
			expect(rollRes.status).toBe(403)
			expect(rollRes.body.error.code).toBe("insufficient_permissions")
		}
		await harness.dispose()
	})
})
