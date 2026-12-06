import { afterEach, describe, expect, it } from "@effect/vitest"
import { ConfigProvider, Context, Effect, Layer, ManagedRuntime, Schema, Array as Arr } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { OrgId, UserId } from "@maple/domain/http"
import { MapleApiV2, encodePublicId } from "@maple/domain/http/v2"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { Env } from "@maple/backend/platform/Env"
import { ApiAuthorizationV2Live } from "@maple/backend/services/auth/ApiAuthorizationV2Live"
import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend/services/org/ApiKeysService"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend/services/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend/services/dashboards/SharedDashboardService"
import { LiveActivitiesService } from "@maple/backend/services/push/LiveActivitiesService"
import { MobileDevicesService } from "@maple/backend/services/push/MobileDevicesService"
import { MobilePushService, type MemberPageSummary } from "@maple/backend/services/push/MobilePushService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import { ApiV2RateLimiterAllowAllLayer } from "./v2-test-support"
import { HttpV2MobileDevicesLive } from "./mobile-devices.http"

/**
 * `/v2/mobile_devices` over an embedded PGlite: register is an idempotent
 * upsert keyed on the token, preferences merge, list is scoped to the caller,
 * and unregister removes the row.
 */

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const ORG = Schema.decodeSync(OrgId)("org_mobile_e2e")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_mobile_other")
const USER = Schema.decodeSync(UserId)("user_mobile_e2e")
const OTHER_USER = Schema.decodeSync(UserId)("user_mobile_other")
const TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90"
/** ActivityKit's two extra tokens: one starts an activity, one updates it. */
const START_TOKEN = "b1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90"
const ACTIVITY_TOKEN = "c1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90"

const nothingSent: MemberPageSummary = { sent: 0, failed: 0, unregistered: 0, skipped: 0, configured: true }

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3488",
			MCP_PORT: "3489",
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

/** What the push service is asked for a test page, and what it answers. */
interface TestPages {
	readonly asked: Array<string>
	answer: MemberPageSummary
}

const makeHarness = (testPages: TestPages = { asked: [], answer: nothingSent }) => {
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

	const routes = HttpApiBuilder.layer(HttpApi.make("MapleApiV2").add(MapleApiV2.groups.mobileDevices)).pipe(
		Layer.provide(HttpV2MobileDevicesLive),
		Layer.provide(
			Layer.succeed(MobilePushService, {
				notifyIncident: () => Effect.die("unused"),
				notifyIncidentDigest: () => Effect.die("unused"),
				pageMember: () => Effect.die("unused"),
				refreshWidgets: () => Effect.die("unused"),
				testPage: (orgId, userId) =>
					Effect.sync(() => {
						testPages.asked.push(`${orgId}:${userId}`)
						return testPages.answer
					}),
			}),
		),
		Layer.provide(V2TransportErrorBoundaryLive),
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

	const request = async (method: string, path: string, token: string, body?: unknown) => {
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					...(body !== undefined ? { "content-type": "application/json" } : undefined),
				},
				...(body === undefined ? undefined : { body: JSON.stringify(body) }),
			}),
			Context.empty(),
		)
		const text = await response.text()
		return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) }
	}

	const bootstrapKey = (
		scopes?: ReadonlyArray<string>,
		roles?: ReadonlyArray<string>,
		userId: UserId = USER,
	) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.create(ORG, userId, {
					name: "mobile-test",
					...(scopes === undefined ? undefined : { scopes }),
					...(roles === undefined
						? undefined
						: { metadataJson: { source: "maple_cli", roles, deviceName: "laptop" } }),
				})
			}),
		)

	return {
		request,
		bootstrapKey,
		runtime,
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

describe("v2 mobile devices", () => {
	it("sends the caller a test page and says what came of it", async () => {
		const testPages: TestPages = {
			asked: [],
			answer: { sent: 1, failed: 0, unregistered: 1, skipped: 0, configured: true },
		}
		const harness = makeHarness(testPages)
		try {
			const key = await harness.bootstrapKey(["mobile_devices:write"])
			const sent = await harness.request("POST", "/v2/mobile_devices/test_page", key.secret)
			expect(sent.status, JSON.stringify(sent.body)).toBe(200)
			expect(sent.body).toEqual({
				object: "mobile_test_page",
				configured: true,
				sent: 1,
				failed: 0,
				unregistered: 1,
			})
			// To the caller's own phones in the caller's organization, and nobody else's.
			expect(testPages.asked).toEqual([`${ORG}:${USER}`])

			// A deployment without push credentials says so instead of reporting no phones.
			testPages.answer = { ...nothingSent, configured: false }
			const unconfigured = await harness.request("POST", "/v2/mobile_devices/test_page", key.secret)
			expect(unconfigured.body).toMatchObject({ configured: false, sent: 0 })

			// Reading devices is not a licence to buzz a phone.
			const readOnly = await harness.bootstrapKey(["mobile_devices:read"])
			expect(
				(await harness.request("POST", "/v2/mobile_devices/test_page", readOnly.secret)).status,
			).toBe(403)
			expect(testPages.asked).toHaveLength(2)
		} finally {
			await harness.dispose()
		}
	})

	it("registers, refreshes, lists, and unregisters a device", async () => {
		const harness = makeHarness()
		try {
			const key = await harness.bootstrapKey()

			const created = await harness.request("PUT", `/v2/mobile_devices/${TOKEN}`, key.secret, {
				platform: "ios",
				environment: "sandbox",
				bundle_id: "com.maple.mobile",
				app_version: "0.2.0",
				device_name: "iPhone",
			})
			expect(created.status).toBe(200)
			expect(created.body.object).toBe("mobile_device")
			expect(created.body.id).toMatch(/^mdev_/)
			expect(created.body.token).toBe(TOKEN)
			expect(created.body.enabled).toBe(true)
			// Defaults: critical incidents only — everything else is opt-in.
			expect(created.body.preferences).toEqual({
				critical_incidents: true,
				warning_incidents: false,
				resolved_incidents: false,
				new_error_issues: false,
				anomalies: false,
			})

			// A second PUT with a partial preferences patch merges rather than
			// resets, and keeps the same id.
			const refreshed = await harness.request("PUT", `/v2/mobile_devices/${TOKEN}`, key.secret, {
				platform: "ios",
				environment: "production",
				bundle_id: "com.maple.mobile",
				preferences: { resolved_incidents: true, anomalies: true },
			})
			expect(refreshed.status).toBe(200)
			expect(refreshed.body.id).toBe(created.body.id)
			expect(refreshed.body.environment).toBe("production")
			expect(refreshed.body.app_version).toBe("0.2.0")
			expect(refreshed.body.preferences).toEqual({
				critical_incidents: true,
				warning_incidents: false,
				resolved_incidents: true,
				new_error_issues: false,
				anomalies: true,
			})

			const listed = await harness.request("GET", "/v2/mobile_devices", key.secret)
			expect(listed.status).toBe(200)
			expect(listed.body.data.map((device: { id: string }) => device.id)).toEqual([created.body.id])

			// The fan-out read sees the same device as enabled.
			const forOrg = await harness.runtime.runPromise(
				Effect.gen(function* () {
					const devices = yield* MobileDevicesService
					return yield* devices.listForOrg(ORG)
				}),
			)
			expect(Arr.map(forOrg, (device) => device.token)).toEqual([TOKEN])

			const removed = await harness.request("DELETE", `/v2/mobile_devices/${TOKEN}`, key.secret)
			expect(removed.status).toBe(200)
			expect(removed.body).toEqual({ id: created.body.id, object: "mobile_device", deleted: true })

			const again = await harness.request("DELETE", `/v2/mobile_devices/${TOKEN}`, key.secret)
			expect(again.status).toBe(404)
			expect(again.body.error._tag).toBe("@maple/http/errors/MobileDeviceNotFoundError")

			const empty = await harness.request("GET", "/v2/mobile_devices", key.secret)
			expect(empty.body.data).toEqual([])
		} finally {
			await harness.dispose()
		}
	})

	it("lets an analyst register and remove their own device", async () => {
		const harness = makeHarness()
		try {
			const key = await harness.bootstrapKey(undefined, ["org:analyst"])
			const created = await harness.request("PUT", `/v2/mobile_devices/${TOKEN}`, key.secret, {
				platform: "ios",
				environment: "sandbox",
				bundle_id: "com.maple.mobile",
			})
			expect(created.status).toBe(200)
			expect(created.body.token).toBe(TOKEN)

			const removed = await harness.request("DELETE", `/v2/mobile_devices/${TOKEN}`, key.secret)
			expect(removed.status).toBe(200)
			expect(removed.body.deleted).toBe(true)
		} finally {
			await harness.dispose()
		}
	})

	it("records and forgets a Live Activity's update token", async () => {
		const harness = makeHarness()
		try {
			const key = await harness.bootstrapKey()
			const incidentId = "0f8fad5b-d9cb-469f-a165-70867728950e"
			const publicIncidentId = encodePublicId("inc", incidentId)

			// Registering an activity before the device exists is a 404, not a
			// dangling row: the device is what says which APNs host to push to.
			const orphan = await harness.request(
				"PUT",
				`/v2/mobile_devices/${TOKEN}/live_activities/${publicIncidentId}`,
				key.secret,
				{ activity_id: "activity-1", push_token: ACTIVITY_TOKEN },
			)
			expect(orphan.status).toBe(404)

			const device = await harness.request("PUT", `/v2/mobile_devices/${TOKEN}`, key.secret, {
				platform: "ios",
				environment: "sandbox",
				bundle_id: "com.maple.mobile",
				live_activity_start_token: START_TOKEN,
			})
			expect(device.status).toBe(200)
			expect(device.body.live_activities_enabled).toBe(true)

			const registered = await harness.request(
				"PUT",
				`/v2/mobile_devices/${TOKEN}/live_activities/${publicIncidentId}`,
				key.secret,
				{ activity_id: "activity-1", push_token: ACTIVITY_TOKEN },
			)
			expect(registered.status).toBe(200)
			expect(registered.body.incident_id).toBe(publicIncidentId)
			expect(registered.body.ended).toBe(false)

			const running = await harness.runtime.runPromise(
				Effect.gen(function* () {
					const activities = yield* LiveActivitiesService
					return yield* activities.listActive(ORG, incidentId)
				}),
			)
			expect(Arr.map(running, (row) => row.pushToken)).toEqual([ACTIVITY_TOKEN])

			// iOS rotated the token: the same (device, incident) is updated, not
			// duplicated.
			const rotated = await harness.request(
				"PUT",
				`/v2/mobile_devices/${TOKEN}/live_activities/${publicIncidentId}`,
				key.secret,
				{ activity_id: "activity-1", push_token: `${ACTIVITY_TOKEN}ff` },
			)
			expect(rotated.status).toBe(200)

			const ended = await harness.request(
				"DELETE",
				`/v2/mobile_devices/${TOKEN}/live_activities/${publicIncidentId}`,
				key.secret,
			)
			expect(ended.status).toBe(200)
			expect(ended.body).toEqual({
				object: "live_activity",
				incident_id: publicIncidentId,
				deleted: true,
			})

			const afterEnd = await harness.runtime.runPromise(
				Effect.gen(function* () {
					const activities = yield* LiveActivitiesService
					return yield* activities.listActive(ORG, incidentId)
				}),
			)
			expect(afterEnd).toEqual([])
		} finally {
			await harness.dispose()
		}
	})

	it("disables a device the platform reported dead and re-enables it on re-registration", async () => {
		const harness = makeHarness()
		try {
			const key = await harness.bootstrapKey()
			const created = await harness.request("PUT", `/v2/mobile_devices/${TOKEN}`, key.secret, {
				platform: "ios",
				environment: "production",
				bundle_id: "com.maple.mobile",
			})
			expect(created.status).toBe(200)

			await harness.runtime.runPromise(
				Effect.gen(function* () {
					const devices = yield* MobileDevicesService
					const device = yield* Effect.fromOption(Arr.head(yield* devices.listForOrg(ORG)))
					// Writes are org-scoped: another org naming this device id touches nothing.
					yield* devices.disable(OTHER_ORG, device.id, "Unregistered")
					yield* devices.markPushed(OTHER_ORG, [device.id])
					expect(Arr.map(yield* devices.listForOrg(ORG), (listed) => listed.id)).toEqual([
						device.id,
					])
					yield* devices.disable(ORG, device.id, "Unregistered")
					expect(yield* devices.listForOrg(ORG)).toEqual([])
				}),
			)

			const listed = await harness.request("GET", "/v2/mobile_devices", key.secret)
			expect(listed.body.data[0].enabled).toBe(false)

			const revived = await harness.request("PUT", `/v2/mobile_devices/${TOKEN}`, key.secret, {
				platform: "ios",
				environment: "production",
				bundle_id: "com.maple.mobile",
			})
			expect(revived.body.enabled).toBe(true)
		} finally {
			await harness.dispose()
		}
	})

	it("enforces the mobile_devices scope family on restricted keys", async () => {
		const harness = makeHarness()
		try {
			const readOnly = await harness.bootstrapKey(["mobile_devices:read"])
			const denied = await harness.request("PUT", `/v2/mobile_devices/${TOKEN}`, readOnly.secret, {
				platform: "ios",
				environment: "production",
				bundle_id: "com.maple.mobile",
			})
			expect(denied.status).toBe(403)
			const allowed = await harness.request("GET", "/v2/mobile_devices", readOnly.secret)
			expect(allowed.status).toBe(200)
		} finally {
			await harness.dispose()
		}
	})

	it("forbids another org member from modifying Live Activities on someone else's device", async () => {
		const harness = makeHarness()
		try {
			const ownerKey = await harness.bootstrapKey(undefined, undefined, USER)
			const otherKey = await harness.bootstrapKey(undefined, undefined, OTHER_USER)
			const incidentId = "0f8fad5b-d9cb-469f-a165-70867728950e"
			const publicIncidentId = encodePublicId("inc", incidentId)

			const created = await harness.request("PUT", `/v2/mobile_devices/${TOKEN}`, ownerKey.secret, {
				platform: "ios",
				environment: "sandbox",
				bundle_id: "com.maple.mobile",
			})
			expect(created.status).toBe(200)

			const registerAttempt = await harness.request(
				"PUT",
				`/v2/mobile_devices/${TOKEN}/live_activities/${publicIncidentId}`,
				otherKey.secret,
				{ activity_id: "activity-evil", push_token: ACTIVITY_TOKEN },
			)
			expect(registerAttempt.status).toBe(404)

			const endAttempt = await harness.request(
				"DELETE",
				`/v2/mobile_devices/${TOKEN}/live_activities/${publicIncidentId}`,
				otherKey.secret,
			)
			expect(endAttempt.status).toBe(404)
		} finally {
			await harness.dispose()
		}
	})

	it("rejects non-hex APNs device, start, and live activity tokens", async () => {
		const harness = makeHarness()
		try {
			const key = await harness.bootstrapKey()
			const incidentId = "0f8fad5b-d9cb-469f-a165-70867728950e"
			const publicIncidentId = encodePublicId("inc", incidentId)

			const badDevice = await harness.request(
				"PUT",
				"/v2/mobile_devices/not-a-hex-token-123456",
				key.secret,
				{ platform: "ios", environment: "sandbox", bundle_id: "com.maple.mobile" },
			)
			expect(badDevice.status).toBe(400)

			const badStart = await harness.request("PUT", `/v2/mobile_devices/${TOKEN}`, key.secret, {
				platform: "ios",
				environment: "sandbox",
				bundle_id: "com.maple.mobile",
				live_activity_start_token: "zzzzzzzzzzzzzzzzzzzz",
			})
			expect(badStart.status).toBe(400)

			await harness.request("PUT", `/v2/mobile_devices/${TOKEN}`, key.secret, {
				platform: "ios",
				environment: "sandbox",
				bundle_id: "com.maple.mobile",
			})
			const badActivity = await harness.request(
				"PUT",
				`/v2/mobile_devices/${TOKEN}/live_activities/${publicIncidentId}`,
				key.secret,
				{ activity_id: "activity-1", push_token: "../../other/endpoint" },
			)
			expect(badActivity.status).toBe(400)
		} finally {
			await harness.dispose()
		}
	})
})
