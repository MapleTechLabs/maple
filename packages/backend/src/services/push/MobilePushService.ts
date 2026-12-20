import type {
	AlertComparator,
	AlertEventType,
	AlertIncidentHoldReason,
	AlertSeverity,
	AlertSignalType,
	OrgId,
	UserId,
} from "@maple/domain/http"
import { PublicIdPrefixes, encodePublicId } from "@maple/domain/http/v2"
import { AuthorizationUnavailableError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { membershipGrants } from "@maple/auth"
import {
	Number as Num,
	Cause,
	Clock,
	Context,
	Duration,
	Effect,
	Layer,
	Option,
	Array as Arr,
	String as Str,
} from "effect"
import { ApnsClient, type ApnsAlert, type ApnsPush } from "@maple/backend/platform/Apns"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import {
	displayGroup,
	formatObservedSummary,
	formatSignalMetric,
	formatThresholdSummary,
	formatWindow,
	truncate,
	uptimeSummaryLine,
	anomalySummaryLine,
} from "@maple/backend/services/alerts/alert-formatting"
import type { SignalDisplay } from "@maple/backend/services/alerts/alert-signal-display"
import { SILENT_GROUP_RESOLVE_DETAIL } from "@maple/backend/services/alerts/delivery/resolution-notes"
import { OrgMembershipService } from "@maple/backend/services/auth/OrgMembershipService"
import { LiveActivitiesService, type LiveActivity } from "./LiveActivitiesService"
import { MobileDevicesService, type MobileDevice } from "./MobileDevicesService"
import { UPTIME_CERTIFICATE_GROUP_KEY } from "@maple/domain/uptime"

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

export interface ResolvedAfterHold {
	readonly reason: AlertIncidentHoldReason
	readonly heldForMs: number
}

export interface IncidentPushEvent {
	readonly orgId: OrgId
	readonly eventType: AlertEventType
	readonly incidentId: string
	readonly ruleId: string
	readonly ruleName: string
	readonly severity: AlertSeverity
	readonly signalType: AlertSignalType
	readonly signalDisplay: SignalDisplay
	readonly comparator: AlertComparator
	readonly threshold: number
	readonly thresholdUpper: number | null
	readonly value: number | null
	/** Uptime rules only: the failing check's error. */
	readonly detail?: string | null
	/** A resolve no check asked for (by hand, rule deleted): said in place of a recovery. */
	readonly resolutionNote?: string | null
	readonly groupKey: string | null
	/** Shown in place of the group key when set, e.g. an anomaly's "checkout (production)". */
	readonly groupLabel?: string | null
	readonly serviceNames: ReadonlyArray<string>
	readonly windowMinutes: number
	readonly dedupeKey: string
	/** Milliseconds the incident had been open when this event fired; null when unknown. */
	readonly openForMs: number | null
	/**
	 * How long the incident had been open at the *previous* notification for it,
	 * null when this is the first. Together with `openForMs` it says which slice
	 * of the incident's life this renotify covers, which is what the escalation
	 * ladder below is a function of — see `shouldPushRenotify`.
	 */
	readonly previousNotifiedOpenForMs?: number | null
	/**
	 * On a resolve: the hold this resolve ends, when the incident spent its
	 * last stretch waiting on telemetry rather than observing recovery. The
	 * banner then says the breach stopped appearing rather than "back to X",
	 * because no recovered value was ever measured.
	 */
	readonly resolvedAfterHold?: ResolvedAfterHold | null
	/**
	 * Recent observed values for this rule and group, newest first — the shape
	 * the Lock Screen sparkline draws.
	 *
	 * Deliberately an unevaluated Effect: reading it is a warehouse query, and
	 * only a critical incident on a phone that can run Live Activities ever uses
	 * it. Passing the values eagerly would bill that query for every incident in
	 * every org, almost always to throw the result away.
	 */
	readonly recentValues?: Effect.Effect<ReadonlyArray<number>> | undefined
	readonly linkUrl: string
}

export interface MobilePushSummary {
	readonly sent: number
	readonly failed: number
	readonly unregistered: number
	readonly skipped: number
}

/**
 * One push standing in for the incidents a rule opened past its per-tick share.
 * Sent once, after the tick, instead of the banners it replaces.
 */
export interface IncidentDigestPushEvent {
	readonly orgId: OrgId
	readonly ruleId: string
	readonly ruleName: string
	readonly severity: AlertSeverity
	/** How many incidents for this rule went unsent. Always at least one. */
	readonly suppressed: number
	readonly linkUrl: string
}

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

/** What a page to one member's phones came to. */
export interface MemberPageSummary extends MobilePushSummary {
	/** False on a deployment without push credentials: nothing was tried, whatever phones exist. */
	readonly configured: boolean
}

/** An escalation step's page to one member. */
export interface MemberPagePush {
	readonly orgId: OrgId
	readonly userId: UserId
	readonly incidentId: string
	readonly ruleId: string
	readonly title: string
	/** The group or service that breached, when the rule watches several. */
	readonly subtitle?: string | undefined
	readonly body: string
	readonly linkUrl: string
	/** One notification per incident on the phone: a later step's page replaces this one. */
	readonly collapseId: string
	readonly severity: AlertSeverity
	/** How long the incident has been open, which tells a first page from a later step's. */
	readonly openForMs: number
	/**
	 * The Lock Screen card for the incident, started on the member's phones with the page. Left
	 * out when there is nothing to draw one from.
	 */
	readonly liveActivity?: LiveActivityPayload | undefined
}

/** A Live Activity's two halves as the phone decodes them: what the incident is, and its numbers. */
export interface LiveActivityPayload {
	readonly attributes: Record<string, unknown>
	readonly contentState: Record<string, unknown>
}

/** What a Live Activity is drawn from: an incident push has all of it, and so does a page. */
export type LiveActivitySubject = Pick<
	IncidentPushEvent,
	| "orgId"
	| "incidentId"
	| "ruleName"
	| "groupKey"
	| "groupLabel"
	| "signalType"
	| "signalDisplay"
	| "serviceNames"
	| "openForMs"
	| "value"
	| "comparator"
	| "threshold"
	| "thresholdUpper"
	| "eventType"
>

/**
 * The notification category of a page. The iOS app registers its Acknowledge action under this
 * exact string (`PushRegistrar.swift`); a rename on one side leaves the banner without a button.
 */
export const PAGE_NOTIFICATION_CATEGORY = "MAPLE_PAGE"

const SEND_CONCURRENCY = 8
/** What a send falls back to when the device list could not be read. */
const NO_DEVICES: ReadonlyArray<MobileDevice> = []
/** How long a push waits on one device owner's role before sending anyway. */
const OWNER_LOOKUP_TIMEOUT = Duration.seconds(2)
const SEND_TIMEOUT = Duration.seconds(8)

/**
 * The `ActivityAttributes` type name in the iOS app. Apple matches the `start`
 * push to a declared activity by this exact string — rename the Swift type and
 * every start push silently does nothing.
 * See `IncidentActivityAttributes.swift`.
 */
const LIVE_ACTIVITY_ATTRIBUTES_TYPE = "IncidentActivityAttributes"

/**
 * How long a Live Activity's content is presented as current. Past it iOS dims
 * the numbers, which is the honest rendering: alert checks run on a schedule,
 * and a value nobody has refreshed in 20 minutes is not "now".
 */
const LIVE_ACTIVITY_STALE_SECONDS = Num.multiply(20, 60)

/**
 * How long after a critical incident opens its own card may still be on the way to a phone. The
 * first page goes out in the same tick, before the phone has reported the card it was sent.
 */
const TRIGGER_START_IN_FLIGHT_MS = Num.multiply(2, 60_000)

/** A resolved incident stays on the Lock Screen briefly, then clears itself. */
const LIVE_ACTIVITY_DISMISS_SECONDS = Num.multiply(5, 60)

const wantsEvent = (device: MobileDevice, event: IncidentPushEvent): boolean => {
	switch (event.eventType) {
		case "resolve":
			return device.preferences.resolvedIncidents
		case "trigger":
		case "renotify":
			return event.severity === "critical"
				? device.preferences.criticalIncidents
				: device.preferences.warningIncidents
		case "test":
		case "acknowledge":
			return false
	}
}

/**
 * How long an incident has been open when a repeat push is worth another
 * interruption: 30m, 1h, 2h, 4h, 8h, then twice a day.
 *
 * A rule renotifies on a fixed interval (30 minutes by default) for as long as
 * it stays breached, and every one of those used to buzz every phone in the
 * org — an incident nobody can fix before the weekend is 48 identical banners.
 * The ladder keeps the early repeats, when the situation is still moving and a
 * reminder is information, and thins out the later ones, when it is not.
 *
 * Nothing is lost by the thinning: the incident stays in Notification Center
 * (every event for it shares one `collapseId`), and on a critical incident the
 * Lock Screen activity goes on refreshing its numbers silently on every
 * renotify.
 */
const RENOTIFY_ESCALATION_MINUTES = [30, 60, 120, 240, 480] as const
/** Past the last rung, one more push every twelve hours. */
const RENOTIFY_TAIL_INTERVAL_MINUTES = 720

const escalationRungsBelow = (openForMs: number): number => {
	const minutes = Num.divideUnsafe(openForMs, 60_000)
	const last = Arr.lastNonEmpty(RENOTIFY_ESCALATION_MINUTES)
	const rungs = Arr.filter(RENOTIFY_ESCALATION_MINUTES, (rung) => minutes >= rung).length
	return minutes >= last
		? Num.sum(
				rungs,
				Math.floor(Num.divideUnsafe(Num.subtract(minutes, last), RENOTIFY_TAIL_INTERVAL_MINUTES)),
			)
		: rungs
}

/**
 * Whether this renotify crosses a rung of the ladder — i.e. whether it is the
 * first repeat since the previous one that reached a new interval.
 *
 * Measured between the two notifications rather than counted, so it holds
 * whatever the rule's renotify interval is and cannot skip a rung when a tick
 * runs late.
 */
export const shouldPushRenotify = (event: IncidentPushEvent): boolean => {
	// Warnings never repeat on a phone. The first banner said what is wrong and
	// the incident is one tap away; a warning that repeats all afternoon is the
	// single loudest source of notification fatigue, and the one people cite
	// when they turn warnings off altogether — losing the first banner too.
	if (event.severity !== "critical") return false
	if (event.openForMs === null) return true
	return escalationRungsBelow(event.openForMs) > escalationRungsBelow(event.previousNotifiedOpenForMs ?? 0)
}

/** Leads the resolve body after a hold: what the telemetry did while we waited. */
const describeHoldForPush = (reason: AlertIncidentHoldReason): string => {
	switch (reason) {
		case "volume_collapsed":
			return "Traffic dropped"
		case "no_data":
			return "Telemetry stopped"
		case "sampling_changed":
			return "Sampling changed"
		case "probe_failed":
			return "Telemetry unverifiable"
	}
}

const humanDuration = (ms: number): string => {
	const minutes = Num.ReducerMax.combine(1, Num.round(Num.divideUnsafe(ms, 60_000), 0))
	if (minutes < 60) return `${minutes}m`
	const hours = Math.floor(Num.divideUnsafe(minutes, 60))
	const rest = Num.remainder(minutes, 60)
	if (hours < 24) return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`
	const days = Math.floor(Num.divideUnsafe(hours, 24))
	return `${days}d ${Num.remainder(hours, 24)}h`
}

/**
 * The card on the phone: **state first**, then the rule, then the breach in
 * the signal's unit.
 *
 * The state leads the title because that is the only part of a notification
 * anyone reads in the stack — a list of banners all headed by the rule name
 * makes an all-clear look exactly like the alarm it cancels, and the two get
 * confused in precisely the moment when confusing them is expensive. Nothing
 * else on an iOS notification is available for this: the icon is the app's,
 * and colour is not ours to set.
 */
export const renderIncidentPush = (
	event: IncidentPushEvent,
): Pick<ApnsPush, "alert" | "interruptionLevel" | "priority" | "sound"> => {
	const [firstService] = event.serviceNames
	const service =
		displayGroup(event) ??
		(firstService === undefined
			? null
			: event.serviceNames.length === 1
				? firstService
				: `${firstService} +${Num.decrement(event.serviceNames.length)}`)
	const severity = event.severity === "critical" ? "Critical" : "Warning"
	const observed = formatObservedSummary({
		signalType: event.signalType,
		signalDisplay: event.signalDisplay,
		value: event.value,
		comparator: event.comparator,
		threshold: event.threshold,
		thresholdUpper: event.thresholdUpper,
	})
	const label = event.signalDisplay.label

	const rule = truncate(event.ruleName, 60)
	const openFor = event.openForMs === null ? null : humanDuration(event.openForMs)

	// Resolved by hand: no check passed and no certificate was renewed, so the note is the body.
	const handResolved = event.eventType === "resolve" ? (event.resolutionNote ?? null) : null

	// A certificate nearing expiry: a heads-up, not a page.
	if (event.signalType === "uptime" && event.groupKey === UPTIME_CERTIFICATE_GROUP_KEY) {
		const body = handResolved === null ? uptimeSummaryLine(event) : `${handResolved}.`
		return {
			alert: {
				title: `${event.eventType !== "resolve" ? "Certificate expiring" : handResolved === null ? "Certificate renewed" : "Resolved"} · ${rule}`,
				subtitle: service ?? undefined,
				body,
			},
			interruptionLevel: event.eventType === "resolve" ? "passive" : "active",
			priority: 5,
			...(event.eventType === "resolve" ? { sound: null } : undefined),
		}
	}

	// A monitor has no value worth a sentence: the check's own error is the body.
	if (event.signalType === "uptime") {
		const body = uptimeSummaryLine(event)
		if (event.eventType === "resolve") {
			const resolvedBody =
				handResolved !== null
					? `${handResolved}${openFor === null ? "" : ` after ${openFor}`}.`
					: openFor === null
						? body
						: `${body} Down for ${openFor}.`
			return {
				alert: {
					title: `Resolved · ${rule}`,
					subtitle: service ?? undefined,
					body: resolvedBody,
				},
				interruptionLevel: "passive",
				priority: 5,
				sound: null,
			}
		}
		return {
			alert: {
				title: `${event.eventType === "renotify" ? "Still down" : "Down"} · ${rule}`,
				subtitle: service ?? undefined,
				body,
			},
			interruptionLevel: event.severity === "critical" ? "time-sensitive" : "active",
			priority: 10,
		}
	}

	// An anomaly's value is a severity code: the detector's sentence is the body.
	if (event.signalType === "anomaly" && event.eventType !== "resolve") {
		return {
			alert: {
				title: `${event.eventType === "renotify" ? `Still ${Str.toLowerCase(severity)}` : severity} · ${rule}`,
				subtitle: service ?? undefined,
				body: anomalySummaryLine(event),
			},
			interruptionLevel: event.severity === "critical" ? "time-sensitive" : "active",
			priority: 10,
		}
	}

	// A budget has no rolling window: its check's own sentence says what was spent, of how much.
	const breachBody =
		event.signalType === "cost_budget" && event.detail != null
			? `${event.detail}.`
			: `${label} ${observed} over ${formatWindow(event.windowMinutes)}.`
	switch (event.eventType) {
		case "resolve": {
			const now = formatSignalMetric(event.value, event.signalDisplay)
			const after = openFor === null ? "" : ` after ${openFor}`
			const held = event.resolvedAfterHold ?? null
			const note = event.resolutionNote ?? null
			const body =
				note !== null
					? // The silent-group note states its own duration; a second one would contradict it.
						`${note}${note === SILENT_GROUP_RESOLVE_DETAIL ? "" : after}.`
					: held === null
						? event.signalType === "anomaly"
							? `The anomaly ended${after}.`
							: // A budget's value is a bare percent: its check's sentence carries the money.
								event.signalType === "cost_budget" && event.detail != null
								? `${event.detail}${after}.`
								: `${label} back to ${now}${after}.`
						: `${describeHoldForPush(held.reason)} for ${humanDuration(held.heldForMs)} with no breach observed; resolved${after}.`
			return {
				alert: {
					title: `Resolved · ${rule}`,
					subtitle: service ?? undefined,
					body,
				},
				interruptionLevel: "passive",
				priority: 5,
				// Silent, deliberately. An all-clear is good news that can wait for
				// the next time the phone is picked up; making it sound turns every
				// incident into two interruptions.
				sound: null,
			}
		}
		case "renotify":
			return {
				alert: {
					title: `Still ${Str.toLowerCase(severity)} · ${rule}`,
					subtitle: Arr.join(
						Arr.filter(
							[service, openFor === null ? null : `open ${openFor}`],
							(part) => part !== null,
						),
						" · ",
					),
					body: breachBody,
				},
				interruptionLevel: "active",
				priority: 10,
			}
		case "trigger":
		case "test":
		// Never pushed (`wantsEvent` refuses it); rendered like a trigger to keep the switch total.
		case "acknowledge":
			return {
				alert: {
					title: `${severity} · ${rule}`,
					subtitle: service ?? undefined,
					body: breachBody,
				},
				interruptionLevel: event.severity === "critical" ? "time-sensitive" : "active",
				priority: 10,
			}
	}
}

/**
 * iOS stacks notifications by thread, so firing and resolved incidents for the
 * same rule are kept in separate stacks: an all-clear should never be the card
 * on top of a pile of alarms, and a screen of resolutions should collapse into
 * one row rather than crowd out what is still open.
 */
const threadIdFor = (event: IncidentPushEvent): string =>
	event.eventType === "resolve" ? `${event.ruleId}:resolved` : event.ruleId

/**
 * The stand-in for a storm: one card saying how many groups of a rule broke,
 * in place of the banners the per-rule budget held back.
 */
export const renderDigestPush = (
	event: IncidentDigestPushEvent,
): Pick<ApnsPush, "alert" | "interruptionLevel" | "priority"> => {
	const severity = event.severity === "critical" ? "Critical" : "Warning"
	const groups = event.suppressed === 1 ? "1 more group" : `${event.suppressed} more groups`
	return {
		alert: {
			title: `${severity} · ${truncate(event.ruleName, 60)}`,
			subtitle: `${groups} breaching`,
			body: `${groups} opened an incident on this rule. Open Maple to see them all.`,
		},
		// Never time-sensitive: the incidents this stands for already sent their
		// share of banners, and this one is the tail of a storm, not its front.
		interruptionLevel: "active",
		priority: 5,
	}
}

/**
 * The Live Activity's static half: what the incident *is*, fixed for as long as
 * the activity runs. Keys are snake_case because ActivityKit decodes this
 * dictionary straight into the Swift `ActivityAttributes`, whose `CodingKeys`
 * spell them that way.
 *
 * Time is epoch **seconds as a number**, never an ISO string: ActivityKit
 * decodes with a plain `JSONDecoder`, whose default date strategy is Apple's
 * 2001 reference date — an ISO string fails to decode and the activity never
 * starts, with no error anywhere.
 */
export const renderLiveActivityAttributes = (
	event: LiveActivitySubject,
	nowMs: number,
): Record<string, unknown> => ({
	incident_id: encodePublicId(PublicIdPrefixes.alertIncident, event.incidentId),
	rule_name: truncate(event.ruleName, 60),
	service:
		displayGroup(event) ??
		(event.serviceNames.length === 1
			? event.serviceNames[0]
			: event.serviceNames.length > 1
				? `${event.serviceNames[0]} +${Num.decrement(event.serviceNames.length)}`
				: null),
	signal_label: event.signalDisplay.label,
	started_at: Math.floor(Num.divideUnsafe(Num.subtract(nowMs, event.openForMs ?? 0), 1000)),
	// Which organization the incident belongs to, so a tap on the Lock Screen
	// opens it in that org rather than in whichever one the app happens to be
	// showing. Optional on the client (`IncidentActivityAttributes`): an
	// activity started before this field existed can never gain one.
	organization_id: event.orgId,
})

/**
 * How many points the sparkline carries. Twelve is what reads at 40pt wide on a
 * Lock Screen — more becomes a texture rather than a trend — and keeps the
 * content state far inside ActivityKit's 4KB cap.
 */
const LIVE_ACTIVITY_SERIES_POINTS = 12

/**
 * The series the Lock Screen draws: recent checks oldest-first, with the
 * current value appended.
 *
 * The append is not decoration. `alert_checks` is written through the ingest
 * pipeline, so the check that just fired this notification is usually not
 * queryable yet — without it the chart would always lag one point behind the
 * number printed beside it.
 */
export const buildLiveActivitySeries = (
	event: IncidentPushEvent,
	recentValues: ReadonlyArray<number>,
): ReadonlyArray<number> => {
	const history = Arr.filter([...recentValues].reverse(), (value) => Number.isFinite(value))
	const series = event.value === null ? history : [...history, event.value]
	return series.slice(-LIVE_ACTIVITY_SERIES_POINTS)
}

/** The Live Activity's moving half: the numbers, and whether it is still firing. */
export const renderLiveActivityState = (
	event: LiveActivitySubject,
	nowMs: number,
	series: ReadonlyArray<number> = [],
): Record<string, unknown> => ({
	value: formatSignalMetric(event.value, event.signalDisplay),
	threshold: formatThresholdSummary({
		signalType: event.signalType,
		signalDisplay: event.signalDisplay,
		comparator: event.comparator,
		threshold: event.threshold,
		thresholdUpper: event.thresholdUpper,
	}),
	status: event.eventType === "resolve" ? "resolved" : "firing",
	updated_at: Math.floor(Num.divideUnsafe(nowMs, 1000)),
	series,
	// The raw number, not the formatted string: the sparkline draws the
	// threshold as a dashed rule in the same units as the series.
	threshold_value: event.threshold,
})

export class MobilePushService extends Context.Service<MobilePushService, MobilePushServiceApi>()(
	"@maple/backend/services/push/MobilePushService",
	{
		make: Effect.gen(function* () {
			const apns = yield* ApnsClient
			const devices = yield* MobileDevicesService
			const activities = yield* LiveActivitiesService
			const memberships = yield* OrgMembershipService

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
			 * Start the Lock Screen card on each phone, through its push-to-start token. Best effort:
			 * a rejected start is a log line, and a dead start token does not mean a dead device (the
			 * notification token is separate), so nothing is disabled here.
			 */
			const startLiveActivities = (
				starters: ReadonlyArray<{ readonly device: MobileDevice; readonly startToken: string }>,
				payload: LiveActivityPayload,
				alert: ApnsAlert,
				incident: { readonly orgId: OrgId; readonly incidentId: string },
			) =>
				Effect.forEach(
					starters,
					({ device, startToken }) =>
						apns
							.sendLiveActivity({
								pushToken: startToken,
								environment: device.environment,
								bundleId: device.bundleId,
								event: "start",
								attributesType: LIVE_ACTIVITY_ATTRIBUTES_TYPE,
								attributes: payload.attributes,
								contentState: payload.contentState,
								alert,
								staleAfterSeconds: LIVE_ACTIVITY_STALE_SECONDS,
							})
							.pipe(
								Effect.timeout(SEND_TIMEOUT),
								Effect.flatMap((result) =>
									result.outcome === "sent"
										? Effect.void
										: Effect.logWarning("Live Activity: start push rejected").pipe(
												Effect.annotateLogs({
													orgId: incident.orgId,
													deviceId: device.id,
													incidentId: incident.incidentId,
													reason: result.reason,
												}),
											),
								),
								Effect.ignore,
							),
					{ concurrency: SEND_CONCURRENCY, discard: true },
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
				const results = yield* Effect.forEach(
					targets,
					(device) =>
						apns
							.send({
								...banner,
								deviceToken: device.token,
								environment: device.environment,
								bundleId: device.bundleId,
							})
							.pipe(
								Effect.timeout(SEND_TIMEOUT),
								Effect.map((result) => ({
									device,
									outcome: result.outcome,
									reason: result.outcome === "sent" ? "" : result.reason,
								})),
								Effect.catch((error) =>
									Effect.logWarning("Mobile push: a page could not be sent").pipe(
										Effect.annotateLogs({
											orgId,
											deviceId: device.id,
											error: error.message,
										}),
										Effect.as({
											device,
											outcome: "failed" as const,
											reason: error.message,
										}),
									),
								),
							),
					{ concurrency: SEND_CONCURRENCY },
				)
				const withOutcome = (outcome: (typeof results)[number]["outcome"]) =>
					Arr.filter(results, (result) => result.outcome === outcome)
				// A token Apple calls dead is switched off, as an incident push does.
				yield* Effect.forEach(
					withOutcome("unregistered"),
					({ device, reason }) =>
						devices.disable(orgId, device.id, reason).pipe(
							ignoreLogged("Mobile push: could not disable a dead device", {
								orgId,
								deviceId: device.id,
							}),
						),
					{ discard: true },
				)
				const pushed = Arr.map(withOutcome("sent"), ({ device }) => device.id)
				yield* devices.markPushed(orgId, pushed).pipe(
					ignoreLogged("Mobile push: could not record which devices were pushed", {
						orgId,
						deviceCount: pushed.length,
					}),
				)
				return {
					summary: {
						sent: pushed.length,
						failed: withOutcome("failed").length,
						unregistered: withOutcome("unregistered").length,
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
					...(page.subtitle === undefined ? undefined : { subtitle: page.subtitle }),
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
				const results = yield* Effect.forEach(
					targets,
					(device) =>
						apns
							.send({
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
							})
							.pipe(
								Effect.timeout(SEND_TIMEOUT),
								Effect.map((result) => ({ device, result })),
								Effect.catch((error) =>
									Effect.succeed({
										device,
										result: {
											outcome: "failed" as const,
											status: 0,
											reason: error._tag === "TimeoutError" ? "timeout" : error.message,
											retryable: true,
										},
									}),
								),
							),
					{ concurrency: SEND_CONCURRENCY },
				)

				const countOutcome = (outcome: (typeof results)[number]["result"]["outcome"]) =>
					Arr.filter(results, ({ result }) => result.outcome === outcome).length
				const sent = countOutcome("sent")
				const failed = countOutcome("failed")
				const unregistered = countOutcome("unregistered")
				const pushed = Arr.map(
					Arr.filter(results, ({ result }) => result.outcome === "sent"),
					({ device }) => device.id,
				)
				yield* Effect.forEach(
					results,
					({ device, result }) => {
						switch (result.outcome) {
							case "sent":
								return Effect.void
							case "unregistered":
								// Loud on purpose: a disabled row is silence on the phone until
								// the app re-registers, and the reason names the fix
								// (`BadDeviceToken` = wrong environment for the token,
								// `DeviceTokenNotForTopic` = a build signed for another app id).
								return Effect.logWarning(
									"Mobile push: Apple says the token is dead, disabling device",
								).pipe(
									Effect.annotateLogs({
										orgId: event.orgId,
										deviceId: device.id,
										environment: device.environment,
										bundleId: device.bundleId,
										appVersion: device.appVersion ?? "",
										reason: result.reason,
									}),
									Effect.andThen(
										devices.disable(event.orgId, device.id, result.reason).pipe(
											ignoreLogged("Mobile push: could not disable a dead device", {
												orgId: event.orgId,
												deviceId: device.id,
											}),
										),
									),
								)
							case "failed":
								return Effect.logWarning("Mobile push: APNs rejected the send").pipe(
									Effect.annotateLogs({
										orgId: event.orgId,
										deviceId: device.id,
										status: result.status,
										reason: result.reason,
										retryable: result.retryable,
									}),
								)
						}
					},
					{ discard: true },
				)
				yield* devices.markPushed(event.orgId, pushed).pipe(
					ignoreLogged("Mobile push: could not record which devices were pushed", {
						orgId: event.orgId,
						deviceCount: pushed.length,
					}),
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

				const results = yield* Effect.forEach(
					registered,
					(device) =>
						apns
							.sendBackground({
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
							})
							.pipe(
								Effect.timeout(SEND_TIMEOUT),
								Effect.map((result) => ({ device, result })),
								Effect.catch((error) =>
									Effect.succeed({
										device,
										result: {
											outcome: "failed" as const,
											status: 0,
											reason: error._tag === "TimeoutError" ? "timeout" : error.message,
											retryable: true,
										},
									}),
								),
							),
					{ concurrency: SEND_CONCURRENCY },
				)

				const countOutcome = (outcome: (typeof results)[number]["result"]["outcome"]) =>
					Arr.filter(results, ({ result }) => result.outcome === outcome).length
				// A failed wake-up is quieter than the alert path on purpose: nobody is
				// waiting on this, and it costs a widget some freshness, not a missed page.
				const sent = countOutcome("sent")
				const failed = countOutcome("failed")
				const unregistered = countOutcome("unregistered")
				yield* Effect.forEach(
					results,
					({ device, result }) =>
						result.outcome === "unregistered"
							? devices.disable(orgId, device.id, result.reason).pipe(
									ignoreLogged("Mobile push: could not disable a dead device", {
										orgId,
										deviceId: device.id,
									}),
								)
							: Effect.void,
					{ discard: true },
				)
				yield* Effect.annotateCurrentSpan({
					"maple.push.sent": sent,
					"maple.push.failed": failed,
					"maple.push.unregistered": unregistered,
				})
				// Nothing is `skipped` here — preferences do not apply to a refresh.
				return { sent, failed, unregistered, skipped: 0 }
			})

			/**
			 * The Lock Screen half of a critical incident.
			 *
			 * A `trigger` starts an activity on every phone that handed over a
			 * push-to-start token — the app need never have been opened. A
			 * `renotify` refreshes the numbers on the activities that are running,
			 * and a `resolve` ends them with a final "recovered" state that clears
			 * itself a few minutes later.
			 *
			 * Best effort in the same sense as the alert push: this runs after the
			 * notifications have gone out, and every failure is a log line.
			 */
			const syncLiveActivities = Effect.fn("MobilePushService.syncLiveActivities")(function* (
				event: IncidentPushEvent,
				registered: ReadonlyArray<MobileDevice>,
			) {
				// `test` never touches the Lock Screen: a rule being tried out must
				// not put a fake incident in front of someone.
				if (event.eventType === "test") return
				const nowMs = yield* Clock.currentTimeMillis
				// Read once per event, and only past the point where we know an
				// activity will actually receive it — see `recentValues`.
				const contentStateFor = Effect.fn("MobilePushService.liveActivityContentState")(function* () {
					const recent =
						event.recentValues === undefined
							? []
							: // Cause, not error: the typed channel is already `never`, so the
								// only way this read hurts anyone is a defect — and a chart is
								// not worth losing the push that puts a critical incident on
								// someone's Lock Screen.
								yield* event.recentValues.pipe(
									Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<number>)),
								)
					return renderLiveActivityState(event, nowMs, buildLiveActivitySeries(event, recent))
				})

				if (event.eventType === "trigger") {
					// Warnings stay in the notification list. A Live Activity occupies
					// the Lock Screen until it is dealt with, which is a claim only a
					// critical incident earns.
					if (event.severity !== "critical") return
					const starters = Arr.flatMap(registered, (device) =>
						device.liveActivityStartToken !== null && device.preferences.criticalIncidents
							? [{ device, startToken: device.liveActivityStartToken }]
							: [],
					)
					if (starters.length === 0) return
					yield* startLiveActivities(
						starters,
						{
							attributes: renderLiveActivityAttributes(event, nowMs),
							contentState: yield* contentStateFor(),
						},
						renderIncidentPush(event).alert,
						{ orgId: event.orgId, incidentId: event.incidentId },
					)
					return
				}

				const running = yield* activities
					.listActive(event.orgId, event.incidentId)
					.pipe(
						Effect.catch((error) =>
							Effect.logWarning("Live Activity: could not list running activities").pipe(
								Effect.annotateLogs({ orgId: event.orgId, error: error.message }),
								Effect.as([] as ReadonlyArray<LiveActivity>),
							),
						),
					)
				if (running.length === 0) return
				const contentState = yield* contentStateFor()

				const byDeviceId = new Map(Arr.map(registered, (device) => [device.id as string, device]))
				const isEnd = event.eventType === "resolve"
				yield* Effect.forEach(
					running,
					(activity) =>
						Effect.gen(function* () {
							const device = byDeviceId.get(activity.deviceId)
							// The device unregistered while its activity was running, or its
							// owner no longer reads telemetry. Nothing can be pushed without
							// knowing which APNs host to use, so the row is closed rather
							// than retried forever.
							if (device === undefined) {
								yield* activities.end(activity.id, "device_unregistered").pipe(
									ignoreLogged("Live Activity: could not close the activity row", {
										orgId: event.orgId,
										incidentId: event.incidentId,
										activityId: activity.id,
									}),
								)
								return
							}
							const result = yield* apns
								.sendLiveActivity({
									pushToken: activity.pushToken,
									environment: device.environment,
									bundleId: device.bundleId,
									event: isEnd ? "end" : "update",
									contentState,
									staleAfterSeconds: LIVE_ACTIVITY_STALE_SECONDS,
									dismissAfterSeconds: isEnd ? LIVE_ACTIVITY_DISMISS_SECONDS : undefined,
									// An update nobody is looking at should not wake the
									// phone; the end is worth delivering promptly.
									priority: isEnd ? 10 : 5,
								})
								.pipe(
									Effect.timeout(SEND_TIMEOUT),
									Effect.orElseSucceed(() => ({
										outcome: "failed" as const,
										status: 0,
										reason: "send_failed",
										retryable: true,
									})),
								)
							// The row closes when the incident resolved, or when Apple says
							// the activity's token is gone — the user dismissed it.
							const endedReason = isEnd
								? "incident_resolved"
								: result.outcome === "unregistered"
									? result.reason
									: null
							if (endedReason !== null) {
								yield* activities.end(activity.id, endedReason).pipe(
									ignoreLogged("Live Activity: could not close the activity row", {
										orgId: event.orgId,
										incidentId: event.incidentId,
										activityId: activity.id,
									}),
								)
							}
							if (result.outcome === "failed") {
								yield* Effect.logWarning("Live Activity: update push rejected").pipe(
									Effect.annotateLogs({
										orgId: event.orgId,
										incidentId: event.incidentId,
										status: result.status,
										reason: result.reason,
									}),
								)
							}
						}),
					{ concurrency: SEND_CONCURRENCY, discard: true },
				)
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
				const results = yield* Effect.forEach(
					targets,
					(device) =>
						apns
							.send({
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
							})
							.pipe(
								Effect.timeout(SEND_TIMEOUT),
								Effect.map((result) => ({ device, result })),
								Effect.catch((error) =>
									Effect.succeed({
										device,
										result: {
											outcome: "failed" as const,
											status: 0,
											reason: error._tag === "TimeoutError" ? "timeout" : error.message,
											retryable: true,
										},
									}),
								),
							),
					{ concurrency: SEND_CONCURRENCY },
				)
				const countOutcome = (outcome: (typeof results)[number]["result"]["outcome"]) =>
					Arr.filter(results, ({ result }) => result.outcome === outcome).length
				const sent = countOutcome("sent")
				const failed = countOutcome("failed")
				const unregistered = countOutcome("unregistered")
				const pushed = Arr.map(
					Arr.filter(results, ({ result }) => result.outcome === "sent"),
					({ device }) => device.id,
				)
				yield* Effect.forEach(
					results,
					({ device, result }) => {
						switch (result.outcome) {
							case "sent":
								return Effect.void
							case "unregistered":
								return Effect.logWarning(
									"Mobile push: Apple says the token is dead, disabling device",
								).pipe(
									Effect.annotateLogs({
										orgId: event.orgId,
										deviceId: device.id,
										environment: device.environment,
										bundleId: device.bundleId,
										appVersion: device.appVersion ?? "",
										reason: result.reason,
									}),
									Effect.andThen(
										devices.disable(event.orgId, device.id, result.reason).pipe(
											ignoreLogged("Mobile push: could not disable a dead device", {
												orgId: event.orgId,
												deviceId: device.id,
											}),
										),
									),
								)
							case "failed":
								return Effect.logWarning("Mobile push: APNs rejected the send").pipe(
									Effect.annotateLogs({
										orgId: event.orgId,
										deviceId: device.id,
										status: result.status,
										reason: result.reason,
										retryable: result.retryable,
									}),
								)
						}
					},
					{ discard: true },
				)
				yield* devices.markPushed(event.orgId, pushed).pipe(
					ignoreLogged("Mobile push: could not record which devices were pushed", {
						orgId: event.orgId,
						deviceCount: pushed.length,
					}),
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
