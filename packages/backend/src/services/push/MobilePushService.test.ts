import { assert, describe, expect, it } from "@effect/vitest"
import { SILENT_GROUP_RESOLVE_DETAIL } from "@maple/backend/services/alerts/delivery/resolution-notes"
import { encodePublicId } from "@maple/domain/http/v2"
import { MobileDevicePersistenceError } from "@maple/domain/http"
import { MobileDeviceId, OrgId, UserId } from "@maple/primitives"
import { AuthorizationUnavailableError, RoleName } from "@maple/domain/http"
import { Effect, Layer, Order, Schema, Array as Arr } from "effect"
import { OrgMembershipService } from "@maple/backend/services/auth/OrgMembershipService"
import {
	ApnsClient,
	type ApnsBackgroundPush,
	type ApnsLiveActivityPush,
	type ApnsPush,
	type ApnsSendResult,
} from "@maple/backend/platform/Apns"
import { LiveActivitiesService, type LiveActivity } from "./LiveActivitiesService"
import { MobileDevicesService, type MobileDevice } from "./MobileDevicesService"
import {
	MobilePushService,
	buildLiveActivitySeries,
	renderDigestPush,
	renderIncidentPush,
	shouldPushRenotify,
	type IncidentPushEvent,
} from "./MobilePushService"
import { at } from "../../testing/indexed"

const ORG = Schema.decodeSync(OrgId)("org_push_test")
const USER = Schema.decodeSync(UserId)("user_push_test")
const deviceId = (n: number) => Schema.decodeSync(MobileDeviceId)(`00000000-0000-4000-8000-00000000000${n}`)

const device = (n: number, overrides: Partial<MobileDevice> = {}): MobileDevice => ({
	id: deviceId(n),
	orgId: ORG,
	userId: USER,
	platform: "ios",
	token: `token-${n}`,
	environment: "production",
	bundleId: "com.maple.mobile",
	appVersion: null,
	deviceName: null,
	liveActivityStartToken: `start-${n}`,
	preferences: {
		criticalIncidents: true,
		warningIncidents: true,
		resolvedIncidents: true,
		newErrorIssues: false,
		anomalies: false,
	},
	enabled: true,
	lastSeenAtMs: 0,
	createdAtMs: 0,
	...overrides,
})

const event = (overrides: Partial<IncidentPushEvent> = {}): IncidentPushEvent => ({
	orgId: ORG,
	eventType: "trigger",
	incidentId: "inc-1",
	ruleId: "rule-1",
	ruleName: "Checkout error rate",
	severity: "critical",
	signalType: "error_rate",
	signalDisplay: { label: "Error Rate", unit: "ratio" },
	comparator: "gt",
	threshold: 0.05,
	thresholdUpper: null,
	value: 0.091,
	groupKey: null,
	serviceNames: ["checkout-api"],
	windowMinutes: 5,
	dedupeKey: "rule-1:__total__",
	openForMs: null,
	linkUrl: "https://app.maple.dev/alerts",
	...overrides,
})

/** What a running Live Activity looks like to the fan-out. */
const activity = (n: number, overrides: Partial<LiveActivity> = {}): LiveActivity => ({
	id: `act-${n}`,
	orgId: ORG,
	deviceId: deviceId(n),
	incidentId: "inc-1",
	activityId: `activity-${n}`,
	pushToken: `update-${n}`,
	endedAtMs: null,
	createdAtMs: 0,
	...overrides,
})

interface LiveActivityRecorder {
	readonly pushes: Array<ApnsLiveActivityPush>
	readonly ended: Array<string>
}

/** Self-hosted: no membership directory, so every device's owner reads. */
const noDirectory = Layer.mock(OrgMembershipService)({ directory: "none" })

/** Every silent widget wake-up a run produced. */
const background: Array<ApnsBackgroundPush> = []

const makeLayer = (
	// `null`: the device read fails, as when the database is down.
	devices: ReadonlyArray<MobileDevice> | null,
	sendImpl: (push: ApnsPush) => ApnsSendResult,
	sent: Array<ApnsPush>,
	// Device writes as `disable:<org>:<id>:<reason>` and `pushed:<org>:<ids>`, so the org each write is scoped to is asserted.
	deviceWrites: Array<string>,
	configured = true,
	live: LiveActivityRecorder = { pushes: [], ended: [] },
	running: ReadonlyArray<LiveActivity> = [],
	liveSendImpl: (push: ApnsLiveActivityPush) => ApnsSendResult = () => ({
		outcome: "sent",
		apnsId: null,
	}),
	directory: Layer.Layer<OrgMembershipService> = noDirectory,
) =>
	Layer.effect(MobilePushService, MobilePushService.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				directory,
				Layer.succeed(ApnsClient, {
					isConfigured: configured,
					send: (push) => {
						sent.push(push)
						return Effect.succeed(sendImpl(push))
					},
					sendLiveActivity: (push) => {
						live.pushes.push(push)
						return Effect.succeed(liveSendImpl(push))
					},
					sendBackground: (push) => {
						background.push(push)
						return Effect.succeed({ outcome: "sent" as const, apnsId: null })
					},
				}),
				Layer.succeed(MobileDevicesService, {
					register: () => Effect.die("unused"),
					unregister: () => Effect.die("unused"),
					find: () => Effect.die("unused"),
					listForUser: (_orgId, userId) =>
						devices === null
							? Effect.fail(new MobileDevicePersistenceError({ message: "database is down" }))
							: Effect.succeed(Arr.filter(devices, (one) => one.userId === userId)),
					listForOrg: () =>
						devices === null
							? Effect.fail(new MobileDevicePersistenceError({ message: "database is down" }))
							: Effect.succeed(devices),
					disable: (orgId, id, reason) => {
						deviceWrites.push(`disable:${orgId}:${id}:${reason}`)
						return Effect.void
					},
					markPushed: (orgId, ids) => {
						deviceWrites.push(`pushed:${orgId}:${Arr.join(ids, ",")}`)
						return Effect.void
					},
				}),
				Layer.succeed(LiveActivitiesService, {
					register: () => Effect.die("unused"),
					listActive: () => Effect.succeed(running),
					end: (id, reason) => {
						live.ended.push(`${id}:${reason}`)
						return Effect.void
					},
					endForDevice: () => Effect.die("unused"),
				}),
			),
		),
	)

describe("renderIncidentPush", () => {
	it("leads with the state, then the rule, and puts the breach in the body", () => {
		const rendered = renderIncidentPush(event())
		expect(rendered.alert).toEqual({
			title: "Critical · Checkout error rate",
			subtitle: "checkout-api",
			body: "Error Rate 9.1% > 5% over 5m.",
		})
		expect(rendered.interruptionLevel).toBe("time-sensitive")
		expect(rendered.priority).toBe(10)
	})

	it("puts an anomaly's own sentence in the body, not its severity code", () => {
		const anomaly = {
			signalType: "anomaly" as const,
			signalDisplay: { label: "Anomaly", unit: "plain" as const },
			comparator: "gte" as const,
			threshold: 2,
			value: 2,
			detail: "error rate 4.2% vs baseline 0.3% in checkout (production)",
		}
		expect(renderIncidentPush(event(anomaly)).alert).toEqual({
			title: "Critical · Checkout error rate",
			subtitle: "checkout-api",
			body: "Error rate 4.2% vs baseline 0.3% in checkout (production).",
		})
		const resolved = renderIncidentPush(
			event({ ...anomaly, eventType: "resolve", value: 0, openForMs: 12 * 60_000 }),
		)
		expect(resolved.alert.body).toBe("The anomaly ended after 12m.")
	})

	// A budget's value is a bare percent; the money is in its check's sentence.
	it("puts a cost budget's own sentence in the body, opening and resolving", () => {
		const budget = {
			signalType: "cost_budget" as const,
			signalDisplay: { label: "Cost budget", unit: "plain" as const },
			comparator: "gte" as const,
			threshold: 100,
			value: 110,
			detail: "Spent $1,100.00 of the $1,000.00 monthly budget (110%)",
		}
		expect(renderIncidentPush(event(budget)).alert.body).toBe(
			"Spent $1,100.00 of the $1,000.00 monthly budget (110%).",
		)
		const resolved = renderIncidentPush(
			event({
				...budget,
				eventType: "resolve",
				value: 0,
				detail: "Spent $0.00 of the $1,000.00 monthly budget (0%)",
				openForMs: 20 * 86_400_000,
			}),
		)
		expect(resolved.alert.body).toBe("Spent $0.00 of the $1,000.00 monthly budget (0%) after 20d 0h.")
	})

	it("keeps warnings out of Focus, and resolutions quiet and silent", () => {
		expect(renderIncidentPush(event({ severity: "warning" })).interruptionLevel).toBe("active")
		const resolved = renderIncidentPush(
			event({ eventType: "resolve", value: 0.012, openForMs: 32 * 60_000 }),
		)
		expect(resolved.alert.title).toBe("Resolved · Checkout error rate")
		expect(resolved.alert.body).toBe("Error Rate back to 1.2% after 32m.")
		expect(resolved.interruptionLevel).toBe("passive")
		expect(resolved.priority).toBe(5)
		// Explicitly no sound — the APNs client defaults to one otherwise.
		expect(resolved.sound).toBe(null)
	})

	it("says who resolved an incident by hand, not that its value came back", () => {
		const resolved = renderIncidentPush(
			event({
				eventType: "resolve",
				value: null,
				openForMs: 2 * 3_600_000,
				resolutionNote: "Resolved by Dana Kim",
			}),
		)
		expect(resolved.alert.body).toBe("Resolved by Dana Kim after 2h.")
	})

	it("gives a silent group's all-clear one duration, the rule's memory", () => {
		const resolved = renderIncidentPush(
			event({
				eventType: "resolve",
				value: null,
				openForMs: 26 * 3_600_000,
				resolutionNote: SILENT_GROUP_RESOLVE_DETAIL,
			}),
		)
		expect(resolved.alert.body).toBe("Resolved: this group sent no data for 24 hours.")
	})

	it("says what the telemetry did when a resolve ends a hold, not 'back to'", () => {
		// No recovered value was ever measured: the breach stopped showing up
		// while traffic was thin, and the hold ceiling elapsed. "Back to 0%"
		// would be a claim the data never made.
		const resolved = renderIncidentPush(
			event({
				eventType: "resolve",
				value: null,
				openForMs: 6 * 60 * 60_000,
				resolvedAfterHold: { reason: "volume_collapsed", heldForMs: 32 * 60_000 },
			}),
		)
		expect(resolved.alert.title).toBe("Resolved · Checkout error rate")
		expect(resolved.alert.body).toBe(
			"Traffic dropped for 32m with no breach observed; resolved after 6h.",
		)
		expect(resolved.interruptionLevel).toBe("passive")
	})

	it("calls an expiring certificate a heads-up, not an outage", () => {
		const certificate = event({
			signalType: "uptime",
			severity: "warning",
			ruleName: "Checkout health",
			value: 0.5,
			groupKey: "__tls_certificate__",
			detail: "Certificate for checkout.example.com expires in 9 days (2026-11-24)",
		})
		const opened = renderIncidentPush(certificate)
		const renewed = renderIncidentPush({ ...certificate, eventType: "resolve", value: 0 })
		assert.deepStrictEqual(
			[opened.alert.title, opened.alert.body, opened.interruptionLevel, renewed.alert.title],
			[
				"Certificate expiring · Checkout health",
				"Certificate for checkout.example.com expires in 9 days (2026-11-24).",
				"active",
				"Certificate renewed · Checkout health",
			],
		)
	})

	it("does not say a monitor passed or a certificate renewed when someone resolved it by hand", () => {
		const byHand = { eventType: "resolve", value: null, resolutionNote: "Resolved by Dana Kim" } as const
		const monitor = renderIncidentPush(
			event({ ...byHand, signalType: "uptime", ruleName: "Checkout health", openForMs: 2 * 3_600_000 }),
		)
		const certificate = renderIncidentPush(
			event({
				...byHand,
				signalType: "uptime",
				ruleName: "Checkout health",
				groupKey: "__tls_certificate__",
			}),
		)
		assert.deepStrictEqual(
			[monitor.alert.title, monitor.alert.body, certificate.alert.title, certificate.alert.body],
			[
				"Resolved · Checkout health",
				"Resolved by Dana Kim after 2h.",
				"Resolved · Checkout health",
				"Resolved by Dana Kim.",
			],
		)
	})

	it("says how long a repeat has been going on", () => {
		const rendered = renderIncidentPush(event({ eventType: "renotify", openForMs: 2 * 3_600_000 }))
		expect(rendered.alert.title).toBe("Still critical · Checkout error rate")
		expect(rendered.alert.subtitle).toBe("checkout-api · open 2h")
	})

	it("names the group for grouped rules and counts extra services", () => {
		expect(renderIncidentPush(event({ groupKey: "worker" })).alert.subtitle).toBe("worker")
		expect(renderIncidentPush(event({ serviceNames: ["a", "b", "c"] })).alert.subtitle).toBe("a +2")
		expect(renderIncidentPush(event({ serviceNames: [] })).alert.subtitle).toBeUndefined()
	})
})

describe("shouldPushRenotify", () => {
	const repeat = (
		previousMinutes: number,
		minutes: number,
		severity: "critical" | "warning" = "critical",
	) =>
		shouldPushRenotify(
			event({
				eventType: "renotify",
				severity,
				previousNotifiedOpenForMs: previousMinutes * 60_000,
				openForMs: minutes * 60_000,
			}),
		)

	it("repeats on the ladder and stays quiet between its rungs", () => {
		// A rule renotifying every 30 minutes: 30m, 1h and 2h ring; 1h30 and
		// 2h30 do not.
		expect(repeat(0, 30)).toBe(true)
		expect(repeat(30, 60)).toBe(true)
		expect(repeat(60, 90)).toBe(false)
		expect(repeat(90, 120)).toBe(true)
		expect(repeat(120, 150)).toBe(false)
		expect(repeat(210, 240)).toBe(true)
	})

	it("cannot skip a rung when a tick runs late or the interval is long", () => {
		// A two-hour renotify interval crosses two rungs at once — still one push.
		expect(repeat(0, 120)).toBe(true)
		expect(repeat(120, 240)).toBe(true)
		// Past the last rung, twice a day.
		expect(repeat(480, 720)).toBe(false)
		expect(repeat(480, 1200)).toBe(true)
	})

	it("never repeats a warning on a phone", () => {
		expect(repeat(0, 30, "warning")).toBe(false)
		expect(repeat(480, 1200, "warning")).toBe(false)
	})
})

describe("renderDigestPush", () => {
	it("counts the incidents it stands in for", () => {
		const rendered = renderDigestPush({
			orgId: ORG,
			ruleId: "rule-1",
			ruleName: "Checkout error rate",
			severity: "critical",
			suppressed: 17,
			linkUrl: "https://app.maple.dev/alerts",
		})
		expect(rendered.alert.title).toBe("Critical · Checkout error rate")
		expect(rendered.alert.subtitle).toBe("17 more groups breaching")
		// Loud enough to be seen, never loud enough to break through Focus: the
		// front of this storm already did that.
		expect(rendered.interruptionLevel).toBe("active")
	})
})

describe("MobilePushService.notifyIncident", () => {
	it.effect("sends to every device that wants the event and collapses on the incident stream", () => {
		const sent: Array<ApnsPush> = []
		const disabled: Array<string> = []
		const devices = [
			device(1),
			device(2, { preferences: { ...device(2).preferences, criticalIncidents: false } }),
			device(3, { environment: "sandbox" }),
		]
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			const summary = yield* push.notifyIncident(event())
			assert.deepStrictEqual(summary, { sent: 2, failed: 0, unregistered: 0, skipped: 1 })
			assert.deepStrictEqual(
				Arr.map(sent, (p) => [p.deviceToken, p.environment, p.collapseId, p.threadId]),
				[
					["token-1", "production", "rule-1:__total__", "rule-1"],
					["token-3", "sandbox", "rule-1:__total__", "rule-1"],
				],
			)
			assert.deepStrictEqual(at(sent, 0).data, {
				maple_kind: "alert_incident",
				maple_event: "trigger",
				// Public ids, not the internal ones: the phone hands these back to
				// the v2 API, which rejects anything unprefixed.
				maple_incident_id: encodePublicId("inc", "inc-1"),
				maple_rule_id: encodePublicId("alrt", "rule-1"),
				maple_org_id: ORG,
				maple_url: "https://app.maple.dev/alerts",
			})
		}).pipe(Effect.provide(makeLayer(devices, () => ({ outcome: "sent", apnsId: "x" }), sent, disabled)))
	})

	it.effect("disables a device Apple says is gone and keeps going for the rest", () => {
		const sent: Array<ApnsPush> = []
		const deviceWrites: Array<string> = []
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			const summary = yield* push.notifyIncident(event({ eventType: "resolve" }))
			assert.deepStrictEqual(summary, { sent: 1, failed: 1, unregistered: 1, skipped: 0 })
			assert.deepStrictEqual(deviceWrites, [
				`disable:${ORG}:${deviceId(2)}:Unregistered`,
				`pushed:${ORG}:${deviceId(1)}`,
			])
		}).pipe(
			Effect.provide(
				makeLayer(
					[device(1), device(2), device(3)],
					(push) =>
						push.deviceToken === "token-2"
							? { outcome: "unregistered", reason: "Unregistered" }
							: push.deviceToken === "token-3"
								? {
										outcome: "failed",
										status: 500,
										reason: "InternalServerError",
										retryable: true,
									}
								: { outcome: "sent", apnsId: null },
					sent,
					deviceWrites,
				),
			),
		)
	})

	it.effect("holds back a repeat between the ladder's rungs, and files resolutions separately", () => {
		const sent: Array<ApnsPush> = []
		const live: LiveActivityRecorder = { pushes: [], ended: [] }
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			// 1h30 open, last notified at 1h: no rung crossed, so no banner —
			// but the Lock Screen still gets the new numbers.
			const quiet = yield* push.notifyIncident(
				event({
					eventType: "renotify",
					previousNotifiedOpenForMs: 60 * 60_000,
					openForMs: 90 * 60_000,
				}),
			)
			assert.deepStrictEqual(quiet, { sent: 0, failed: 0, unregistered: 0, skipped: 1 })
			assert.strictEqual(sent.length, 0)
			assert.deepStrictEqual(
				Arr.map(live.pushes, (p) => p.event),
				["update"],
			)

			yield* push.notifyIncident(event({ eventType: "resolve", openForMs: 90 * 60_000 }))
			assert.deepStrictEqual(
				Arr.map(sent, (p) => [p.threadId, p.sound]),
				[["rule-1:resolved", null]],
			)
		}).pipe(
			Effect.provide(
				makeLayer([device(1)], () => ({ outcome: "sent", apnsId: null }), sent, [], true, live, [
					activity(1),
				]),
			),
		)
	})

	it.effect("skips the phones of an owner who no longer reads telemetry, and ends their activity", () => {
		const sent: Array<ApnsPush> = []
		const live: LiveActivityRecorder = { pushes: [], ended: [] }
		const READER = Schema.decodeSync(UserId)("user_reader")
		const DEMOTED = Schema.decodeSync(UserId)("user_demoted")
		const UNREADABLE = Schema.decodeSync(UserId)("user_clerk_down")
		const directory = Layer.mock(OrgMembershipService)({
			directory: "clerk",
			verify: (userId, orgId) =>
				userId === UNREADABLE
					? Effect.fail(new AuthorizationUnavailableError({ message: "Clerk is down" }))
					: Effect.succeedSome({
							orgId,
							role: Schema.decodeSync(RoleName)("org:custom"),
							customPermissions: userId === READER ? ["telemetry:read"] : ["billing:manage"],
						}),
		})
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			const summary = yield* push.notifyIncident(event({ eventType: "resolve" }))
			// A lookup that failed keeps the phone: an outage must not silence paging.
			assert.deepStrictEqual(summary, { sent: 2, failed: 0, unregistered: 0, skipped: 1 })
			assert.deepStrictEqual(
				Arr.map(sent, (p) => p.deviceToken),
				["token-1", "token-3"],
			)
			// Nothing reaches the demoted owner's Lock Screen; the row is closed instead.
			assert.deepStrictEqual(
				Arr.map(live.pushes, (p) => p.pushToken),
				["update-1"],
			)
			assert.deepStrictEqual(Arr.sort(live.ended, Order.String), [
				"act-1:incident_resolved",
				"act-2:device_unregistered",
			])
		}).pipe(
			Effect.provide(
				makeLayer(
					[
						device(1, { userId: READER }),
						device(2, { userId: DEMOTED }),
						device(3, { userId: UNREADABLE }),
					],
					() => ({ outcome: "sent", apnsId: null }),
					sent,
					[],
					true,
					live,
					[activity(1), activity(2)],
					undefined,
					directory,
				),
			),
		)
	})

	it.effect("is a no-op without APNs credentials", () => {
		const sent: Array<ApnsPush> = []
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			const summary = yield* push.notifyIncident(event())
			assert.deepStrictEqual(summary, { sent: 0, failed: 0, unregistered: 0, skipped: 0 })
			assert.strictEqual(sent.length, 0)
		}).pipe(
			Effect.provide(
				makeLayer([device(1)], () => ({ outcome: "sent", apnsId: null }), sent, [], false),
			),
		)
	})
})

describe("MobilePushService.pageMember", () => {
	const OTHER = Schema.decodeSync(UserId)("user_push_other")
	const page = {
		orgId: ORG,
		userId: USER,
		incidentId: "00000000-0000-4000-8000-0000000000a1",
		ruleId: "00000000-0000-4000-8000-0000000000b1",
		title: "You are paged · Checkout error rate",
		body: "Critical. Error Rate 9.1% > 5%.",
		linkUrl: "https://app.maple.test/alerts/incidents/x",
		collapseId: "page:x",
		severity: "critical" as const,
		// A later step's page: the incident's own card has long been sent.
		openForMs: 10 * 60_000,
	}
	const card = {
		attributes: { incident_id: "inc_x", rule_name: "Checkout error rate" },
		contentState: { value: "9.1%", threshold: "> 5%", status: "firing" },
	}
	// Everything off: what the org's incidents tell this person is their choice, a page is not.
	const muted = {
		criticalIncidents: false,
		warningIncidents: false,
		resolvedIncidents: false,
		newErrorIssues: false,
		anomalies: false,
	}

	it.effect("reaches the member's own phones whatever their preferences, and nobody else's", () => {
		const sent: Array<ApnsPush> = []
		const deviceWrites: Array<string> = []
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			const summary = yield* push.pageMember(page)
			assert.deepStrictEqual(summary, {
				sent: 1,
				failed: 0,
				unregistered: 0,
				skipped: 0,
				configured: true,
			})
			assert.deepStrictEqual(
				Arr.map(sent, (one) => [one.deviceToken, one.interruptionLevel, one.alert?.title]),
				[["token-1", "time-sensitive", page.title]],
			)
			// Opens the incident by its public id, as an incident push does.
			assert.match(String(sent[0]?.data?.maple_incident_id), /^inc_/)
			// The category is what gives the banner its Acknowledge button; the thread is the rule's.
			assert.deepStrictEqual([sent[0]?.category, sent[0]?.threadId], ["MAPLE_PAGE", page.ruleId])
			assert.deepStrictEqual(deviceWrites, [`pushed:${ORG}:${deviceId(1)}`])
		}).pipe(
			Effect.provide(
				makeLayer(
					[
						device(1, { preferences: muted }),
						device(2, { userId: OTHER }),
						device(3, { enabled: false }),
					],
					() => ({ outcome: "sent", apnsId: null }),
					sent,
					deviceWrites,
				),
			),
		)
	})

	it.effect("starts the Lock Screen card with a page, on phones that are not showing one already", () => {
		const live: LiveActivityRecorder = { pushes: [], ended: [] }
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			// Whatever the severity and the phone's preferences, once the incident's own start has
			// had time to land: only a card known to be running counts, since a start that was
			// budgeted away or rejected left none.
			yield* push.pageMember({ ...page, subtitle: "checkout-api", liveActivity: card })
			assert.deepStrictEqual(
				Arr.map(live.pushes, (one) => [one.pushToken, one.event, one.attributes, one.contentState]),
				[
					["start-1", "start", card.attributes, card.contentState],
					["start-4", "start", card.attributes, card.contentState],
				],
			)
			// A start push needs an alert of its own to start anything: the page's words.
			assert.deepStrictEqual(live.pushes[0]?.alert, {
				title: page.title,
				subtitle: "checkout-api",
				body: page.body,
			})
			// Without a card to draw, nothing is started.
			live.pushes.length = 0
			yield* push.pageMember({ ...page, severity: "warning" })
			assert.deepStrictEqual(live.pushes, [])
		}).pipe(
			Effect.provide(
				makeLayer(
					[
						device(1, { preferences: muted }),
						// Already showing this incident's card.
						device(2),
						device(3, { liveActivityStartToken: null }),
						device(4),
						device(5, { userId: OTHER }),
					],
					() => ({ outcome: "sent", apnsId: null }),
					[],
					[],
					true,
					live,
					[activity(2, { incidentId: page.incidentId })],
				),
			),
		)
	})

	it.effect("leaves the card to the incident's own start while that is still on its way", () => {
		const live: LiveActivityRecorder = { pushes: [], ended: [] }
		const firstPage = { ...page, openForMs: 5_000, liveActivity: card }
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			// Critical and just opened: phones that take critical incidents were sent this card
			// seconds ago, so only the phone that has them off gets one from the page.
			yield* push.pageMember(firstPage)
			assert.deepStrictEqual(
				Arr.map(live.pushes, (one) => one.pushToken),
				["start-1"],
			)
			// A warning opens no card of its own, so the page starts it everywhere.
			live.pushes.length = 0
			yield* push.pageMember({ ...firstPage, severity: "warning" })
			assert.deepStrictEqual(
				Arr.map(live.pushes, (one) => one.pushToken),
				["start-1", "start-2"],
			)
		}).pipe(
			Effect.provide(
				makeLayer(
					[device(1, { preferences: muted }), device(2)],
					() => ({ outcome: "sent", apnsId: null }),
					[],
					[],
					true,
					live,
				),
			),
		)
	})

	it.effect(
		"sends a test page as a page is sent, to the caller's phones only, and with no incident behind it",
		() => {
			const sent: Array<ApnsPush> = []
			const live: LiveActivityRecorder = { pushes: [], ended: [] }
			return Effect.gen(function* () {
				const push = yield* MobilePushService
				const summary = yield* push.testPage(ORG, USER)
				assert.deepStrictEqual(summary, {
					sent: 1,
					failed: 0,
					unregistered: 0,
					skipped: 0,
					configured: true,
				})
				// Time sensitive and top priority, so it meets Focus and silent mode the way a page would.
				assert.deepStrictEqual(
					Arr.map(sent, (one) => [
						one.deviceToken,
						one.interruptionLevel,
						one.priority,
						one.alert.title,
					]),
					[["token-1", "time-sensitive", 10, "Test page"]],
				)
				// Nothing to acknowledge and nothing to open: no page category, no incident, no card.
				assert.deepStrictEqual(
					[sent[0]?.category, sent[0]?.data.maple_kind, sent[0]?.data.maple_incident_id],
					[undefined, "test_page", undefined],
				)
				assert.deepStrictEqual(live.pushes, [])
			}).pipe(
				Effect.provide(
					makeLayer(
						[
							device(1, { preferences: muted }),
							device(2, { userId: OTHER }),
							device(3, { enabled: false }),
						],
						() => ({ outcome: "sent", apnsId: null }),
						sent,
						[],
						true,
						live,
					),
				),
			)
		},
	)

	it.effect(
		"pages only someone who still reads telemetry, and keeps paging when the directory cannot say",
		() => {
			const sent: Array<ApnsPush> = []
			const UNREADABLE = Schema.decodeSync(UserId)("user_clerk_down")
			const directory = Layer.mock(OrgMembershipService)({
				directory: "clerk",
				verify: (userId, orgId) =>
					userId === UNREADABLE
						? Effect.fail(new AuthorizationUnavailableError({ message: "Clerk is down" }))
						: Effect.succeedSome({
								orgId,
								role: Schema.decodeSync(RoleName)("org:custom"),
								customPermissions: ["billing:manage"],
							}),
			})
			return Effect.gen(function* () {
				const push = yield* MobilePushService
				// The banner carries what the rule measured, so it follows the same rule as an incident push.
				const refused = yield* push.pageMember(page)
				assert.deepStrictEqual([refused.sent, sent.length], [0, 0])
				// An outage must not silence a page.
				const kept = yield* push.pageMember({ ...page, userId: UNREADABLE })
				assert.deepStrictEqual([kept.sent, Arr.map(sent, (one) => one.deviceToken)], [1, ["token-2"]])
			}).pipe(
				Effect.provide(
					makeLayer(
						[device(1), device(2, { userId: UNREADABLE })],
						() => ({ outcome: "sent", apnsId: null }),
						sent,
						[],
						true,
						undefined,
						undefined,
						undefined,
						directory,
					),
				),
			)
		},
	)

	it.effect("switches off a phone Apple says is gone, and reports that nothing landed", () => {
		const deviceWrites: Array<string> = []
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			const summary = yield* push.pageMember(page)
			assert.deepStrictEqual(summary, {
				sent: 0,
				failed: 0,
				unregistered: 1,
				skipped: 0,
				configured: true,
			})
			assert.deepStrictEqual(deviceWrites, [
				`disable:${ORG}:${deviceId(1)}:Unregistered`,
				`pushed:${ORG}:`,
			])
		}).pipe(
			Effect.provide(
				makeLayer(
					[device(1)],
					() => ({ outcome: "unregistered", reason: "Unregistered" }),
					[],
					deviceWrites,
				),
			),
		)
	})

	it.effect("counts a device read that failed as a failed page, not as no phone", () => {
		const sent: Array<ApnsPush> = []
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			// Failed, so the page is tried again once the read works; "no phone" would settle it.
			assert.deepStrictEqual(yield* push.pageMember(page), {
				sent: 0,
				failed: 1,
				unregistered: 0,
				skipped: 0,
				configured: true,
			})
			assert.lengthOf(sent, 0)
		}).pipe(Effect.provide(makeLayer(null, () => ({ outcome: "sent", apnsId: null }), sent, [])))
	})

	it.effect("sends nothing for a member without a phone, or without APNs credentials", () => {
		const sent: Array<ApnsPush> = []
		const none = { sent: 0, failed: 0, unregistered: 0, skipped: 0 }
		const withoutPhone = Effect.gen(function* () {
			const push = yield* MobilePushService
			assert.deepStrictEqual(yield* push.pageMember(page), { ...none, configured: true })
		}).pipe(
			Effect.provide(
				makeLayer(
					[device(2, { userId: OTHER })],
					() => ({ outcome: "sent", apnsId: null }),
					sent,
					[],
				),
			),
		)
		const unconfigured = Effect.gen(function* () {
			const push = yield* MobilePushService
			// Told apart from a member without a phone: this one has one, the deployment cannot push.
			assert.deepStrictEqual(yield* push.pageMember(page), { ...none, configured: false })
		}).pipe(
			Effect.provide(
				makeLayer([device(1)], () => ({ outcome: "sent", apnsId: null }), sent, [], false),
			),
		)
		return Effect.gen(function* () {
			yield* withoutPhone
			yield* unconfigured
			assert.lengthOf(sent, 0)
		})
	})
})

describe("buildLiveActivitySeries", () => {
	it("puts the checks oldest-first and appends the value that fired this push", () => {
		// `listRuleChecks` returns newest first, and the check that just fired is
		// usually still in flight through the ingest pipeline — so the current
		// value has to be appended or the chart lags the number beside it.
		expect(buildLiveActivitySeries(event({ value: 0.091 }), [0.074, 0.052, 0.031])).toEqual([
			0.031, 0.052, 0.074, 0.091,
		])
	})

	it("keeps the last twelve points and drops non-finite ones", () => {
		const many = Array.from({ length: 40 }, (_, index) => index)
		const series = buildLiveActivitySeries(event({ value: 99 }), many.slice().reverse())
		expect(series).toHaveLength(12)
		expect(series.at(-1)).toBe(99)
		expect(series.at(0)).toBe(29)
		expect(buildLiveActivitySeries(event({ value: 1 }), [Number.NaN, 2])).toEqual([2, 1])
	})

	it("is just the value when there is no history, and empty when there is neither", () => {
		expect(buildLiveActivitySeries(event({ value: 0.09 }), [])).toEqual([0.09])
		expect(buildLiveActivitySeries(event({ value: null }), [])).toEqual([])
	})
})

describe("MobilePushService live activities", () => {
	it.effect("starts one on every phone with a push-to-start token when a critical incident opens", () => {
		const live: LiveActivityRecorder = { pushes: [], ended: [] }
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			yield* push.notifyIncident(event({ recentValues: Effect.succeed([0.074, 0.052, 0.031]) }))
			assert.deepStrictEqual(
				Arr.map(live.pushes, (p) => [p.pushToken, p.event, p.environment]),
				[
					["start-1", "start", "production"],
					["start-3", "start", "sandbox"],
				],
			)
			const first = at(live.pushes, 0)
			assert.strictEqual(first.attributesType, "IncidentActivityAttributes")
			// The start carries the incident's banner text: ActivityKit starts nothing without it.
			assert.deepStrictEqual(first.alert, renderIncidentPush(event()).alert)
			assert.deepStrictEqual(first.attributes, {
				incident_id: encodePublicId("inc", "inc-1"),
				rule_name: "Checkout error rate",
				service: "checkout-api",
				signal_label: "Error Rate",
				// Epoch seconds, never an ISO string — ActivityKit decodes this
				// dictionary with a plain JSONDecoder.
				started_at: first.attributes!.started_at,
				organization_id: ORG,
			})
			assert.strictEqual(typeof first.attributes!.started_at, "number")
			assert.deepStrictEqual(
				{ ...first.contentState, updated_at: 0 },
				{
					value: "9.1%",
					threshold: "> 5%",
					status: "firing",
					updated_at: 0,
					// The chart: recent checks oldest-first, then the current value.
					series: [0.031, 0.052, 0.074, 0.091],
					// Raw, not formatted — the sparkline rules it off in the series' units.
					threshold_value: 0.05,
				},
			)
		}).pipe(
			Effect.provide(
				makeLayer(
					[
						device(1),
						// Opted out of critical pushes: no banner, and no Lock Screen.
						device(2, { preferences: { ...device(2).preferences, criticalIncidents: false } }),
						device(3, { environment: "sandbox" }),
						// iOS with Live Activities switched off.
						device(4, { liveActivityStartToken: null }),
					],
					() => ({ outcome: "sent", apnsId: null }),
					[],
					[],
					true,
					live,
				),
			),
		)
	})

	it.effect("never lets the chart read fail the push", () => {
		const live: LiveActivityRecorder = { pushes: [], ended: [] }
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			yield* push.notifyIncident(event({ recentValues: Effect.die("the warehouse is having a day") }))
			// Started anyway, with just the current value as the series.
			assert.deepStrictEqual(
				Arr.map(live.pushes, (p) => p.event),
				["start"],
			)
			assert.deepStrictEqual(at(live.pushes, 0).contentState.series, [0.091])
		}).pipe(
			Effect.provide(
				makeLayer([device(1)], () => ({ outcome: "sent", apnsId: null }), [], [], true, live),
			),
		)
	})

	it.effect("leaves the Lock Screen alone for a warning", () => {
		const live: LiveActivityRecorder = { pushes: [], ended: [] }
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			yield* push.notifyIncident(event({ severity: "warning" }))
			assert.strictEqual(live.pushes.length, 0)
		}).pipe(
			Effect.provide(
				makeLayer([device(1)], () => ({ outcome: "sent", apnsId: null }), [], [], true, live),
			),
		)
	})

	it.effect("updates the running activities on a renotify and ends them on a resolve", () => {
		const live: LiveActivityRecorder = { pushes: [], ended: [] }
		const running = [activity(1)]
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			yield* push.notifyIncident(event({ eventType: "renotify" }))
			assert.deepStrictEqual(
				Arr.map(live.pushes, (p) => [p.pushToken, p.event, p.dismissAfterSeconds]),
				[["update-1", "update", undefined]],
			)
			assert.deepStrictEqual(live.ended, [])

			yield* push.notifyIncident(event({ eventType: "resolve", value: 0.012 }))
			const end = at(live.pushes, 1)
			assert.strictEqual(end.event, "end")
			assert.strictEqual(end.contentState.status, "resolved")
			assert.strictEqual(end.contentState.value, "1.2%")
			// The activity clears itself rather than sitting there resolved forever.
			assert.strictEqual(end.dismissAfterSeconds, 5 * 60)
			assert.deepStrictEqual(live.ended, ["act-1:incident_resolved"])
		}).pipe(
			Effect.provide(
				makeLayer(
					[device(1)],
					() => ({ outcome: "sent", apnsId: null }),
					[],
					[],
					true,
					live,
					running,
				),
			),
		)
	})

	it.effect("closes the row when the user dismissed the activity", () => {
		const live: LiveActivityRecorder = { pushes: [], ended: [] }
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			yield* push.notifyIncident(event({ eventType: "renotify" }))
			assert.deepStrictEqual(live.ended, ["act-1:Unregistered"])
		}).pipe(
			Effect.provide(
				makeLayer(
					[device(1)],
					() => ({ outcome: "sent", apnsId: null }),
					[],
					[],
					true,
					live,
					[activity(1)],
					() => ({ outcome: "unregistered", reason: "Unregistered" }),
				),
			),
		)
	})

	it.effect("still ends the activity when nobody wants the resolve notification", () => {
		const live: LiveActivityRecorder = { pushes: [], ended: [] }
		const quiet = device(1, {
			preferences: { ...device(1).preferences, resolvedIncidents: false },
		})
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			const summary = yield* push.notifyIncident(event({ eventType: "resolve" }))
			assert.deepStrictEqual(summary, { sent: 0, failed: 0, unregistered: 0, skipped: 1 })
			assert.deepStrictEqual(
				Arr.map(live.pushes, (p) => p.event),
				["end"],
			)
		}).pipe(
			Effect.provide(
				makeLayer([quiet], () => ({ outcome: "sent", apnsId: null }), [], [], true, live, [
					activity(1),
				]),
			),
		)
	})
})

describe("MobilePushService widget refresh", () => {
	it.effect("wakes every registered phone, silently, collapsed per organization", () => {
		background.length = 0
		const sent: Array<ApnsPush> = []
		const devices = [
			device(1),
			// Preferences say which events are worth *interrupting* someone for. A
			// widget refresh interrupts nobody, so it goes to this phone too.
			device(2, { preferences: { ...device(2).preferences, criticalIncidents: false } }),
			device(3, { environment: "sandbox" }),
		]
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			const summary = yield* push.refreshWidgets(ORG, "manual")
			assert.deepStrictEqual(summary, { sent: 3, failed: 0, unregistered: 0, skipped: 0 })
			assert.deepStrictEqual(
				Arr.map(background, (p) => [p.deviceToken, p.environment, p.collapseId]),
				[
					["token-1", "production", `widget-refresh:${ORG}`],
					["token-2", "production", `widget-refresh:${ORG}`],
					["token-3", "sandbox", `widget-refresh:${ORG}`],
				],
			)
			assert.deepStrictEqual(at(background, 0).data, {
				maple_kind: "widget_refresh",
				maple_org_id: ORG,
				maple_reason: "manual",
			})
		}).pipe(Effect.provide(makeLayer(devices, () => ({ outcome: "sent", apnsId: null }), sent, [])))
	})

	it.effect("sends nothing when APNs is not configured", () => {
		background.length = 0
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			const summary = yield* push.refreshWidgets(ORG, "manual")
			assert.deepStrictEqual(summary, { sent: 0, failed: 0, unregistered: 0, skipped: 0 })
			assert.strictEqual(background.length, 0)
		}).pipe(
			Effect.provide(makeLayer([device(1)], () => ({ outcome: "sent", apnsId: null }), [], [], false)),
		)
	})

	it.effect("rides along with an incident that actually pushed", () => {
		background.length = 0
		const sent: Array<ApnsPush> = []
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			yield* push.notifyIncident(event())
			assert.strictEqual(background.length, 1)
			assert.strictEqual(at(background, 0).data.maple_reason, "incident_trigger")
		}).pipe(Effect.provide(makeLayer([device(1)], () => ({ outcome: "sent", apnsId: null }), sent, [])))
	})

	it.effect("never lets somebody trying a rule out refresh real Home Screens", () => {
		background.length = 0
		const sent: Array<ApnsPush> = []
		return Effect.gen(function* () {
			const push = yield* MobilePushService
			yield* push.notifyIncident(event({ eventType: "test" }))
			assert.strictEqual(background.length, 0)
		}).pipe(Effect.provide(makeLayer([device(1)], () => ({ outcome: "sent", apnsId: null }), sent, [])))
	})
})
