import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Schema } from "effect"
import {
	MobileDeviceNotFoundError,
	MobileDevicePersistenceError,
	MobileDevicePreferences,
	MobilePlatform,
	MobilePushEnvironment,
} from "../mobile-devices"
import { AuthorizationV2 } from "./auth"
import { wireExample, ListOf, Timestamp } from "./envelopes"
import { publicError } from "./public-error"
import { AlertIncidentPublicId, MobileDevicePublicId } from "./resource-ids"
import { EndpointAccess, requires } from "../endpoint-access"

const APNS_HEX_TOKEN = /^[0-9a-fA-F]{16,512}$/

// Code points, not UTF-16 units: identical for these ASCII values, and the only length the
// JSON Schema `minLength` can state exactly (Effect halves a UTF-16 bound when it exports one).
const DeviceToken = Schema.String.check(
	Schema.isMinCodePoints(16),
	Schema.isMaxLength(512),
	Schema.isPattern(APNS_HEX_TOKEN, { description: "a hex-encoded APNs device token" }),
).annotate({
	title: "Device token",
	description: "The platform push token — the hex APNs device token on iOS. Opaque to Maple.",
	examples: ["a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90"],
})

const LiveActivityStartToken = Schema.String.check(
	Schema.isMinCodePoints(16),
	Schema.isMaxLength(512),
	Schema.isPattern(APNS_HEX_TOKEN, { description: "a hex-encoded APNs push-to-start token" }),
).annotate({
	title: "Live Activity push-to-start token",
	description:
		"ActivityKit's push-to-start token, hex. Lets Maple start a Lock Screen Live Activity for a critical incident on a phone that has not opened the app. Opaque to Maple.",
})

const preferencesField = MobileDevicePreferences.annotate({
	description:
		"Which events this device is pushed. Omitted keys keep their default: `critical_incidents` defaults to `true`, and every other key to `false`.",
	examples: [{ critical_incidents: true, warning_incidents: true, resolved_incidents: false }],
})

const mobileDeviceExample = {
	id: "mdev_YofPTrK9782DWwcnXhpcCw",
	object: "mobile_device",
	platform: "ios",
	token: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
	environment: "production",
	bundle_id: "com.maple.mobile",
	app_version: "0.2.0",
	device_name: "iPhone",
	preferences: {
		critical_incidents: true,
		warning_incidents: false,
		resolved_incidents: false,
		new_error_issues: false,
		anomalies: false,
	},
	live_activities_enabled: true,
	enabled: true,
	last_seen_at: "2026-08-17T09:10:00.000Z",
	created_at: "2026-08-01T12:00:00.000Z",
} as const

export const V2MobileDevice = Schema.Struct({
	id: MobileDevicePublicId,
	object: Schema.Literal("mobile_device").annotate({
		description: 'The object type — always `"mobile_device"`.',
	}),
	platform: MobilePlatform,
	token: DeviceToken,
	environment: MobilePushEnvironment.annotate({
		description: "`sandbox` for development builds, `production` for TestFlight and App Store builds.",
	}),
	bundle_id: Schema.String,
	app_version: Schema.NullOr(Schema.String),
	device_name: Schema.NullOr(Schema.String),
	/** Fully resolved — every key present. */
	preferences: Schema.Struct({
		critical_incidents: Schema.Boolean,
		warning_incidents: Schema.Boolean,
		resolved_incidents: Schema.Boolean,
		new_error_issues: Schema.Boolean,
		anomalies: Schema.Boolean,
	}),
	live_activities_enabled: Schema.Boolean.annotate({
		description:
			"`true` once the device has handed over a Live Activity push-to-start token, meaning critical incidents can raise a Lock Screen Live Activity on it.",
	}),
	enabled: Schema.Boolean.annotate({
		description:
			"`false` once the platform reported the token dead. Re-registering the token re-enables the device.",
	}),
	last_seen_at: Timestamp,
	created_at: Timestamp,
}).annotate({
	identifier: "MobileDevice",
	title: "Mobile Device",
	description:
		"A phone registered for push notifications by the current user in the current organization. Alert incidents fan out to every enabled device whose preferences include the event.",
	examples: [wireExample(mobileDeviceExample)],
})
export type V2MobileDevice = typeof V2MobileDevice.Type

export const V2MobileDeviceRegisterParams = Schema.Struct({
	platform: MobilePlatform,
	environment: MobilePushEnvironment,
	bundle_id: Schema.String.check(Schema.isMinLength(1)).annotate({ examples: ["com.maple.mobile"] }),
	app_version: Schema.optionalKey(Schema.String),
	device_name: Schema.optionalKey(Schema.String),
	preferences: Schema.optionalKey(preferencesField),
	live_activity_start_token: Schema.optionalKey(LiveActivityStartToken),
}).annotate({
	identifier: "MobileDeviceRegisterParams",
	title: "Mobile device registration",
	description:
		"Registers or refreshes a device. Idempotent on `(platform, token)` within the organization: the app calls this on every launch and whenever the token or preferences change.",
})
export type V2MobileDeviceRegisterParams = typeof V2MobileDeviceRegisterParams.Type

export const V2MobileDeviceDeleteResponse = Schema.Struct({
	id: MobileDevicePublicId,
	object: Schema.Literal("mobile_device"),
	deleted: Schema.Literal(true),
}).annotate({ identifier: "MobileDeviceDeleteResponse", title: "Mobile device delete response" })

const liveActivityExample = {
	object: "live_activity",
	incident_id: "inc_YofPTrK9782DWwcnXhpcCw",
	activity_id: "F9E1B4C0-8F2A-4C6D-9E1B-4C08F2A4C6D9",
	ended: false,
	created_at: "2026-08-17T09:10:00.000Z",
} as const

export const V2LiveActivity = Schema.Struct({
	object: Schema.Literal("live_activity").annotate({
		description: 'The object type — always `"live_activity"`.',
	}),
	incident_id: AlertIncidentPublicId,
	activity_id: Schema.String,
	ended: Schema.Boolean,
	created_at: Timestamp,
}).annotate({
	identifier: "LiveActivity",
	title: "Live Activity",
	description:
		"A Lock Screen Live Activity running on one device for one alert incident. Maple pushes updates to it as the incident renotifies, and ends it when the incident resolves.",
	examples: [wireExample(liveActivityExample)],
})
export type V2LiveActivity = typeof V2LiveActivity.Type

export const V2LiveActivityRegisterParams = Schema.Struct({
	activity_id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
		description: "ActivityKit's own identifier for the running activity.",
	}),
	push_token: Schema.String.check(
		Schema.isMinCodePoints(16),
		Schema.isMaxLength(512),
		Schema.isPattern(APNS_HEX_TOKEN, { description: "a hex-encoded APNs Live Activity update token" }),
	).annotate({
		description:
			"The activity's APNs update token, hex. Different from both the device token and the push-to-start token, and rotated by iOS — the app re-submits it on every rotation.",
	}),
}).annotate({
	identifier: "LiveActivityRegisterParams",
	title: "Live Activity registration",
	description:
		"Hands Maple the update token for an activity the device just started. Idempotent on `(device, incident)`.",
})
export type V2LiveActivityRegisterParams = typeof V2LiveActivityRegisterParams.Type

export const V2LiveActivityDeleteResponse = Schema.Struct({
	object: Schema.Literal("live_activity"),
	incident_id: AlertIncidentPublicId,
	deleted: Schema.Literal(true),
}).annotate({ identifier: "LiveActivityDeleteResponse", title: "Live Activity delete response" })

export const V2MobileTestPage = Schema.Struct({
	object: Schema.Literal("mobile_test_page").annotate({ description: 'Always `"mobile_test_page"`.' }),
	configured: Schema.Boolean.annotate({
		description:
			"False on a deployment without push credentials: nothing was tried, whatever phones are registered.",
	}),
	sent: Schema.Int.annotate({ description: "Phones the push platform accepted the test page for." }),
	failed: Schema.Int.annotate({
		description: "Phones the test page could not be sent to, or 1 when the phones could not be read.",
	}),
	unregistered: Schema.Int.annotate({
		description:
			"Phones the push platform called gone. They are switched off until the app registers again.",
	}),
}).annotate({
	identifier: "MobileTestPage",
	title: "Mobile test page",
	description:
		"What a test page came to. All counts zero with `configured` true means no phone of the caller's is registered and enabled here.",
	examples: [
		wireExample({ object: "mobile_test_page", configured: true, sent: 1, failed: 0, unregistered: 0 }),
	],
})
export type V2MobileTestPage = typeof V2MobileTestPage.Type

const persistence = publicError(MobileDevicePersistenceError)
const notFound = publicError(MobileDeviceNotFoundError)

const MobileDeviceList = ListOf(V2MobileDevice).annotate({
	identifier: "MobileDeviceList",
	title: "Mobile device list",
})

export class V2MobileDevicesApiGroup extends HttpApiGroup.make("mobileDevices")
	.add(
		HttpApiEndpoint.get("list", "/", {
			success: MobileDeviceList,
			error: [persistence],
		})
			.annotate(EndpointAccess, "personal")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "listMobileDevices",
					summary: "List my devices",
					description:
						"Returns the devices the current user has registered in the current organization. Requires the `mobile_devices:read` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.put("register", "/:token", {
			params: { token: DeviceToken },
			payload: V2MobileDeviceRegisterParams,
			success: V2MobileDevice,
			error: [persistence],
		})
			.annotate(EndpointAccess, requires("devices:connect", "telemetry:read"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "registerMobileDevice",
					summary: "Register or refresh a device",
					description:
						"Upserts the device identified by its push token for the current user and organization, re-enabling it if the platform had marked it dead. Requires the `mobile_devices:write` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.delete("unregister", "/:token", {
			params: { token: DeviceToken },
			success: V2MobileDeviceDeleteResponse,
			error: [notFound, persistence],
		})
			.annotate(EndpointAccess, "personal")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "unregisterMobileDevice",
					summary: "Unregister a device",
					description:
						"Removes the device from the current organization; the app calls this on sign-out. Requires the `mobile_devices:write` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.put("registerLiveActivity", "/:token/live_activities/:incident_id", {
			params: { token: DeviceToken, incident_id: AlertIncidentPublicId },
			payload: V2LiveActivityRegisterParams,
			success: V2LiveActivity,
			error: [notFound, persistence],
		})
			.annotate(EndpointAccess, requires("devices:connect", "telemetry:read"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "registerLiveActivity",
					summary: "Register a Live Activity update token",
					description:
						"Records the APNs update token for a Live Activity the device started for this incident, so Maple can update and end it. Requires the `mobile_devices:write` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.delete("endLiveActivity", "/:token/live_activities/:incident_id", {
			params: { token: DeviceToken, incident_id: AlertIncidentPublicId },
			success: V2LiveActivityDeleteResponse,
			error: [notFound, persistence],
		})
			.annotate(EndpointAccess, "personal")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "endLiveActivity",
					summary: "Forget a Live Activity",
					description:
						"Called when the activity ended on the device — dismissed by the user or ended by the app — so Maple stops pushing to a dead token. Requires the `mobile_devices:write` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("testPage", "/test_page", {
			success: V2MobileTestPage,
		})
			.annotate(EndpointAccess, "personal")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "sendMobileTestPage",
					summary: "Send myself a test page",
					description:
						"Sends a test page to the current user's own phones in the current organization, delivered exactly as an escalation step's page is (time sensitive, top priority) and saying it is a test. Use it to see that a page reaches the phone through Focus and notification settings. Requires the `mobile_devices:write` scope.",
				}),
			),
	)
	.prefix("/v2/mobile_devices")
	.middleware(AuthorizationV2)
	// The path's push token addresses the device: server spans and request logs record it as `REDACTED`.
	.annotate(HttpApi.RedactedNames, { params: ["token"] })
	.annotateMerge(
		OpenApi.annotations({
			title: "Mobile Devices",
			description: "Push-notification registrations for the native apps. Per user, per organization.",
		}),
	) {}
