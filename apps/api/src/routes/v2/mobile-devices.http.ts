import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant, MobileDeviceNotFoundError } from "@maple/domain/http"
import type { V2MobileDevice } from "@maple/domain/http/v2"
import { MapleApiV2, isoTimestamp } from "@maple/domain/http/v2"
import { Effect, Array as Arr } from "effect"
import { LiveActivitiesService } from "@maple/backend/services/push/LiveActivitiesService"
import { MobileDevicesService, type MobileDevice } from "@maple/backend/services/push/MobileDevicesService"
import { MobilePushService } from "@maple/backend/services/push/MobilePushService"
import { requirePerson } from "./require-person"

/** The keys a registration named; an absent one keeps the device's current choice. */
const devicePreferences = (preferences: {
	readonly critical_incidents?: boolean | undefined
	readonly warning_incidents?: boolean | undefined
	readonly resolved_incidents?: boolean | undefined
	readonly new_error_issues?: boolean | undefined
	readonly anomalies?: boolean | undefined
}) => ({
	...(preferences.critical_incidents === undefined
		? undefined
		: { criticalIncidents: preferences.critical_incidents }),
	...(preferences.warning_incidents === undefined
		? undefined
		: { warningIncidents: preferences.warning_incidents }),
	...(preferences.resolved_incidents === undefined
		? undefined
		: { resolvedIncidents: preferences.resolved_incidents }),
	...(preferences.new_error_issues === undefined
		? undefined
		: { newErrorIssues: preferences.new_error_issues }),
	...(preferences.anomalies === undefined ? undefined : { anomalies: preferences.anomalies }),
})

const toV2 = (device: MobileDevice): V2MobileDevice => ({
	id: device.id,
	object: "mobile_device",
	platform: device.platform,
	token: device.token,
	environment: device.environment,
	bundle_id: device.bundleId,
	app_version: device.appVersion,
	device_name: device.deviceName,
	preferences: {
		critical_incidents: device.preferences.criticalIncidents,
		warning_incidents: device.preferences.warningIncidents,
		resolved_incidents: device.preferences.resolvedIncidents,
		new_error_issues: device.preferences.newErrorIssues,
		anomalies: device.preferences.anomalies,
	},
	live_activities_enabled: device.liveActivityStartToken !== null,
	enabled: device.enabled,
	last_seen_at: isoTimestamp(device.lastSeenAtMs),
	created_at: isoTimestamp(device.createdAtMs),
})

export const HttpV2MobileDevicesLive = HttpApiBuilder.group(MapleApiV2, "mobileDevices", (handlers) =>
	Effect.gen(function* () {
		const devices = yield* MobileDevicesService
		const activities = yield* LiveActivitiesService
		const push = yield* MobilePushService

		/** The caller's own device, or a 404 rather than leaking or touching another member's. */
		const requireDevice = Effect.fn("HttpV2MobileDevices.requireDevice")(function* (
			orgId: CurrentTenant.TenantSchema["orgId"],
			userId: CurrentTenant.TenantSchema["userId"],
			token: string,
		) {
			const device = yield* devices.find(orgId, "ios", token)
			if (device === null || device.userId !== userId) {
				return yield* new MobileDeviceNotFoundError({
					message: "Device not registered",
					token,
				})
			}
			return device
		})

		return handlers
			.handle("list", () =>
				Effect.gen(function* () {
					yield* requirePerson
					const tenant = yield* CurrentTenant.Context
					const rows = yield* devices.listForUser(tenant.orgId, tenant.userId)
					return {
						object: "list" as const,
						data: Arr.map(rows, toV2),
						has_more: false,
						next_cursor: null,
					}
				}),
			)
			.handle("register", ({ params, payload }) =>
				Effect.gen(function* () {
					yield* requirePerson
					const tenant = yield* CurrentTenant.Context
					const device = yield* devices.register(tenant.orgId, tenant.userId, {
						platform: payload.platform,
						token: params.token,
						environment: payload.environment,
						bundleId: payload.bundle_id,
						appVersion: payload.app_version,
						deviceName: payload.device_name,
						liveActivityStartToken: payload.live_activity_start_token,
						preferences:
							payload.preferences === undefined
								? undefined
								: devicePreferences(payload.preferences),
					})
					return toV2(device)
				}),
			)
			.handle("testPage", () =>
				Effect.gen(function* () {
					yield* requirePerson
					const tenant = yield* CurrentTenant.Context
					const summary = yield* push.testPage(tenant.orgId, tenant.userId)
					return {
						object: "mobile_test_page" as const,
						configured: summary.configured,
						sent: summary.sent,
						failed: summary.failed,
						unregistered: summary.unregistered,
					}
				}).pipe(Effect.withSpan("HttpV2MobileDevices.testPage")),
			)
			.handle("registerLiveActivity", ({ params, payload }) =>
				Effect.gen(function* () {
					yield* requirePerson
					const tenant = yield* CurrentTenant.Context
					// The activity belongs to a device, and the device is what says
					// which APNs host its tokens live on — an activity whose device is
					// gone could never be pushed to.
					const device = yield* requireDevice(tenant.orgId, tenant.userId, params.token)
					const activity = yield* activities.register({
						orgId: tenant.orgId,
						deviceId: device.id,
						incidentId: params.incident_id,
						activityId: payload.activity_id,
						pushToken: payload.push_token,
					})
					return {
						object: "live_activity" as const,
						// The path param is already the decoded internal id; the success
						// schema re-encodes it to `inc_…` on the way out.
						incident_id: params.incident_id,
						activity_id: activity.activityId,
						ended: activity.endedAtMs !== null,
						created_at: isoTimestamp(activity.createdAtMs),
					}
				}),
			)
			.handle("endLiveActivity", ({ params }) =>
				Effect.gen(function* () {
					yield* requirePerson
					const tenant = yield* CurrentTenant.Context
					const device = yield* requireDevice(tenant.orgId, tenant.userId, params.token)
					yield* activities.endForDevice(
						tenant.orgId,
						device.id,
						params.incident_id,
						"ended_on_device",
					)
					// Idempotent: an activity the server never knew about is already
					// in the state the app is asking for.
					return {
						object: "live_activity" as const,
						incident_id: params.incident_id,
						deleted: true as const,
					}
				}),
			)
			.handle("unregister", ({ params }) =>
				Effect.gen(function* () {
					yield* requirePerson
					const tenant = yield* CurrentTenant.Context
					// One token, one platform for now; the path is platform-agnostic
					// so Android can join without a route change.
					const device = yield* devices.unregister(tenant.orgId, tenant.userId, "ios", params.token)
					return { id: device.id, object: "mobile_device" as const, deleted: true as const }
				}),
			)
	}),
)
