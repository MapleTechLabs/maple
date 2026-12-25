import type { AlertIncidentDocument, AlertRuleDocument } from "@maple/domain/http"
import { compareAlertThreshold } from "@maple/alerting-core/tiers"
import { isSloBudgetIncident, sloNameFromRuleName } from "@maple/domain/slo"
import { isUptimeCertificateIncident } from "@maple/domain/uptime"

import {
	comparatorLabels,
	displaySignalType,
	formatSignalValue,
	isRangeComparator,
	signalLabels,
} from "./form-utils"
import { anomalyScopeSummary, anomalySeverityLabel } from "./anomaly-rule"
import { incidentGroup } from "./incident-timeline"
import { type DerivedRuleStatus, needsAttention } from "./rule-status"
import { parseEpochMs } from "../lib/parse-epoch-ms"
import { Number as Num, Array as Arr, String as Str } from "effect"

/** The four mutually exclusive buckets the Rules tab filters by. */
export type RuleBucket = "firing" | "blind" | "healthy" | "disabled"

export function ruleBucket(derived: DerivedRuleStatus | undefined): RuleBucket {
	if (derived === undefined) return "healthy"
	if (derived.status === "disabled") return "disabled"
	if (derived.status === "firing") return "firing"
	if (needsAttention(derived)) return "blind"
	return "healthy"
}

/** "Error rate > 5% · 5m · per service.name · checkout" */
export function ruleConditionSummary(rule: AlertRuleDocument): string {
	// An anomaly rule has no threshold of its own: what it covers is the whole condition.
	if (rule.signalType === "anomaly") return `Anomaly · ${anomalyScopeSummary(rule)}`
	// Builder rules format in the display unit (5%, not the stored 0.05) and name their aggregation.
	const display = displaySignalType({
		signalType: rule.signalType,
		queryBuilderDraft: rule.queryBuilderDraft ?? undefined,
	})
	const threshold = isRangeComparator(rule.comparator)
		? `${formatSignalValue(display, rule.threshold)} and ${formatSignalValue(display, rule.thresholdUpper)}`
		: formatSignalValue(display, rule.threshold)
	const subject =
		rule.signalType === "builder_query" && rule.queryBuilderDraft
			? Str.replaceAll("_", " ")(rule.queryBuilderDraft.aggregation)
			: signalLabels[rule.signalType]
	const parts = [`${subject} ${comparatorLabels[rule.comparator]} ${threshold}`, `${rule.windowMinutes}m`]
	if (rule.groupBy !== null) parts.push(`per ${Arr.join(rule.groupBy, ", ")}`)
	if (rule.serviceNames.length === 1) parts.push(rule.serviceNames[0] ?? "")
	else if (rule.serviceNames.length > 1) parts.push(`${rule.serviceNames.length} services`)
	return Arr.join(parts, " · ")
}

type IncidentLine = Pick<
	AlertIncidentDocument,
	"signalType" | "ruleName" | "groupKey" | "groupLabel" | "status" | "lastObservedValue" | "threshold"
> &
	Partial<Pick<AlertIncidentDocument, "severity" | "labels">>

/** Uptime incidents name the monitor ("checkout-api is down"), not a signal and a value. */
const isUptime = (incident: Pick<AlertIncidentDocument, "signalType">) => incident.signalType === "uptime"

/** SLO incidents name the SLO ("Checkout API is burning its error budget"). */
const isSlo = (incident: Pick<AlertIncidentDocument, "signalType">) => incident.signalType === "slo_burn_rate"

/** The rule backing an SLO is named `SLO burn: <SLO name>`; the SLO's own name reads better. */
export const sloNameOf = (ruleName: string): string => sloNameFromRuleName(ruleName) ?? ruleName

/** Raw SQL and builder rules: "Raw SQL 5" says nothing, so the rule name is what fired. */
export const isQueryIncident = (incident: Pick<AlertIncidentDocument, "signalType">) =>
	incident.signalType === "raw_query" || incident.signalType === "builder_query"

const SMART_REASON_TOKENS = new Map<string, string>([
	["severe_errors", "Severe errors"],
	["robust_errors", "Sustained errors"],
	["request_errors", "Request errors"],
	["http_5xx", "HTTP 5xx"],
	["diluted_5xx", "Elevated HTTP 5xx"],
	["database_latency", "Database latency"],
	["latency", "Latency spike"],
	["errors", "Error spike"],
])

const formatSmartAlertReason = (raw: string | undefined): string | null => {
	if (raw === undefined) return null
	const parts = Arr.filter(
		Arr.map(Str.split(raw, ","), (part) => Str.trim(part)),
		(part) => part !== "",
	)
	if (parts.length === 0) return null
	const formatted = Arr.map(
		parts,
		(part) => SMART_REASON_TOKENS.get(part) ?? Str.capitalize(Str.replaceAll("_", " ")(part)),
	)
	return Arr.join(formatted, ", ")
}

/** "Error rate 8.4% on checkout", "checkout-api is down", or a query rule's name: what an incident is about, in one line. */
export function incidentTitle(incident: IncidentLine): string {
	// A resolve by hand or by a config change keeps the failing value: no check saw a recovery.
	if (isUptime(incident) && incident.status === "resolved" && incident.lastObservedValue !== 0)
		return `${incident.ruleName}: incident resolved`
	if (isUptimeCertificateIncident(incident))
		return `${incident.ruleName}: ${incident.status === "resolved" ? "certificate renewed" : "certificate expires soon"}`
	if (isUptime(incident))
		return `${incident.ruleName} ${incident.status === "resolved" ? "is back up" : "is down"}`
	// A spent budget is a standing warning of its own, never a burn.
	if (isSloBudgetIncident(incident))
		return `${sloNameOf(incident.ruleName)} ${incident.status === "resolved" ? "has error budget left again" : "has spent its error budget"}`
	if (isSlo(incident))
		return `${sloNameOf(incident.ruleName)} ${incident.status === "resolved" ? "stopped burning its error budget" : "is burning its error budget"}`
	if (isQueryIncident(incident)) return incident.ruleName
	if (incident.signalType === "anomaly") {
		const group = incidentGroup(incident)
		return group === null ? "Anomaly" : `Anomaly on ${group}`
	}
	if (incident.signalType === "smart_alert") {
		const group = incidentGroup(incident)
		const reason = formatSmartAlertReason(incident.labels?.reason)
		if (group !== null && reason !== null) return `${group}: ${reason}`
		if (reason !== null) return reason
		return group === null ? "Maple AI Alert" : `Maple AI Alert on ${group}`
	}
	const value = formatSignalValue(incident.signalType, incident.lastObservedValue)
	const base = `${signalLabels[incident.signalType]} ${value}`
	const group = incidentGroup(incident)
	return group === null ? base : `${base} on ${group}`
}

/** The group shown next to the rule name: none for an ungrouped incident, never an anomaly's incident-id key. */
export function incidentScope(incident: IncidentLine): string | null {
	return incidentGroup(incident)
}

/** The line under the title: the rule and group, or a query rule's kind and group (its name is the title). */
export function incidentSubline(incident: IncidentLine): string {
	const scope = incidentScope(incident)
	const lead = isQueryIncident(incident) ? signalLabels[incident.signalType] : incident.ruleName
	return scope === null ? lead : `${lead} · ${scope}`
}

/** An empty cell, without an em dash. */
export const NO_THRESHOLD = "–"

/** The Now / threshold cells: an uptime incident is "Down" (or "Up") with no threshold. */
export function incidentValues(incident: IncidentLine): Readonly<{ now: string; threshold: string | null }> {
	if (isUptimeCertificateIncident(incident))
		return { now: incident.status === "resolved" ? "Renewed" : "Expiring", threshold: NO_THRESHOLD }
	if (isUptime(incident))
		return { now: incident.status === "resolved" ? "Up" : "Down", threshold: NO_THRESHOLD }
	// A budget incident observes the share of the budget used: no burn rate, no factor to compare.
	if (isSloBudgetIncident(incident))
		return { now: incident.status === "resolved" ? "Recovered" : "Spent", threshold: NO_THRESHOLD }
	// An anomaly's threshold is the detector's, not the rule's: its severity is the whole reading.
	if (incident.signalType === "anomaly")
		return { now: anomalySeverityLabel(incident.lastObservedValue), threshold: null }
	// Maple AI Alerts scores services against learned baselines rather than a fixed threshold.
	if (incident.signalType === "smart_alert")
		return {
			now:
				incident.status === "resolved"
					? "Resolved"
					: incident.severity === "critical"
						? "Critical"
						: "Warning",
			threshold: null,
		}
	return {
		now: formatSignalValue(incident.signalType, incident.lastObservedValue),
		threshold: formatSignalValue(incident.signalType, incident.threshold),
	}
}

export interface Headroom {
	/** Fill fraction 0..1 for the current value. */
	readonly fill: number
	/** Tick positions 0..1 for the threshold(s). */
	readonly ticks: ReadonlyArray<number>
	readonly breached: boolean
	/** Fraction of the threshold left before breaching; null for range/equality comparators. */
	readonly headroom: number | null
	/** Past the threshold, or within `NEAR_HEADROOM` of it: what `headroomTone` reads. */
	readonly isNear: boolean
}

/** Under a tenth of the threshold left counts as near firing, on every surface that says so. */
export const NEAR_HEADROOM = 0.1

export type HeadroomTone = "neutral" | "warning" | "error"

/**
 * How a reading against its threshold is drawn, in the rules table and the Inbox alike: neutral
 * unless under `NEAR_HEADROOM` is left (warning) or the threshold is passed (error).
 */
export const headroomTone = (reading: Pick<Headroom, "breached" | "isNear">): HeadroomTone =>
	reading.breached ? "error" : reading.isNear ? "warning" : "neutral"

/** Current value against the threshold on a shared 0..max scale. */
export function ruleHeadroom(rule: AlertRuleDocument, value: number): Headroom {
	const thresholds = [rule.threshold, ...(rule.thresholdUpper !== null ? [rule.thresholdUpper] : [])]
	const max = Num.ReducerMax.combineAll([
		Num.multiply(value, 1.1),
		...Arr.map(thresholds, (t) => Num.multiply(t, 1.5)),
		Number.EPSILON,
	])
	const above = rule.comparator === "gt" || rule.comparator === "gte"
	const below = rule.comparator === "lt" || rule.comparator === "lte"
	const headroom =
		rule.threshold === 0
			? null
			: above
				? Num.divideUnsafe(Num.subtract(rule.threshold, value), rule.threshold)
				: below
					? Num.divideUnsafe(Num.subtract(value, rule.threshold), rule.threshold)
					: null
	const breached = compareAlertThreshold(value, rule.comparator, rule.threshold, rule.thresholdUpper)
	return {
		fill: Num.ReducerMin.combine(1, Num.ReducerMax.combine(0, Num.divideUnsafe(value, max))),
		ticks: Arr.map(thresholds, (t) =>
			Num.ReducerMin.combine(1, Num.ReducerMax.combine(0, Num.divideUnsafe(t, max))),
		),
		breached,
		headroom,
		isNear: breached || (headroom !== null && headroom < NEAR_HEADROOM),
	}
}

export interface FireBar {
	readonly id: string
	/** 0..1 offsets inside the window. */
	readonly start: number
	readonly end: number
	readonly open: boolean
	readonly held: boolean
	readonly severity: AlertIncidentDocument["severity"]
}

export interface FireLane {
	readonly ruleId: string
	readonly ruleName: string
	readonly signalType?: AlertIncidentDocument["signalType"]
	readonly bars: ReadonlyArray<FireBar>
}

const MIN_BAR_FRACTION = 0.004

/** One lane per rule that had an incident overlapping the window, busiest first. */
export function fireLanes(
	incidents: ReadonlyArray<AlertIncidentDocument>,
	range: { readonly min: number; readonly max: number },
): FireLane[] {
	const span = Num.ReducerMax.combine(1, Num.subtract(range.max, range.min))
	const lanes = new Map<
		string,
		{ ruleName: string; signalType: AlertIncidentDocument["signalType"]; bars: FireBar[] }
	>()
	for (const incident of incidents) {
		const start = parseEpochMs(incident.firstTriggeredAt)
		const end = incident.resolvedAt === null ? range.max : parseEpochMs(incident.resolvedAt)
		if (end < range.min || start > range.max) continue
		const s = Num.divideUnsafe(Num.subtract(Num.ReducerMax.combine(start, range.min), range.min), span)
		const e = Num.divideUnsafe(Num.subtract(Num.ReducerMin.combine(end, range.max), range.min), span)
		const bar: FireBar = {
			id: incident.id,
			start: s,
			end: Num.ReducerMax.combine(e, Num.sum(s, MIN_BAR_FRACTION)),
			open: incident.status === "open",
			held: incident.status === "open" && incident.holdReason !== null,
			severity: incident.severity,
		}
		const lane = lanes.get(incident.ruleId)
		if (lane) lane.bars.push(bar)
		else
			lanes.set(incident.ruleId, {
				ruleName: incident.ruleName,
				signalType: incident.signalType,
				bars: [bar],
			})
	}
	return Arr.map([...lanes.entries()], ([ruleId, lane]) => ({
		ruleId,
		ruleName: lane.ruleName,
		signalType: lane.signalType,
		bars: lane.bars,
	})).sort((a, b) =>
		b.bars.length !== a.bars.length
			? Num.subtract(b.bars.length, a.bars.length)
			: Str.localeCompare(b.ruleName)(a.ruleName),
	)
}

export type RibbonCell = "quiet" | "warning" | "critical"

/** Fixed-width cells over the window; the worst incident severity in a cell wins. */
export function ruleRibbon(
	incidents: ReadonlyArray<AlertIncidentDocument>,
	range: { readonly min: number; readonly max: number },
	cells: number,
): RibbonCell[] {
	const width = Num.divideUnsafe(Num.subtract(range.max, range.min), cells)
	const out: RibbonCell[] = Array.from({ length: cells }, () => "quiet")
	if (!(width > 0)) return out
	// Each incident paints only the cells it overlaps (±1 for float edges), so a row costs
	// O(incidents + cells), not O(incidents × cells) timestamp parses.
	for (const incident of incidents) {
		const start = parseEpochMs(incident.firstTriggeredAt)
		const end = incident.resolvedAt === null ? range.max : parseEpochMs(incident.resolvedAt)
		const first = Num.ReducerMax.combine(
			0,
			Num.decrement(Math.floor(Num.divideUnsafe(Num.subtract(start, range.min), width))),
		)
		const last = Num.ReducerMin.combine(
			Num.decrement(cells),
			Math.ceil(Num.divideUnsafe(Num.subtract(end, range.min), width)),
		)
		for (let i = first; i <= last; i = Num.increment(i)) {
			const cellStart = Num.sum(range.min, Num.multiply(i, width))
			if (!(end > cellStart && start < Num.sum(cellStart, width))) continue
			if (incident.severity === "critical") out[i] = "critical"
			else if (out[i] === "quiet") out[i] = "warning"
		}
	}
	return out
}

export type BlindSpotKind = "error" | "stale" | "few-samples" | "no-data" | "unrouted" | "delivery" | "slowed"

export interface BlindSpot {
	readonly rule: AlertRuleDocument
	readonly kind: BlindSpotKind
	readonly detail: string
}

const BLIND_SPOT_ORDER: Record<BlindSpotKind, number> = {
	error: 0,
	stale: 1,
	"few-samples": 2,
	"no-data": 3,
	unrouted: 4,
	delivery: 5,
	slowed: 6,
} satisfies Record<BlindSpotKind, number>

/** Enabled rules that cannot fire, reach nobody, or were slowed to keep up. One entry per rule, worst first. */
export function blindSpots(
	rules: ReadonlyArray<AlertRuleDocument>,
	derivedByRuleId: ReadonlyMap<string, DerivedRuleStatus>,
): BlindSpot[] {
	const spots: BlindSpot[] = []
	for (const rule of rules) {
		const derived = derivedByRuleId.get(rule.id)
		if (derived === undefined || derived.status === "disabled") continue
		const reason = derived.reason ?? ""
		if (derived.status === "error") spots.push({ rule, kind: "error", detail: reason })
		else if (derived.status === "stale") spots.push({ rule, kind: "stale", detail: reason })
		else if (derived.status === "few-samples") spots.push({ rule, kind: "few-samples", detail: reason })
		else if (derived.status === "no-data") spots.push({ rule, kind: "no-data", detail: reason })
		else if (derived.attention.noDestinations)
			spots.push({ rule, kind: "unrouted", detail: "No destinations, so nobody is notified" })
		else if (derived.attention.recentDeliveryFailure)
			spots.push({ rule, kind: "delivery", detail: "The last notification failed to deliver" })
		// Last: a slowed rule still fires, so a rule that reaches nobody outranks it.
		else if (derived.attention.slowedDown && rule.slowedIntervalMinutes !== null)
			spots.push({
				rule,
				kind: "slowed",
				detail: `Checked every ${rule.slowedIntervalMinutes} min because its query kept hitting its limit`,
			})
	}
	return spots.sort((a, b) => Num.subtract(BLIND_SPOT_ORDER[a.kind], BLIND_SPOT_ORDER[b.kind]))
}
