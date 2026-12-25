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
import { Array as Arr, Effect, Number as Num, String as Str } from "effect"
import type { ApnsPush } from "@maple/backend-platform/Apns"
import {
	displayGroup,
	formatObservedSummary,
	formatSignalMetric,
	formatThresholdSummary,
	formatWindow,
	signalCarriesDetail,
	truncate,
	uptimeSummaryLine,
	anomalySummaryLine,
} from "@maple/backend-notifications/alert-formatting"
import type { SignalDisplay } from "@maple/backend-notifications/alert-signal-display"
import { SILENT_GROUP_RESOLVE_DETAIL } from "@maple/backend-notifications/delivery/resolution-notes"
import { UPTIME_CERTIFICATE_GROUP_KEY } from "@maple/domain/uptime"
import type { MobileDevice } from "./MobileDevicesService"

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

export const wantsEvent = (device: MobileDevice, event: IncidentPushEvent): boolean => {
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

	// The check's own sentence says it best: a budget has no rolling window, and an SLO tier's
	// burn windows are not the rule's.
	const breachBody =
		signalCarriesDetail(event.signalType) && event.detail != null
			? `${Str.replace(/[.!?]$/u, "")(event.detail)}.`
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
							: event.signalType === "smart_alert"
								? `Maple AI Alert resolved${after}.`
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
export const threadIdFor = (event: IncidentPushEvent): string =>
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
