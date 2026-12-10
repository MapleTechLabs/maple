import { afterEach, describe, expect, it } from "@effect/vitest"
import { ConfigProvider, Context, Effect, Layer, ManagedRuntime, Schema } from "effect"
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
import {
	SupportChannelService,
	type ActiveSupportChannel,
} from "@maple/backend/services/support/SupportChannelService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import { ApiV2RateLimiterAllowAllLayer } from "./v2-test-support"
import { HttpV2SupportChannelLive } from "./support-channel.http"

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const ORG = Schema.decodeSync(OrgId)("default")
const USER = Schema.decodeSync(UserId)("user_support_owner")

const activeChannel: ActiveSupportChannel = {
	status: "active",
	channelId: "C0123456789",
	channelName: "maple-acme",
	createdAtMs: 1_700_000_000_000,
}

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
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

const makeHarness = () => {
	const testDb = createTestDb(createdDbs)
	const invites: Array<string> = []
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		DashboardPersistenceService.layer,
		SharedDashboardService.layer,
	).pipe(Layer.provideMerge(Layer.mergeAll(Env.layer.pipe(Layer.provide(testConfig())), testDb.layer)))

	const supportLayer = Layer.succeed(SupportChannelService, {
		retrieve: () => Effect.succeed(activeChannel),
		ensureForCaller: (tenant) =>
			Effect.succeed({
				channel: activeChannel,
				email: `${tenant.userId}@acme.test`,
				created: false,
			}),
		sendInvite: (_channel, email) =>
			Effect.sync(() => {
				invites.push(email)
			}),
	})

	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(MapleApiV2.groups.supportChannel),
	).pipe(
		Layer.provide(HttpV2SupportChannelLive.pipe(Layer.provide(supportLayer))),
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

	const request = async (method: "GET" | "POST", path: string, token: string) => {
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

	const session = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const auth = yield* AuthService
				return (yield* auth.loginSelfHosted("test-root-password")).token
			}),
		)

	const apiKey = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const keys = yield* ApiKeysService
				return yield* keys.create(ORG, USER, { name: "support-key" })
			}),
		)

	return {
		request,
		session,
		apiKey,
		invites,
		dispose: async () => {
			await dispose()
			await runtime.dispose()
		},
	}
}

describe("v2 support channel", () => {
	it("invites a signed-in person and refuses an org API key from sending an invite", async () => {
		const harness = makeHarness()
		try {
			const session = await harness.session()
			const key = await harness.apiKey()

			// Reading org channel state works for API keys.
			const readByKey = await harness.request("GET", "/v2/support/slack_channel", key.secret)
			expect(readByKey.status).toBe(200)
			expect(readByKey.body.channel_name).toBe("maple-acme")

			// Inviting sends a Slack Connect invite to tenant.userId's email, so API keys are refused.
			const inviteByKey = await harness.request(
				"POST",
				"/v2/support/slack_channel/invite",
				key.secret,
			)
			expect(inviteByKey.status).toBe(403)
			expect(inviteByKey.body.error._tag).toBe("@maple/http/v2/InsufficientPermissionsError")
			expect(harness.invites).toEqual([])

			// A signed-in dashboard session succeeds.
			const inviteByPerson = await harness.request(
				"POST",
				"/v2/support/slack_channel/invite",
				session,
			)
			expect(inviteByPerson.status).toBe(200)
			expect(inviteByPerson.body.invited_email).toContain("@acme.test")
			expect(harness.invites).toHaveLength(1)
		} finally {
			await harness.dispose()
		}
	})
})
