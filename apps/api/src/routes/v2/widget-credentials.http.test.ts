import { afterEach, describe, expect, it } from "@effect/vitest"
import { OrgId, UserId } from "@maple/domain/http"
import { MapleApiV2 } from "@maple/domain/http/v2"
import { ConfigProvider, Context, Effect, Layer, ManagedRuntime, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { Env } from "@maple/backend/platform/Env"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { ApiAuthorizationV2Live } from "@maple/backend/services/auth/ApiAuthorizationV2Live"
import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend/services/org/ApiKeysService"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend/services/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend/services/dashboards/SharedDashboardService"
import { LiveActivitiesService } from "@maple/backend/services/push/LiveActivitiesService"
import { MobileDevicesService } from "@maple/backend/services/push/MobileDevicesService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import {
	ApiV2RateLimiterAllowAllLayer,
	WarehouseServiceStubLayer,
	Phase1ResourceStubsLayer,
	TelemetryServiceStubsLayer,
	MobilePushServiceUnusedLayer,
} from "./v2-test-support"
import { TelemetryReadService } from "@maple/backend/services/warehouse/TelemetryReadService"
import { AgentFeedbackService } from "@maple/backend/services/feedback/AgentFeedbackService"
import { HttpV2WidgetCredentialsLive } from "./widget-credentials.http"
import { HttpV2WidgetSummaryLive } from "./widget-summary.http"
import { HttpV2ServicesLive } from "./telemetry.http"
import { HttpV2ErrorIssuesLive } from "./error-issues.http"
import { HttpV2ApiKeysLive } from "./api-keys.http"
import { HttpV2MobileDevicesLive } from "./mobile-devices.http"
import { HttpV2AgentFeedbackLive } from "./agent-feedback.http"

/**
 * `/v2/widget_credentials` over an embedded PGlite. The assertions here are
 * mostly about what the credential *cannot* do — that is the whole reason it
 * exists as a distinct kind rather than a `standard` key with narrow scopes.
 */

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const ORG = Schema.decodeSync(OrgId)("org_widget_cred")
const USER = Schema.decodeSync(UserId)("user_widget_cred")
const OTHER_USER = Schema.decodeSync(UserId)("user_widget_other")
const INSTALLATION = "F9E1B4C0-8F2A-4C6D-9E1B-4C08F2A4C6D9"
const OTHER_INSTALLATION = "A1B2C3D4-8F2A-4C6D-9E1B-4C08F2A4C6D9"

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3492",
			MCP_PORT: "3493",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: ORG,
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

const makeHarness = () => {
	const testDb = createTestDb(createdDbs)
	const envLive = Env.layer.pipe(Layer.provide(testConfig()))
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		DashboardPersistenceService.layer,
		SharedDashboardService.layer,
		MobileDevicesService.layer,
		LiveActivitiesService.layer,
	).pipe(Layer.provideMerge(Layer.mergeAll(envLive, testDb.layer)))

	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(
			MapleApiV2.groups.widgetCredentials,
			MapleApiV2.groups.widgetSummary,
			MapleApiV2.groups.services,
			MapleApiV2.groups.errorIssues,
			MapleApiV2.groups.apiKeys,
			MapleApiV2.groups.mobileDevices,
			MapleApiV2.groups.agentFeedback,
		),
	).pipe(
		Layer.provide(
			Layer.mergeAll(
				HttpV2WidgetCredentialsLive,
				// The groups a widget key must be refused by, beside the one it may read.
				Layer.mergeAll(HttpV2WidgetSummaryLive, HttpV2ServicesLive).pipe(
					Layer.provide(Layer.effect(TelemetryReadService, TelemetryReadService.make)),
				),
				HttpV2ErrorIssuesLive,
				HttpV2ApiKeysLive,
				HttpV2MobileDevicesLive.pipe(Layer.provide(MobilePushServiceUnusedLayer)),
				HttpV2AgentFeedbackLive.pipe(Layer.provide(AgentFeedbackService.layer)),
			),
		),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provide(WarehouseServiceStubLayer),
		Layer.provide(Phase1ResourceStubsLayer),
		Layer.provide(TelemetryServiceStubsLayer),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provideMerge(AuditLogService.layerMemory),
		Layer.provideMerge(ApiV2RateLimiterAllowAllLayer),
		Layer.provideMerge(servicesLive),
	)
	const { handler, dispose: disposeHandler } = HttpRouter.toWebHandler(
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

	const bootstrapSession = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const auth = yield* AuthService
				return (yield* auth.loginSelfHosted("test-root-password")).token
			}),
		)

	const bootstrapKey = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.create(ORG, USER, { name: "widget-cred-test" })
			}),
		)

	const mint = async (token: string, installation = INSTALLATION) =>
		request("PUT", `/v2/widget_credentials/${installation}`, token)

	return {
		request,
		runtime,
		bootstrapSession,
		bootstrapKey,
		mint,
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

describe("v2 widget credentials", () => {
	it("mints a credential the server bounded, not the caller", async () => {
		const harness = makeHarness()
		try {
			const session = await harness.bootstrapSession()
			const minted = await harness.mint(session)

			expect(minted.status).toBe(200)
			expect(minted.body.object).toBe("widget_credential")
			expect(minted.body.secret).toMatch(/^maple_ak_/)
			expect(minted.body.organization_id).toBe(ORG)
			// The caller asked for none of this.
			expect(minted.body.scopes).toEqual(["widget_summary:read"])
			// Two weeks, so a key lifted off a lost phone dies on its own.
			expect(Date.parse(minted.body.expires_at) - Date.parse(minted.body.created_at)).toBe(
				14 * 86_400_000,
			)
		} finally {
			await harness.dispose()
		}
	})

	it("refuses API keys on mint and revoke — only a signed-in human session may manage them", async () => {
		const harness = makeHarness()
		try {
			const apiKey = await harness.bootstrapKey()
			const mintAttempt = await harness.mint(apiKey.secret)
			expect(mintAttempt.status).toBe(403)
			expect(mintAttempt.body.error.code).toBe("session_required")

			const revokeAttempt = await harness.request(
				"DELETE",
				`/v2/widget_credentials/${INSTALLATION}`,
				apiKey.secret,
			)
			expect(revokeAttempt.status).toBe(403)
			expect(revokeAttempt.body.error.code).toBe("session_required")
		} finally {
			await harness.dispose()
		}
	})

	it("rejects minting with 409 when another member holds a live credential for the same installation", async () => {
		const harness = makeHarness()
		try {
			const otherCred = await harness.runtime.runPromise(
				Effect.gen(function* () {
					const service = yield* ApiKeysService
					return yield* service.replaceDeviceKey(ORG, OTHER_USER, {
						deviceId: INSTALLATION,
						name: "Home Screen widgets",
						scopes: ["widget_summary:read"],
						expiresInSeconds: 3600,
						pinned: { roles: [] },
					})
				}),
			)
			const session = await harness.bootstrapSession()
			const conflict = await harness.mint(session, INSTALLATION)
			expect(conflict.status).toBe(409)
			expect(conflict.body.error.code).toBe("device_installation_in_use")

			// Revoking as a different user leaves the other member's credential untouched.
			const revoke = await harness.request("DELETE", `/v2/widget_credentials/${INSTALLATION}`, session)
			expect(revoke.status).toBe(200)
			expect((await harness.request("GET", "/v2/widget_summary", otherCred.secret)).status).not.toBe(
				401,
			)
		} finally {
			await harness.dispose()
		}
	})

	it("is fenced to the widget summary and nothing else", async () => {
		const harness = makeHarness()
		try {
			const session = await harness.bootstrapSession()
			const minted = await harness.mint(session)

			const summary = await harness.request("GET", "/v2/widget_summary", minted.body.secret)
			expect(summary.status).not.toBe(401)
			expect(summary.status).not.toBe(403)

			// Everything the summary is composed from, and everything a credential
			// could otherwise be abused for. This is the property that keeps a
			// token on a phone from being an organization read key.
			for (const path of ["/v2/error_issues", "/v2/services", "/v2/mobile_devices", "/v2/api_keys"]) {
				const denied = await harness.request("GET", path, minted.body.secret)
				expect(denied.status).toBe(403)
			}
		} finally {
			await harness.dispose()
		}
	})

	it("does not inherit the scope exemption standard keys get for feedback", async () => {
		const harness = makeHarness()
		try {
			const session = await harness.bootstrapSession()
			const minted = await harness.mint(session)

			const listed = await harness.request("GET", "/v2/agent_feedback", minted.body.secret)
			expect(listed.status).toBe(403)
			const sent = await harness.request("POST", "/v2/agent_feedback", minted.body.secret)
			expect(sent.status).toBe(403)
		} finally {
			await harness.dispose()
		}
	})

	it("cannot renew itself — renewal always goes through a session", async () => {
		const harness = makeHarness()
		try {
			const session = await harness.bootstrapSession()
			const minted = await harness.mint(session)
			const renewed = await harness.mint(minted.body.secret)
			expect(renewed.status).toBe(403)
		} finally {
			await harness.dispose()
		}
	})

	it("replaces the installation's previous credential rather than adding one", async () => {
		const harness = makeHarness()
		try {
			const session = await harness.bootstrapSession()
			const first = await harness.mint(session)
			const second = await harness.mint(session)
			expect(second.body.secret).not.toBe(first.body.secret)

			// A phone that got a new key must not leave the old one live.
			expect((await harness.request("GET", "/v2/widget_summary", first.body.secret)).status).toBe(401)
			expect((await harness.request("GET", "/v2/widget_summary", second.body.secret)).status).not.toBe(
				401,
			)
		} finally {
			await harness.dispose()
		}
	})

	it("scopes the replacement to one installation", async () => {
		const harness = makeHarness()
		try {
			const session = await harness.bootstrapSession()
			const phone = await harness.mint(session, INSTALLATION)
			await harness.mint(session, OTHER_INSTALLATION)
			// A second device minting must not knock the first one's Home Screen out.
			expect((await harness.request("GET", "/v2/widget_summary", phone.body.secret)).status).not.toBe(
				401,
			)
		} finally {
			await harness.dispose()
		}
	})

	it("revokes on sign-out, idempotently", async () => {
		const harness = makeHarness()
		try {
			const session = await harness.bootstrapSession()
			const minted = await harness.mint(session)

			const revoked = await harness.request(
				"DELETE",
				`/v2/widget_credentials/${INSTALLATION}`,
				session,
			)
			expect(revoked.status).toBe(200)
			expect(revoked.body.deleted).toBe(true)
			// The Home Screen outlives the session; the credential must not.
			expect((await harness.request("GET", "/v2/widget_summary", minted.body.secret)).status).toBe(401)

			// Nothing to revoke is already the requested state.
			const again = await harness.request(
				"DELETE",
				`/v2/widget_credentials/${OTHER_INSTALLATION}`,
				session,
			)
			expect(again.status).toBe(200)
		} finally {
			await harness.dispose()
		}
	})

	it("keeps device credentials out of the organization's key list", async () => {
		const harness = makeHarness()
		try {
			const key = await harness.bootstrapKey()
			const session = await harness.bootstrapSession()
			await harness.mint(session)

			// A dozen rows nobody created by hand, in front of an admin looking for
			// the two they did, each of them one click from breaking a Home Screen.
			const keys = await harness.request("GET", "/v2/api_keys", key.secret)
			expect(keys.status).toBe(200)
			expect(keys.body.data.every((row: { kind: string }) => row.kind !== "device")).toBe(true)
			expect(keys.body.data.some((row: { name: string }) => row.name === "widget-cred-test")).toBe(true)
		} finally {
			await harness.dispose()
		}
	})
})
