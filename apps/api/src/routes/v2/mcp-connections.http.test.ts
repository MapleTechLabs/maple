import { floor } from "@maple/math"
import { afterEach, describe, expect, it } from "@effect/vitest"
import { createSign, generateKeyPairSync } from "node:crypto"
import { DateTime, ConfigProvider, Context, Effect, Layer, ManagedRuntime, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { OrgId, UserId } from "@maple/domain/http"
import { MapleApiV2 } from "@maple/domain/http/v2"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { Env } from "@maple/backend/platform/Env"
import { ApiAuthorizationV2Live } from "@maple/backend/services/auth/ApiAuthorizationV2Live"
import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend/services/org/ApiKeysService"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend/services/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend/services/dashboards/SharedDashboardService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import { ApiV2RateLimiterAllowAllLayer, OrgMembersServiceStubLayer } from "./v2-test-support"
import { McpConnectionsService } from "@maple/backend/services/auth/McpConnectionsService"
import { HttpV2McpConnectionsLive } from "./mcp-connections.http"
import { HttpV2AuditLogLive } from "./audit-log.http"

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const ORG = Schema.decodeSync(OrgId)("org_mcp_connections")
const ME = Schema.decodeSync(UserId)("user_member")
const OTHER = Schema.decodeSync(UserId)("user_other")
const MY_FAMILY = "11111111-1111-4111-8111-111111111111"
const OTHER_FAMILY = "22222222-2222-4222-8222-222222222222"

const clerkKeys = generateKeyPairSync("rsa", { modulusLength: 2048 })
const jwtKey = clerkKeys.publicKey.export({ type: "spki", format: "pem" }).toString()
const publishableKey = `pk_live_${Buffer.from("clerk.maple.test$").toString("base64")}`
const base64UrlJson = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")

const sessionToken = (userId: UserId, role: "admin" | "member") => {
	const now = floor(DateTime.nowUnsafe().epochMilliseconds / 1000)
	const header = base64UrlJson({ alg: "RS256", typ: "JWT", kid: "ins_test", cat: "cl_B7d4PD111AAA" })
	const payload = base64UrlJson({
		sub: userId,
		sid: `sess_${userId}`,
		iss: "https://clerk.maple.test",
		iat: now - 5,
		nbf: now - 5,
		exp: now + 300,
		v: 2,
		o: { id: ORG, rol: role, slg: "mcp" },
	})
	const data = `${header}.${payload}`
	return `${data}.${createSign("RSA-SHA256").update(data).sign(clerkKeys.privateKey).toString("base64url")}`
}

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			TINYBIRD_SIGNING_KEY: "test-signing-key",
			TINYBIRD_WORKSPACE_ID: "test-workspace",
			MAPLE_AUTH_MODE: "clerk",
			CLERK_SECRET_KEY: "sk_live_mcp_test",
			CLERK_PUBLISHABLE_KEY: publishableKey,
			CLERK_JWT_KEY: jwtKey,
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

const seedConnection = (db: TestDb, familyId: string, user: UserId, clientName: string) =>
	Effect.promise(async () => {
		await db.pglite.query(
			`insert into mcp_oauth_clients (client_id, client_name, redirect_uris, created_at)
			 values ($1, $2, '[]'::jsonb, now())`,
			[`client_${familyId}`, clientName],
		)
		await db.pglite.query(
			`insert into mcp_oauth_refresh_tokens
			 (id, token_hash, family_id, client_id, resource, scopes, org_id, user_id, roles, user_email,
			  access_key_id, created_at, expires_at, family_expires_at)
			 values ($1, $1, $2, $3, 'https://maple.test/mcp', '["mcp:tools"]'::jsonb, $4, $5,
			  '["org:member"]'::jsonb, $6, gen_random_uuid(), now(), now() + interval '30 days',
			  now() + interval '90 days')`,
			[`rt_${familyId}`, familyId, `client_${familyId}`, ORG, user, `${user}@acme.dev`],
		)
	})

const makeHarness = () => {
	const testDb = createTestDb(createdDbs)
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		DashboardPersistenceService.layer,
		SharedDashboardService.layer,
	).pipe(Layer.provideMerge(Layer.mergeAll(Env.layer.pipe(Layer.provide(testConfig())), testDb.layer)))
	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(MapleApiV2.groups.mcpConnections, MapleApiV2.groups.auditLog),
	).pipe(
		Layer.provide(
			Layer.mergeAll(
				HttpV2McpConnectionsLive.pipe(Layer.provide(McpConnectionsService.layer)),
				HttpV2AuditLogLive.pipe(Layer.provide(OrgMembersServiceStubLayer)),
			),
		),
		Layer.provide(V2TransportErrorBoundaryLive),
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

	const request = async (method: string, path: string, token: string) => {
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method,
				headers: { authorization: `Bearer ${token}` },
			}),
			Context.empty(),
		)
		const text = await response.text()
		return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) }
	}
	/** No metadata resolves as an org admin; CLI key metadata pins the member role. */
	const key = (role: "admin" | "member") =>
		runtime.runPromise(
			Effect.gen(function* () {
				const apiKeys = yield* ApiKeysService
				return yield* apiKeys.create(ORG, ME, {
					name: role,
					...(role === "member"
						? {
								metadataJson: {
									source: "maple_cli",
									roles: ["org:member"],
									deviceName: "laptop",
								},
							}
						: undefined),
				})
			}),
		)
	const seed = async () => {
		await Effect.runPromise(seedConnection(testDb, MY_FAMILY, ME, "Claude Code"))
		await Effect.runPromise(seedConnection(testDb, OTHER_FAMILY, OTHER, "Cursor"))
	}
	return { request, key, seed, dispose: () => Promise.all([dispose(), runtime.dispose()]) }
}

describe("v2 mcp connections", () => {
	it("lists all connections for an admin and only their own for a signed-in member", async () => {
		const harness = makeHarness()
		try {
			await harness.seed()
			const admin = await harness.key("admin")
			const memberSession = sessionToken(ME, "member")

			const all = await harness.request("GET", "/v2/mcp_connections", admin.secret)
			expect(all.status).toBe(200)
			expect(all.body.data.map((c: { client_name: string }) => c.client_name).sort()).toEqual([
				"Claude Code",
				"Cursor",
			])
			const mine = await harness.request("GET", "/v2/mcp_connections", memberSession)
			expect(mine.status).toBe(200)
			expect(mine.body.data).toHaveLength(1)
			expect(mine.body.data[0]).toMatchObject({
				object: "mcp_connection",
				client_name: "Claude Code",
				user_id: ME,
				user_email: "user_member@acme.dev",
				scopes: ["mcp:tools"],
			})
			expect(mine.body.data[0].id).toMatch(/^mcpc_/)
		} finally {
			await harness.dispose()
		}
	})

	it("lets a signed-in member revoke only their own connection and audits it", async () => {
		const harness = makeHarness()
		try {
			await harness.seed()
			const admin = await harness.key("admin")
			const memberSession = sessionToken(ME, "member")
			const all = await harness.request("GET", "/v2/mcp_connections", admin.secret)
			const idOf = (name: string) =>
				all.body.data.find((c: { client_name: string }) => c.client_name === name).id

			const denied = await harness.request(
				"DELETE",
				`/v2/mcp_connections/${idOf("Cursor")}`,
				memberSession,
			)
			expect(denied.status).toBe(404)
			const revoked = await harness.request(
				"DELETE",
				`/v2/mcp_connections/${idOf("Claude Code")}`,
				memberSession,
			)
			expect(revoked.status).toBe(200)
			expect(revoked.body.client_name).toBe("Claude Code")

			const after = await harness.request("GET", "/v2/mcp_connections", admin.secret)
			expect(after.body.data.map((c: { client_name: string }) => c.client_name)).toEqual(["Cursor"])
			const audit = await harness.request(
				"GET",
				"/v2/audit_log?action=mcp_connection.revoked",
				admin.secret,
			)
			expect(audit.body.data).toHaveLength(1)
			expect(audit.body.data[0].resource_id).toBe(idOf("Claude Code"))
		} finally {
			await harness.dispose()
		}
	})

	it("refuses a non-admin API key on personal MCP connections", async () => {
		const harness = makeHarness()
		try {
			await harness.seed()
			const admin = await harness.key("admin")
			const memberKey = await harness.key("member")
			const all = await harness.request("GET", "/v2/mcp_connections", admin.secret)
			const mine = all.body.data.find((c: { client_name: string }) => c.client_name === "Claude Code")

			const listRes = await harness.request("GET", "/v2/mcp_connections", memberKey.secret)
			expect(listRes.status).toBe(403)
			expect(listRes.body.error._tag).toBe("@maple/http/v2/InsufficientPermissionsError")

			const revokeRes = await harness.request(
				"DELETE",
				`/v2/mcp_connections/${mine.id}`,
				memberKey.secret,
			)
			expect(revokeRes.status).toBe(403)
			expect(revokeRes.body.error._tag).toBe("@maple/http/v2/InsufficientPermissionsError")
		} finally {
			await harness.dispose()
		}
	})
})
