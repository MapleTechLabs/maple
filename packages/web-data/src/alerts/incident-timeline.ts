import type {
	AlertComparator,
	AlertDeliveryEventDocument,
	AlertIncidentAckSource,
	AlertDestinationType,
	AlertIncidentDocument,
	AlertIncidentHoldReason,
	AlertRuleDocument,
	AlertSignalType,
	InvestigationId,
} from "@maple/domain/http"
import { isSloBudgetIncident } from "@maple/domain/slo"
import { isUptimeCertificateIncident } from "@maple/domain/uptime"
import type { V2AlertIncidentEvent, V2Investigation } from "@maple/domain/http/v2"
import type { Tone } from "@maple/ui/lib/tone"
import { UNGROUPED_GROUP_KEY } from "@maple/domain/http"
import { formatAlertDuration, formatSignalValue, recordedDisplaySignal, signalLabels } from "./form-utils"
import { parseEpochMs } from "../lib/parse-epoch-ms"
import { Number as Num, Array as Arr, Option, Order } from "effect"

export interface IncidentTimelineEntry {
	readonly key: string
	/** Epoch ms. */
	readonly at: number
	readonly tone: Tone
	/** A state that is still in effect rather than an event that happened. */
	readonly pending: boolean
	readonly title: string
	readonly detail: string | null
	readonly investigation: { readonly id: InvestigationId; readonly headline: string | null } | null
}

export const holdReasonLabel: Record<AlertIncidentHoldReason, string> = {
	no_data: "The service stopped reporting. Resolves when telemetry returns or after six hours.",
	volume_collapsed: "Traffic dropped well below its usual level. Resolves when data returns.",
	sampling_changed: "Sampling changed while the breach cleared. Resolves when the signal settles.",
	probe_failed: "Maple could not verify telemetry. Resolves on the next successful check.",
} satisfies Record<AlertIncidentHoldReason, string>

const ackSourceLabel: Record<AlertIncidentAckSource, string> = {
	web: "the dashboard",
	api: "the API",
	mcp: "MCP",
	slack: "Slack",
	discord: "Discord",
	mobile: "the mobile app",
} satisfies Record<AlertIncidentAckSource, string>

/** "Dana Kim", or who it was when the source named nobody: an MCP agent or a teammate. */
export function ackActorLabel(name: string | null, source: AlertIncidentAckSource | null): string {
	if (name != null) return name
	return source === "mcp" ? "an agent over MCP" : "a teammate"
}

/** "Acknowledged by Dana Kim", or null when nobody has acknowledged the incident. */
export function acknowledgedLine(
	incident: Pick<AlertIncidentDocument, "acknowledgedAt" | "acknowledgedByName" | "acknowledgedVia">,
): string | null {
	return incident.acknowledgedAt == null
		? null
		: `Acknowledged by ${ackActorLabel(incident.acknowledgedByName, incident.acknowledgedVia)}`
}

/** "4m", "1h 5m", "under 1m": how long the incident stood before anyone first acknowledged it. */
export function timeToAcknowledge(
	incident: Pick<AlertIncidentDocument, "firstTriggeredAt" | "firstAcknowledgedAt">,
): string | null {
	if (incident.firstAcknowledgedAt == null) return null
	const waitedMs = Num.subtract(
		parseEpochMs(incident.firstAcknowledgedAt),
		parseEpochMs(incident.firstTriggeredAt),
	)
	if (!(waitedMs >= 0)) return null
	return waitedMs < 60_000
		? "under 1m"
		: formatAlertDuration(incident.firstTriggeredAt, incident.firstAcknowledgedAt)
}

/**
 * "Acknowledged by Dana Kim, 4m after it opened", or null while nobody holds the acknowledgement.
 * A second acknowledgement names its own person and says when the first one came.
 */
export function acknowledgedSummary(
	incident: Pick<
		AlertIncidentDocument,
		| "acknowledgedAt"
		| "acknowledgedByName"
		| "acknowledgedVia"
		| "firstTriggeredAt"
		| "firstAcknowledgedAt"
	>,
): string | null {
	const line = acknowledgedLine(incident)
	const waited = timeToAcknowledge(incident)
	if (line === null || waited === null) return line
	return incident.acknowledgedAt === incident.firstAcknowledgedAt
		? `${line}, ${waited} after it opened`
		: `${line} · first acknowledged after ${waited}`
}

function activityEntry(event: V2AlertIncidentEvent): IncidentTimelineEntry {
	const who = ackActorLabel(event.actor?.name ?? null, event.source)
	const from = event.source != null ? `From ${ackSourceLabel[event.source]}` : null
	const base = {
		key: `activity:${event.id}`,
		at: parseEpochMs(event.created_at),
		pending: false,
		investigation: null,
	}
	switch (event.type) {
		case "acknowledged":
			return {
				...base,
				tone: "info",
				title: `Acknowledged by ${who}`,
				detail: Arr.join(
					Arr.filter([from, "reminders paused"], (p) => p != null),
					" · ",
				),
			}
		case "unacknowledged":
			return {
				...base,
				tone: "neutral",
				title: `Unacknowledged by ${who}`,
				detail: Arr.join(
					Arr.filter([from, "reminders resume"], (p) => p != null),
					" · ",
				),
			}
		case "ack_cleared":
			return {
				...base,
				tone: "warn",
				title: "Acknowledgement cleared",
				detail: "The incident escalated, so it notified again",
			}
		case "resolved":
			return {
				...base,
				tone: "ok",
				title: `Resolved by ${who}`,
				detail: Arr.join(
					Arr.filter(
						[from, "nothing reopens until the rule has been healthy once"],
						(p) => p != null,
					),
					" · ",
				),
			}
		case "on_call_gap":
			return {
				...base,
				tone: "warn",
				// With no schedule named, the step's own targets were all unreachable.
				title:
					event.detail === undefined
						? "An escalation step reached nobody"
						: `Nobody on call on ${event.detail}`,
				detail:
					event.detail === undefined
						? "Its destinations are off or its people have left the organization"
						: "The escalation step paged no one for it",
			}
		case "paged":
			// Without its page the event says only that someone was paged: no channel or outcome invented.
			return event.page === undefined
				? { ...base, key: `page:${event.id}`, tone: "neutral", title: "Paged a member", detail: null }
				: pageEntry({
						id: event.id,
						at: event.created_at,
						name: event.page.name,
						channel: event.page.channel,
						status: event.page.status,
						errorMessage: event.page.error_message,
					})
	}
}

const comparatorWords: Record<AlertComparator, string> = {
	gt: "above",
	gte: "at or above",
	lt: "below",
	lte: "at or below",
	eq: "equal to",
	neq: "not equal to",
	between: "between",
	not_between: "outside",
} satisfies Record<AlertComparator, string>

/** "above 5%", "between 200ms and 400ms". */
export function conditionPhrase(input: {
	signalType: AlertSignalType
	comparator: AlertComparator
	threshold: number
	thresholdUpper: number | null
}): string {
	const value = (n: number) => formatSignalValue(input.signalType, n)
	const words = comparatorWords[input.comparator]
	return input.thresholdUpper != null
		? `${words} ${value(input.threshold)} and ${value(input.thresholdUpper)}`
		: `${words} ${value(input.threshold)}`
}

/** The incident's group, or null for an ungrouped rule. */
export function incidentGroup(
	incident: Pick<AlertIncidentDocument, "groupKey"> &
		Partial<Pick<AlertIncidentDocument, "groupLabel" | "signalType">>,
): string | null {
	// An SLO's budget key says which of its incidents this is, not a group to name: checked
	// first, since the incident is stored with a label ("Error budget") all the same.
	if (isSloBudgetIncident({ signalType: incident.signalType ?? "", groupKey: incident.groupKey }))
		return null
	// An anomaly's key is the anomaly incident id: its stored label is what people read.
	if (incident.groupLabel != null) return incident.groupLabel
	if (incident.signalType === "anomaly") return null
	return incident.groupKey == null || incident.groupKey === UNGROUPED_GROUP_KEY ? null : incident.groupKey
}

/** "135% of the error budget used": what an SLO's budget incident observes, a share of the budget. */
export function budgetUsedLabel(used: number | null): string {
	return used === null
		? "Error budget spent"
		: `${Num.round(Num.multiply(used, 100), 0)}% of the error budget used`
}

export function signalTitle(signalType: AlertSignalType): string {
	return signalType === "builder_query" || signalType === "raw_query"
		? "Query value"
		: signalLabels[signalType]
}

function deliveryEntry(
	event: AlertDeliveryEventDocument,
	typeLabel: (type: AlertDestinationType) => string,
): IncidentTimelineEntry | null {
	if (event.eventType === "test") return null
	const name = event.destinationName
	const failed = event.status === "failed"
	const sending = event.status === "queued" || event.status === "processing"
	const silenced = event.status === "silenced"
	const skipped = event.status === "skipped"
	const notice =
		event.eventType === "resolve" ? "All-clear" : event.eventType === "renotify" ? "Reminder" : "Page"
	const title = silenced
		? `${notice} to ${name} held back by a silence`
		: skipped
			? `${notice} to ${name} not sent`
			: sending
				? `Sending to ${name}`
				: event.eventType === "resolve"
					? failed
						? `All-clear to ${name} failed`
						: `Sent all-clear to ${name}`
					: event.eventType === "renotify"
						? failed
							? `Reminder to ${name} failed`
							: `Reminded ${name}`
						: failed
							? `Could not notify ${name}`
							: `Notified ${name}`
	const reason = failed
		? (event.errorMessage ?? (event.responseCode != null ? `HTTP ${event.responseCode}` : null))
		: skipped
			? event.providerMessage
			: null
	const parts = [
		typeLabel(event.destinationType),
		reason,
		event.attemptNumber > 1 ? `attempt ${event.attemptNumber}` : null,
	]
	return {
		key: `delivery:${event.id}`,
		at: parseEpochMs(event.attemptedAt ?? event.scheduledAt),
		tone: failed
			? "crit"
			: sending || silenced || skipped
				? "neutral"
				: event.eventType === "resolve"
					? "ok"
					: "info",
		pending: sending,
		title,
		detail: Arr.join(
			Arr.filter(parts, (part) => part != null),
			" · ",
		),
		investigation: null,
	}
}

/** A `paged` incident event: an escalation step paged one member on one channel. */
export interface IncidentPage {
	readonly id: string
	/** ISO timestamp. */
	readonly at: string
	readonly name: string | null
	readonly channel: string
	readonly status: "queued" | "sending" | "sent" | "failed" | "skipped"
	readonly errorMessage: string | null
}

/** "email", "phone", "Slack DM", "Discord DM". */
export function pageChannelLabel(channel: string): string {
	switch (channel) {
		case "email":
			return "email"
		// A push to the member's own phones.
		case "push":
			return "phone"
		case "slack":
			return "Slack DM"
		case "discord":
			return "Discord DM"
		default:
			return `${channel} DM`
	}
}

/** "Paged Ben Brook by Slack DM"; a failed or skipped page says so and why. */
export function pageEntry(page: IncidentPage): IncidentTimelineEntry {
	// The directory could not name them: that is not proof they left.
	const who = page.name ?? "a member"
	const by = pageChannelLabel(page.channel)
	const sending = page.status === "queued" || page.status === "sending"
	const title =
		page.status === "failed"
			? `Couldn't page ${who} by ${by}`
			: page.status === "skipped"
				? `Skipped paging ${who} by ${by}`
				: sending
					? `Paging ${who} by ${by}`
					: `Paged ${who} by ${by}`
	return {
		key: `page:${page.id}`,
		at: parseEpochMs(page.at),
		tone: page.status === "failed" ? "crit" : page.status === "skipped" || sending ? "neutral" : "info",
		pending: sending,
		title,
		detail:
			page.status === "failed" || page.status === "skipped"
				? (page.errorMessage ??
					(page.status === "skipped" ? "Acknowledged or resolved first" : "The channel refused it"))
				: // A pending page with an error is between retries.
					sending && page.errorMessage !== null
					? `Retrying: ${page.errorMessage}`
					: null,
		investigation: null,
	}
}

function investigationEntries(investigation: V2Investigation): ReadonlyArray<IncidentTimelineEntry> {
	const started: IncidentTimelineEntry = {
		key: `investigation:${investigation.id}:started`,
		at: parseEpochMs(investigation.created_at),
		tone: "neutral",
		pending: investigation.status === "investigating",
		title:
			investigation.seeded_by === "system"
				? "Investigation started automatically"
				: "Investigation started",
		detail: investigation.status === "investigating" ? "Still running" : null,
		investigation:
			investigation.status === "investigating" ? { id: investigation.id, headline: null } : null,
	}
	if (investigation.status === "failed") {
		return [
			started,
			{
				key: `investigation:${investigation.id}:failed`,
				at: parseEpochMs(investigation.updated_at),
				tone: "crit",
				pending: false,
				title: "Investigation failed",
				detail: investigation.error,
				investigation: { id: investigation.id, headline: null },
			},
		]
	}
	if (investigation.diagnosed_at == null || investigation.report == null) return [started]
	return [
		started,
		{
			key: `investigation:${investigation.id}:diagnosed`,
			at: parseEpochMs(investigation.diagnosed_at),
			tone: "warn",
			pending: false,
			title: "Investigation finished",
			detail: investigation.confidence != null ? `${investigation.confidence} confidence` : null,
			investigation: {
				id: investigation.id,
				headline: investigation.report.headline ?? investigation.report.summary,
			},
		},
	]
}

/**
 * One chronological story of an incident from the rows that exist today: the
 * incident's own lifecycle stamps, its delivery attempts and its investigation.
 */
export function buildIncidentTimeline(input: {
	incident: AlertIncidentDocument
	/** Its rule, `null` once deleted: what a builder query's values are measured in. */
	rule: AlertRuleDocument | null
	deliveries: ReadonlyArray<AlertDeliveryEventDocument>
	/** Acknowledgement history, oldest first. */
	activity: ReadonlyArray<V2AlertIncidentEvent>
	investigation: V2Investigation | null
	renotifyIntervalMinutes: number | null
	destinationTypeLabel: (type: AlertDestinationType) => string
}): ReadonlyArray<IncidentTimelineEntry> {
	const { incident } = input
	const signalType = recordedDisplaySignal(incident, input.rule)
	const group = incidentGroup(incident)
	const isBudget = isSloBudgetIncident(incident)
	// An uptime rule has no threshold to read out; an SLO's reads its tier factor, not today's burn.
	// A spent budget is no burn at all: it says the budget is gone, with no factor to compare.
	const condition = isUptimeCertificateIncident(incident)
		? `${incident.ruleName}'s certificate entered its expiry window`
		: incident.signalType === "uptime"
			? `${incident.ruleName} went down`
			: isBudget
				? "The SLO's error budget is spent"
				: incident.signalType === "slo_burn_rate"
					? `SLO burning its error budget at ${formatSignalValue(incident.signalType, incident.threshold)} or more`
					: incident.signalType === "anomaly"
						? "Maple detected an anomaly"
						: incident.signalType === "smart_alert"
							? "Maple AI Alerts detected an issue"
							: `${signalTitle(incident.signalType)} ${conditionPhrase({ ...incident, signalType })}`

	const opened: IncidentTimelineEntry = {
		key: "opened",
		at: parseEpochMs(incident.firstTriggeredAt),
		tone: incident.severity === "critical" ? "crit" : "warn",
		pending: false,
		title: "Incident opened",
		detail: group != null ? `${condition} on ${group}` : condition,
		investigation: null,
	}

	const events: Array<IncidentTimelineEntry> = [opened]
	for (const delivery of input.deliveries) {
		const entry = deliveryEntry(delivery, input.destinationTypeLabel)
		if (entry != null) events.push(entry)
	}
	// Maple's own resolve (handed to a flow, a flow run ended) carries only its reason: that goes on
	// the one Resolved row below rather than a second Resolved entry.
	const isEngineResolve = (event: V2AlertIncidentEvent) =>
		event.type === "resolved" && event.actor == null && event.source == null
	const engineReason = Option.getOrNull(
		Option.flatMap(Arr.findLast(input.activity, isEngineResolve), (event) =>
			Option.fromNullishOr(event.detail),
		),
	)
	for (const event of input.activity) if (!isEngineResolve(event)) events.push(activityEntry(event))
	if (input.investigation != null) events.push(...investigationEntries(input.investigation))

	if (incident.status === "resolved" && incident.resolvedAt != null) {
		events.push({
			key: "resolved",
			at: parseEpochMs(incident.resolvedAt),
			tone: "ok",
			pending: false,
			title: "Resolved",
			detail:
				engineReason === null
					? `After ${formatAlertDuration(incident.firstTriggeredAt, incident.resolvedAt)}`
					: `${engineReason} · after ${formatAlertDuration(incident.firstTriggeredAt, incident.resolvedAt)}`,
			investigation: null,
		})
	} else if (incident.holdReason != null && incident.heldSince != null) {
		events.push({
			key: "held",
			at: parseEpochMs(incident.heldSince),
			tone: "neutral",
			pending: true,
			title: "Waiting on data",
			detail: holdReasonLabel[incident.holdReason],
			investigation: null,
		})
	} else if (incident.status === "open") {
		const isSmartAlert = incident.signalType === "smart_alert"
		// A spent budget reminds once a day whatever the rule's interval, and has no value to breach.
		const reminder =
			incident.acknowledgedAt != null
				? "reminders paused while acknowledged"
				: isSmartAlert
					? "updates sent when the service changes"
					: isBudget
						? "one reminder a day while open"
						: input.renotifyIntervalMinutes != null
							? `reminders every ${input.renotifyIntervalMinutes}m while open`
							: null
		events.push({
			key: "breaching",
			at: parseEpochMs(incident.lastTriggeredAt),
			tone: isBudget ? "warn" : incident.severity === "critical" ? "crit" : "warn",
			pending: true,
			title: isBudget ? "Budget still spent" : isSmartAlert ? "Still active" : "Still breaching",
			detail: Arr.join(
				Arr.filter(
					[
						isBudget
							? budgetUsedLabel(incident.lastObservedValue)
							: isSmartAlert
								? "Monitoring baseline continuously"
								: `Last value ${formatSignalValue(signalType, incident.lastObservedValue)}`,
						reminder,
					],
					(part) => part != null,
				),
				" · ",
			),
			investigation: null,
		})
	}

	// Stable sort keeps the insertion order (opened first) for identical stamps. The state still in
	// effect ends the story even when an ack came after its stamp (a hold's start, the last check).
	const isCurrent = (entry: IncidentTimelineEntry) => CURRENT_STATE_KEYS.has(entry.key)
	return [
		...Arr.sort(
			Arr.filter(events, (entry) => !isCurrent(entry) && Number.isFinite(entry.at)),
			Order.mapInput(Order.Number, (entry: { readonly at: number }) => entry.at),
		),
		...Arr.filter(events, isCurrent),
	]
}

const CURRENT_STATE_KEYS: ReadonlySet<string> = new Set(["held", "breaching"])
