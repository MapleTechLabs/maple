import type { OrgId, UserId } from "@maple/domain/http"
import { PublicIdPrefixes, encodePublicId } from "@maple/domain/http/v2"
import { AuthorizationUnavailableError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { membershipGrants } from "@maple/auth"
import { Array as Arr, Cause, Context, Duration, Effect, Layer, Number as Num, Option } from "effect"
import {
	ApnsClient,
	type ApnsAlert,
	type ApnsError,
	type ApnsPush,
	type ApnsSendResult,
} from "@maple/backend-platform/Apns"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { OrgMembershipService } from "@maple/backend-core/auth/OrgMembershipService"
import { LiveActivitiesService } from "./LiveActivitiesService"
import { MobileDevicesService, type MobileDevice } from "./MobileDevicesService"
import { makeLiveActivitySync, TRIGGER_START_IN_FLIGHT_MS } from "./live-activity-sync"
import {
	PAGE_NOTIFICATION_CATEGORY,
	buildLiveActivitySeries,
	renderDigestPush,
	renderIncidentPush,
	renderLiveActivityAttributes,
	renderLiveActivityState,
	shouldPushRenotify,
	threadIdFor,
	wantsEvent,
	type IncidentDigestPushEvent,
	type IncidentPushEvent,
	type LiveActivityPayload,
	type LiveActivitySubject,
	type MemberPagePush,
	type MemberPageSummary,
	type MobilePushSummary,
	type ResolvedAfterHold,
} from "./mobile-push-render"

export {
	PAGE_NOTIFICATION_CATEGORY,
	buildLiveActivitySeries,
	renderDigestPush,
	renderIncidentPush,
	renderLiveActivityAttributes,
	renderLiveActivityState,
	shouldPushRenotify,
}
export type {
	IncidentDigestPushEvent,
	IncidentPushEvent,
	LiveActivityPayload,
	LiveActivitySubject,
	MemberPagePush,
	MemberPageSummary,
	MobilePushSummary,
	ResolvedAfterHold,
}

/**
 * Fans an alert event out to the phones registered in the organization.
 *
 * Independent of the rule's destinations on purpose: a rule with no chat
 * channel still reaches the people who installed the app, and a person's
 * phone follows them rather than the rule. Best-effort — every failure is a
 * log line and a metric, never an error on the scheduler tick that produced
 * the event.
 */

/**
 * A best-effort write that must not fail the tick, but must not vanish either.
 *
 * These are all bookkeeping that runs *after* the push has gone out, so there
 * is nothing useful to do about a failure inside the tick — but a bare
 * `Effect.ignore` costs the docstring's promise above. A dropped `markPushed`
 * buzzes the same phone about the same incident on the next tick; a dropped
 * `disable` keeps pushing a token Apple has already called dead; a dropped
 * `activities.end` leaves a Lock Screen row that gets retried forever. Each one
 * is invisible without this.
 *
 * Interrupts stay quiet: a cron isolate torn down mid-tick is not a failure,
 * and the tick reruns anyway.
 */
const ignoreLogged =
	(message: string, annotations: Record<string, unknown>) =>
	<A, E>(effect: Effect.Effect<A, E>): Effect.Effect<void> =>
		effect.pipe(
			Effect.tapCause((cause) =>
				Cause.hasInterruptsOnly(cause)
					? Effect.void
					: Effect.logWarning(message).pipe(
							Effect.annotateLogs({ ...annotations, cause: summarizeCause(cause) }),
						),
			),
			Effect.ignore,
		)

export interface MobilePushServiceApi {
	readonly notifyIncident: (event: IncidentPushEvent) => Effect.Effect<MobilePushSummary>
	readonly notifyIncidentDigest: (event: IncidentDigestPushEvent) => Effect.Effect<MobilePushSummary>
	/**
	 * A page to one person's own phones, from an escalation step. It is not filtered by their
	 * notification preferences: those tune what the org's incidents tell them, a page is for them.
	 */
	readonly pageMember: (page: MemberPagePush) => Effect.Effect<MemberPageSummary>
	/** A test page to the caller's own phones, delivered the way a real page is. */
	readonly testPage: (orgId: OrgId, userId: UserId) => Effect.Effect<MemberPageSummary>
	/**
	 * Wake the organization's phones so their Home Screen widgets can refresh.
	 *
	 * Silent — `content-available` and nothing else. It is not a notification
	 * and must never look like one: the user did not ask to be told anything,
	 * they asked for a widget that is not hours out of date.
	 */
	readonly refreshWidgets: (orgId: OrgId, reason: string) => Effect.Effect<MobilePushSummary>
}

const SEND_CONCURRENCY = 8
/** What a send falls back to when the device list could not be read. */
const NO_DEVICES: ReadonlyArray<MobileDevice> = []
/** How long a push waits on one device owner's role before sending anyway. */
const OWNER_LOOKUP_TIMEOUT = Duration.seconds(2)
const SEND_TIMEOUT = Duration.seconds(8)

export class MobilePushService extends Context.Service<MobilePushService, MobilePushServiceApi>()(
	"@maple/backend/services/push/MobilePushService",
	{
		make: Effect.gen(function* () {
			const apns = yield* ApnsClient
			const devices = yield* MobileDevicesService
			const activities = yield* LiveActivitiesService
			const memberships = yield* OrgMembershipService

			const { startLiveActivities, syncLiveActivities } = makeLiveActivitySync({
				apns,
				activities,
				ignoreLogged,
				sendConcurrency: SEND_CONCURRENCY,
				sendTimeout: SEND_TIMEOUT,
			})

			const disableDeadDevice = (orgId: OrgId, device: MobileDevice, reason: string) =>
				devices
					.disable(orgId, device.id, reason, {
						token: device.token,
						environment: device.environment,
						bundleId: device.bundleId,
						updatedAt: device.updatedAtMs,
					})
					.pipe(
						ignoreLogged("Mobile push: could not disable a dead device", {
							orgId,
							deviceId: device.id,
						}),
					)

			/**
			 * Shared APNs fan-out: sends to each target under `SEND_CONCURRENCY` and `SEND_TIMEOUT`,
			 * disables tokens Apple marks dead, optionally logs rejections and records `markPushed`.
			 */
			const dispatchApnsBatch = (
				orgId: OrgId,
				targets: ReadonlyArray<MobileDevice>,
				send: (device: MobileDevice) => Effect.Effect<ApnsSendResult, ApnsError>,
				options: {
					readonly markPushed: boolean
					readonly logRejections: boolean
					readonly catchErrorMessage?: string
				},
			) =>
				Effect.gen(function* () {
					const results = yield* Effect.forEach(
						targets,
						(device) =>
							send(device).pipe(
								Effect.timeout(SEND_TIMEOUT),
								Effect.map((result) => ({ device, result })),
								Effect.catch((error) => {
									const failed = {
										device,
										result: {
											outcome: "failed" as const,
											status: 0,
											reason: error._tag === "TimeoutError" ? "timeout" : error.message,
											retryable: true,
										},
									}
									return options.catchErrorMessage === undefined
										? Effect.succeed(failed)
										: Effect.logWarning(options.catchErrorMessage).pipe(
												Effect.annotateLogs({
													orgId,
													deviceId: device.id,
													error: error.message,
												}),
												Effect.as(failed),
											)
								}),
							),
						{ concurrency: SEND_CONCURRENCY },
					)

					const countOutcome = (outcome: ApnsSendResult["outcome"]) =>
						Arr.filter(results, ({ result }) => result.outcome === outcome).length
					const sent = countOutcome("sent")
					const failed = countOutcome("failed")
					const unregistered = countOutcome("unregistered")

					yield* Effect.forEach(
						results,
						({ device, result }) => {
							switch (result.outcome) {
								case "sent":
									return Effect.void
								case "unregistered":
									return options.logRejections
										? // Loud on purpose: a disabled row is silence on the phone until
											// the app re-registers, and the reason names the fix
											// (`BadDeviceToken` = wrong environment for the token,
											// `DeviceTokenNotForTopic` = a build signed for another app id).
											Effect.logWarning(
												"Mobile push: Apple says the token is dead, disabling device",
											).pipe(
												Effect.annotateLogs({
													orgId,
													deviceId: device.id,
													environment: device.environment,
													bundleId: device.bundleId,
													appVersion: device.appVersion ?? "",
													reason: result.reason,
												}),
												Effect.andThen(
													disableDeadDevice(orgId, device, result.reason),
												),
											)
										: disableDeadDevice(orgId, device, result.reason)
								case "failed":
									return options.logRejections
										? Effect.logWarning("Mobile push: APNs rejected the send").pipe(
												Effect.annotateLogs({
													orgId,
													deviceId: device.id,
													status: result.status,
													reason: result.reason,
													retryable: result.retryable,
												}),
											)
										: Effect.void
							}
						},
						{ discard: true },
					)

					if (options.markPushed) {
						const pushed = Arr.map(
							Arr.filter(results, ({ result }) => result.outcome === "sent"),
							({ device }) => device.id,
						)
						yield* devices.markPushed(orgId, pushed).pipe(
							ignoreLogged("Mobile push: could not record which devices were pushed", {
								orgId,
								deviceCount: pushed.length,
							}),
						)
					}

					return { sent, failed, unregistered }
				})

			/**
			 * The devices whose owner still reads telemetry: a push carries rule names and values. A
			 * demotion deletes the devices outright; this covers the time before it runs (a delayed Clerk
			 * webhook). One cached lookup per owner. A failed lookup keeps the device, so a Clerk outage
			 * cannot silence paging.
			 */
			const ownedByReaders = (orgId: OrgId, listed: ReadonlyArray<MobileDevice>) =>
				memberships.directory === "none"
					? Effect.succeed(listed)
					: Effect.filter(
							Arr.dedupe(Arr.map(listed, (device) => device.userId)),
							(userId) =>
								memberships.verify(userId, orgId).pipe(
									// A slow Clerk must not eat the push's own deadline.
									Effect.timeoutOrElse({
										duration: OWNER_LOOKUP_TIMEOUT,
										orElse: () =>
											Effect.fail(
												new AuthorizationUnavailableError({
													message: "Device owner lookup timed out",
												}),
											),
									}),
									Effect.map(
										Option.exists((membership) =>
											Policy.can(membershipGrants(membership), "telemetry:read"),
										),
									),
									Effect.catch((error) =>
										Effect.as(
											Effect.logWarning(
												"Mobile push: could not read a device owner's role, sending anyway",
											).pipe(Effect.annotateLogs({ orgId, error: error.message })),
											true,
										),
									),
								),
							{ concurrency: SEND_CONCURRENCY },
						).pipe(
							Effect.map((readers) =>
								Arr.filter(listed, (device) => Arr.contains(readers, device.userId)),
							),
						)

			/**
			 * One banner to one person's own phones: the delivery a page and a test page share, so a
			 * test goes exactly the way a page would. Not filtered by notification preferences.
			 */
			const deliverToMember = Effect.fn("MobilePushService.deliverToMember")(function* (
				orgId: OrgId,
				userId: UserId,
				banner: Omit<ApnsPush, "deviceToken" | "environment" | "bundleId">,
			) {
				const empty: MemberPageSummary = {
					sent: 0,
					failed: 0,
					unregistered: 0,
					skipped: 0,
					configured: true,
				}
				const none: ReadonlyArray<MobileDevice> = []
				if (!apns.isConfigured) return { summary: { ...empty, configured: false }, targets: none }
				// A read that failed is not "no phone": the page counts as failed, so it is tried again.
				// The member's own devices only: a page is one person's, whatever the org's size.
				const registered = yield* devices.listForUser(orgId, userId).pipe(
					Effect.map((listed): ReadonlyArray<MobileDevice> | null => listed),
					Effect.catch((error) =>
						Effect.logWarning("Mobile push: could not list devices for a page").pipe(
							Effect.annotateLogs({ orgId, error: error.message }),
							Effect.as(null),
						),
					),
				)
				if (registered === null) {
					yield* Effect.annotateCurrentSpan({ "maple.push.devices_unreadable": true })
					return { summary: { ...empty, failed: 1 }, targets: none }
				}
				// The banner names the rule and what it measured, so someone who no longer reads
				// telemetry is not sent it, as with an incident push.
				const targets = yield* ownedByReaders(
					orgId,
					Arr.filter(registered, (device) => device.enabled),
				)
				yield* Effect.annotateCurrentSpan({ "maple.push.devices": targets.length })
				if (targets.length === 0) return { summary: empty, targets }
				// A token Apple calls dead is switched off, as an incident push does.
				const counts = yield* dispatchApnsBatch(
					orgId,
					targets,
					(device) =>
						apns.send({
							...banner,
							deviceToken: device.token,
							environment: device.environment,
							bundleId: device.bundleId,
						}),
					{
						markPushed: true,
						logRejections: false,
						catchErrorMessage: "Mobile push: a page could not be sent",
					},
				)
				return {
					summary: {
						...counts,
						skipped: 0,
						configured: true,
					} satisfies MemberPageSummary,
					targets,
				}
			})

			const pageMember = Effect.fn("MobilePushService.pageMember")(function* (page: MemberPagePush) {
				yield* Effect.annotateCurrentSpan({
					orgId: page.orgId,
					"maple.alert.rule_id": page.ruleId,
					"maple.alert.incident_id": page.incidentId,
				})
				const pageAlert: ApnsAlert = {
					title: page.title,
					...Option.match(Option.fromUndefinedOr(page.subtitle), {
						onNone: () => undefined,
						onSome: (subtitle) => ({ subtitle }),
					}),
					body: page.body,
				}
				const { summary, targets } = yield* deliverToMember(page.orgId, page.userId, {
					alert: pageAlert,
					interruptionLevel: "time-sensitive",
					priority: 10,
					collapseId: page.collapseId,
					category: PAGE_NOTIFICATION_CATEGORY,
					// With the rule's other banners, as an incident push threads them.
					threadId: page.ruleId,
					data: {
						maple_kind: "alert_incident",
						maple_event: "page",
						maple_incident_id: encodePublicId(PublicIdPrefixes.alertIncident, page.incidentId),
						maple_rule_id: encodePublicId(PublicIdPrefixes.alertRule, page.ruleId),
						maple_org_id: page.orgId,
						maple_url: page.linkUrl,
					},
				})
				// The card that carries Acknowledge, on every phone that is not already showing one for
				// this incident. A critical incident that just opened sent its own card to the phones
				// that take those; a second start would leave a card nothing ever ends.
				const startInFlight =
					page.severity === "critical" && page.openForMs < TRIGGER_START_IN_FLIGHT_MS
				const starters = Arr.flatMap(targets, (device) =>
					device.liveActivityStartToken !== null &&
					!(startInFlight && device.preferences.criticalIncidents)
						? [{ device, startToken: device.liveActivityStartToken }]
						: [],
				)
				if (page.liveActivity !== undefined && starters.length > 0) {
					const showing = yield* activities.listActive(page.orgId, page.incidentId).pipe(
						Effect.map((running) => new Set(Arr.map(running, (one) => one.deviceId))),
						Effect.catch((error) =>
							Effect.logWarning("Live Activity: could not list running activities").pipe(
								Effect.annotateLogs({ orgId: page.orgId, error: error.message }),
								Effect.as(new Set<string>()),
							),
						),
					)
					yield* startLiveActivities(
						Arr.filter(starters, ({ device }) => !showing.has(device.id)),
						page.liveActivity,
						pageAlert,
						{ orgId: page.orgId, incidentId: page.incidentId },
					)
				}
				return summary
			})

			/**
			 * A page with nothing behind it, to the caller's own phones, so they can see that one
			 * reaches them. Sent as a page is (time sensitive, top priority) and saying it is a test.
			 */
			const testPage = Effect.fn("MobilePushService.testPage")(function* (
				orgId: OrgId,
				userId: UserId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const { summary } = yield* deliverToMember(orgId, userId, {
					alert: {
						title: "Test page",
						body: "This is how a page from Maple reaches this phone. Nothing is wrong.",
					},
					interruptionLevel: "time-sensitive",
					priority: 10,
					collapseId: `test-page:${userId}`,
					data: { maple_kind: "test_page", maple_org_id: orgId },
				})
				return summary
			})

			/**
			 * The widgets' half of an incident.
			 *
			 * A Home Screen widget refreshes itself when WidgetKit wakes it, which
			 * is on a budget derived from how often it is looked at — somewhere
			 * between twenty and sixty times a day for a widget in use. That is
			 * good enough for "how is the fleet doing" and much too slow for "an
			 * incident just opened", which is the one moment the numbers on a Lock
			 * Screen are most wrong.
			 *
			 * So an incident sends one background wake-up per phone. The app is
			 * given a few seconds, reloads the timelines, and the widget fetches.
			 *
			 * Three limits worth stating plainly, because this looks more powerful
			 * than it is:
			 *
			 * - **It is a hint.** iOS throttles background pushes on an
			 *   unpublished schedule and drops them freely. Nothing may depend on
			 *   one arriving; the widget's own refresh is the mechanism, and this
			 *   only makes it timely.
			 * - **It reaches only phones that accepted notifications.** A device
			 *   row exists because push registration created it, so a user who
			 *   declined alerts and pinned a widget gets the ordinary refresh and
			 *   no wake-up. That is inherent to APNs, not a gap to close here.
			 * - **It rides the alert budget.** This is called from the incident
			 *   fan-out, which is already bounded per tick and per rule, so a
			 *   forty-service breakage cannot turn into forty wake-ups.
			 *
			 * Every device the organization has, not just the ones that wanted the
			 * banner: notification preferences say which events are worth
			 * interrupting someone for, and a widget refresh interrupts nobody.
			 */
			const refreshWidgets = Effect.fn("MobilePushService.refreshWidgets")(function* (
				orgId: OrgId,
				reason: string,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.push.reason": reason })
				const empty: MobilePushSummary = { sent: 0, failed: 0, unregistered: 0, skipped: 0 }
				if (!apns.isConfigured) return empty

				const registered = yield* devices
					.listForOrg(orgId)
					.pipe(
						Effect.catch((error) =>
							Effect.logWarning(
								"Mobile push: could not list devices for a widget refresh",
							).pipe(
								Effect.annotateLogs({ orgId, error: error.message }),
								Effect.as(NO_DEVICES),
							),
						),
					)
				if (registered.length === 0) return empty

				// A failed wake-up is quieter than the alert path on purpose: nobody is
				// waiting on this, and it costs a widget some freshness, not a missed page.
				const { sent, failed, unregistered } = yield* dispatchApnsBatch(
					orgId,
					registered,
					(device) =>
						apns.sendBackground({
							deviceToken: device.token,
							environment: device.environment,
							bundleId: device.bundleId,
							// One pending wake-up per organization is all anyone
							// needs: they all mean the same thing, and the widget
							// re-reads everything when it refreshes.
							collapseId: `widget-refresh:${orgId}`,
							// A wake-up that arrives after the numbers have moved on
							// again is a wasted radio.
							expiresInSeconds: 600,
							data: {
								maple_kind: "widget_refresh",
								maple_org_id: orgId,
								maple_reason: reason,
							},
						}),
					{ markPushed: false, logRejections: false },
				)
				yield* Effect.annotateCurrentSpan({
					"maple.push.sent": sent,
					"maple.push.failed": failed,
					"maple.push.unregistered": unregistered,
				})
				// Nothing is `skipped` here — preferences do not apply to a refresh.
				return { sent, failed, unregistered, skipped: 0 }
			})

			const notifyIncident = Effect.fn("MobilePushService.notifyIncident")(function* (
				event: IncidentPushEvent,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId: event.orgId,
					"maple.alert.rule_id": event.ruleId,
					"maple.alert.incident_id": event.incidentId,
					"maple.push.event_type": event.eventType,
				})
				const empty: MobilePushSummary = { sent: 0, failed: 0, unregistered: 0, skipped: 0 }

				// Not configured is the normal state for self-hosted and for every
				// stage without Apple credentials — quiet, not a warning.
				if (!apns.isConfigured) return empty

				const listed = yield* devices.listForOrg(event.orgId).pipe(
					Effect.map((found): ReadonlyArray<MobileDevice> | null => found),
					Effect.catch((error) =>
						Effect.logWarning("Mobile push: could not list devices").pipe(
							Effect.annotateLogs({ orgId: event.orgId, error: error.message }),
							Effect.as(null),
						),
					),
				)
				if (listed === null) {
					yield* Effect.annotateCurrentSpan({ "maple.push.devices_unreadable": true })
					return empty
				}
				const registered = yield* ownedByReaders(event.orgId, listed)
				// A repeat that has not reached the next rung of the escalation
				// ladder still updates the Lock Screen below, but sends no banner.
				const escalates = event.eventType !== "renotify" || shouldPushRenotify(event)
				const targets = escalates ? Arr.filter(registered, (device) => wantsEvent(device, event)) : []
				const skipped = Num.subtract(listed.length, targets.length)
				yield* Effect.annotateCurrentSpan({ "maple.push.escalates": escalates })
				if (targets.length === 0) {
					// Nobody wants the banner, but an activity already on someone's
					// Lock Screen still has to be updated or ended — a resolve with
					// `resolved_incidents` off is exactly this case.
					yield* syncLiveActivities(event, registered).pipe(
						ignoreLogged("Mobile push: Live Activity sync failed", {
							orgId: event.orgId,
							incidentId: event.incidentId,
						}),
					)
					return { ...empty, skipped }
				}

				const rendered = renderIncidentPush(event)
				const { sent, failed, unregistered } = yield* dispatchApnsBatch(
					event.orgId,
					targets,
					(device) =>
						apns.send({
							deviceToken: device.token,
							environment: device.environment,
							bundleId: device.bundleId,
							alert: rendered.alert,
							interruptionLevel: rendered.interruptionLevel,
							priority: rendered.priority,
							// One incident stream = one notification on the device;
							// a renotify or resolve replaces the trigger.
							collapseId: event.dedupeKey,
							threadId: threadIdFor(event),
							sound: rendered.sound,
							data: {
								maple_kind: "alert_incident",
								maple_event: event.eventType,
								// The phone hands this straight back to `GET
								// /v2/alerts/incidents/{id}`, which only accepts the
								// `inc_…` public form — the internal id 400s and the
								// tapped notification lands on an error screen.
								maple_incident_id: encodePublicId(
									PublicIdPrefixes.alertIncident,
									event.incidentId,
								),
								maple_rule_id: encodePublicId(PublicIdPrefixes.alertRule, event.ruleId),
								maple_org_id: event.orgId,
								maple_url: event.linkUrl,
							},
						}),
					{ markPushed: true, logRejections: true },
				)
				// After the notifications, and never in front of them: a Lock Screen
				// activity is the follow-up to the buzz, not a replacement for it.
				yield* syncLiveActivities(event, registered).pipe(
					ignoreLogged("Mobile push: Live Activity sync failed", {
						orgId: event.orgId,
						incidentId: event.incidentId,
					}),
				)
				// Last, and silent. A `test` is somebody trying a rule out — it must
				// not make real Home Screens re-fetch — and a `renotify` that did
				// not escalate is the same numbers again, which the widget's own
				// refresh already covers.
				if (event.eventType !== "test" && escalates) {
					yield* refreshWidgets(event.orgId, `incident_${event.eventType}`).pipe(
						ignoreLogged("Mobile push: widget refresh failed", {
							orgId: event.orgId,
							incidentId: event.incidentId,
						}),
					)
				}
				yield* Effect.annotateCurrentSpan({
					"maple.push.sent": sent,
					"maple.push.failed": failed,
					"maple.push.unregistered": unregistered,
				})
				return { sent, failed, unregistered, skipped }
			})

			const notifyIncidentDigest = Effect.fn("MobilePushService.notifyIncidentDigest")(function* (
				event: IncidentDigestPushEvent,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId: event.orgId,
					"maple.alert.rule_id": event.ruleId,
					"maple.push.suppressed": event.suppressed,
				})
				const empty: MobilePushSummary = { sent: 0, failed: 0, unregistered: 0, skipped: 0 }
				if (!apns.isConfigured) return empty

				const listed = yield* devices.listForOrg(event.orgId).pipe(
					Effect.map((found): ReadonlyArray<MobileDevice> | null => found),
					Effect.catch((error) =>
						Effect.logWarning("Mobile push: could not list devices").pipe(
							Effect.annotateLogs({ orgId: event.orgId, error: error.message }),
							Effect.as(null),
						),
					),
				)
				if (listed === null) {
					yield* Effect.annotateCurrentSpan({ "maple.push.devices_unreadable": true })
					return empty
				}
				const registered = yield* ownedByReaders(event.orgId, listed)
				const targets = Arr.filter(registered, (device) =>
					event.severity === "critical"
						? device.preferences.criticalIncidents
						: device.preferences.warningIncidents,
				)
				const skipped = Num.subtract(listed.length, targets.length)
				if (targets.length === 0) return { ...empty, skipped }

				const rendered = renderDigestPush(event)
				const { sent, failed, unregistered } = yield* dispatchApnsBatch(
					event.orgId,
					targets,
					(device) =>
						apns.send({
							deviceToken: device.token,
							environment: device.environment,
							bundleId: device.bundleId,
							alert: rendered.alert,
							interruptionLevel: rendered.interruptionLevel,
							priority: rendered.priority,
							// One digest per rule per tick, replacing the previous one:
							// a rule breaking group after group must not itself become
							// the storm the digest exists to prevent.
							collapseId: `${event.orgId}:${event.ruleId}:digest`,
							threadId: event.ruleId,
							data: {
								maple_kind: "alert_rule_digest",
								maple_rule_id: encodePublicId(PublicIdPrefixes.alertRule, event.ruleId),
								maple_org_id: event.orgId,
								maple_url: event.linkUrl,
							},
						}),
					{ markPushed: true, logRejections: true },
				)
				return {
					sent,
					failed,
					unregistered,
					skipped,
				}
			})

			return {
				notifyIncident,
				notifyIncidentDigest,
				pageMember,
				testPage,
				refreshWidgets,
			} satisfies MobilePushServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				ApnsClient.layer,
				LiveActivitiesService.layer,
				MobileDevicesService.layer,
				OrgMembershipService.layer,
			),
		),
	)
}
