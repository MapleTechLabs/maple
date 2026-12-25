import {
	UNGROUPED_GROUP_KEY,
	type AlertComparator,
	type AlertEventType,
	type AlertSeverity,
	type AlertSignalType,
} from "@maple/domain/http"
import { Number as Num, Match, Option, String as Str } from "effect"
import { isResolutionNote } from "./delivery/resolution-notes"
import { resolveSignalDisplay, type SignalDisplay } from "./alert-signal-display"
import type { NotificationTemplateConfig } from "./alert-templating/renderer"
import { UPTIME_CERTIFICATE_GROUP_KEY } from "@maple/domain/uptime"
import { SLO_BUDGET_GROUP_KEY, sloNameFromRuleName } from "@maple/domain/slo"

export interface TemplateRenderContext {
	readonly ruleId: string
	readonly ruleName: string
	readonly eventType: AlertEventType
	readonly severity: AlertSeverity
	readonly signalType: AlertSignalType
	/**
	 * How this rule's measured quantity is named and unit-formatted. Optional
	 * because the escalation/error-notification paths dispatch without an alert
	 * rule; those fall back to what `signalType` alone can say.
	 */
	readonly signalDisplay?: SignalDisplay | null
	readonly comparator: AlertComparator
	readonly threshold: number
	readonly thresholdUpper: number | null
	readonly value: number | null
	readonly sampleCount: number | null
	/**
	 * Managed and anomaly rules only: what the check saw, e.g. `Status 503, expected 2xx` or
	 * `error rate 4.2% vs baseline 0.3% in checkout (production)`.
	 */
	readonly detail?: string | null
	readonly groupKey: string | null
	/** Shown in place of the group key when set, e.g. an anomaly's "checkout (production)". */
	readonly groupLabel?: string | null
	readonly windowMinutes: number
	readonly incidentId: string | null
	readonly incidentStatus: string
	/** Unicode trend of recent observed values; absent when unavailable. */
	readonly sparkline?: string | null
	/** Public URL of this notification's chart image; absent when there is none. */
	readonly chartUrl?: string | null
	readonly dedupeKey: string
	readonly template?: NotificationTemplateConfig | null
	readonly sentAtMs?: number
}

const round = (value: number, decimals = 2): string => {
	const factor = 10 ** decimals
	return Num.divideUnsafe(Num.round(Num.multiply(value, factor), 0), factor).toString()
}

/**
 * The group key as a human should see it, or `null` when the rule is not
 * grouped.
 *
 * An ungrouped rule stores `UNGROUPED_GROUP_KEY` (`"__total__"`) as its group
 * key — a storage sentinel meaning "the whole rule", not a group anyone named.
 * It was reaching notifications verbatim, so chat messages showed a `Group` field
 * reading `__total__`. `issue-hub.ts` and the web alert-source card already
 * guard against it; the notification path did not.
 */
const displayGroupKey = (groupKey: string | null): string | null =>
	groupKey == null || groupKey === UNGROUPED_GROUP_KEY ? null : groupKey

/**
 * What a notification shows as the group: the observation's own label when it has one (an
 * anomaly's "checkout (production)"), else the group key. An anomaly's key is an incident id,
 * which never reaches a human.
 */
export const displayGroup = (context: {
	readonly groupKey: string | null
	readonly groupLabel?: string | null
	readonly signalType?: string
}): string | null =>
	context.groupLabel ?? (context.signalType === "anomaly" ? null : displayGroupKey(context.groupKey))

/** The group as a card's own field: none when the title already names it. */
export const groupFieldOf = (
	context: Parameters<typeof displayGroup>[0] & { readonly groupInTitle?: boolean },
): string | null => (context.groupInTitle === true ? null : displayGroup(context))

const isHighSurrogate = Num.between({ minimum: 0xd800, maximum: 0xdbff })

/** Clamp to a provider's field limit, marking the cut with an ellipsis and never halving an emoji. */
export const truncate = (value: string, max: number): string => {
	if (value.length <= max) return value
	if (max <= 0) return ""
	const cut = Num.decrement(max)
	const isPairSplit = Option.exists(Str.charCodeAt(Num.decrement(cut))(value), isHighSurrogate)
	return `${Str.slice(0, isPairSplit ? Num.decrement(cut) : cut)(value)}…`
}

// Thousands separators: an unpunctuated `1041923` is unreadable at a glance. A small value keeps
// its first digits, so 0.004 seconds against 0.002 does not read "0 > 0".
const grouped = (value: number): string =>
	new Intl.NumberFormat(
		"en-US",
		Math.abs(value) < 0.1 ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 2 },
	).format(value)

/** The fields every signal-aware formatter needs. */
type SignalContext = Pick<TemplateRenderContext, "signalType" | "signalDisplay">

export const signalDisplayOf = (context: SignalContext): SignalDisplay =>
	context.signalDisplay ?? resolveSignalDisplay({ signalType: context.signalType })

export const formatComparator = (
	value: AlertComparator,
	threshold?: number,
	thresholdUpper?: number | null,
): string => {
	const operator = Match.value(value).pipe(
		Match.when("gt", () => ">"),
		Match.when("gte", () => ">="),
		Match.when("lt", () => "<"),
		Match.when("lte", () => "<="),
		Match.when("eq", () => "="),
		Match.when("neq", () => "!="),
		Match.when("between", () => "between"),
		Match.when("not_between", () => "not between"),
		Match.exhaustive,
	)
	if (threshold == null) return operator
	if (value === "between" || value === "not_between") {
		const upper = thresholdUpper ?? threshold
		return `${operator} ${threshold} and ${upper}`
	}
	return `${operator} ${threshold}`
}

export const formatSignalLabel = (context: SignalContext): string => signalDisplayOf(context).label

export const eventTypeEmoji = (type: string) => {
	const map: Record<string, string> = {
		trigger: "\u{1F6A8}",
		resolve: "\u2705",
		renotify: "\u{1F514}",
		test: "\u{1F9EA}",
	} satisfies Record<string, string>
	return map[type] ?? "\u{1F4E2}"
}

export const formatEventTypeLabel = (type: string) => {
	const map: Record<string, string> = {
		trigger: "Triggered",
		resolve: "Resolved",
		renotify: "Re-notification",
		test: "Test",
	} satisfies Record<string, string>
	return map[type] ?? type
}

/** Unlike `toPrecision`, never in exponent form. */
const TWO_DIGITS = new Intl.NumberFormat("en-US", {
	minimumSignificantDigits: 2,
	maximumSignificantDigits: 2,
})

/** Digits grow as a rate shrinks, so 0.04% against a 0.02% threshold does not read "0% > 0%". */
const formatRatio = (ratio: number): string => {
	const percent = Num.multiply(ratio, 100)
	const size = Math.abs(percent)
	if (size > 0 && size < 0.01) return `${TWO_DIGITS.format(percent)}%`
	return `${round(percent, size < 1 ? 2 : 1)}%`
}

/**
 * Formats by the signal's UNIT, not by its query kind — a `builder_query` over
 * `p95(duration)` is milliseconds just as much as the `p95_latency` preset is.
 */
export const formatSignalMetric = (value: number | null, display: SignalDisplay): string =>
	Option.match(Option.fromNullishOr(value), {
		onNone: () => "n/a",
		onSome: (metric) =>
			Match.value(display.unit).pipe(
				Match.when("ratio", () => formatRatio(metric)),
				Match.when("ms", () => `${grouped(metric)}ms`),
				Match.when("apdex", () => round(metric, 3)),
				Match.when("rpm", () => `${grouped(metric)} rpm`),
				Match.whenOr("count", "plain", () => grouped(metric)),
				Match.when("burn", () => `${round(metric, 1)}x`),
				Match.when("severity", () => (metric >= 2 ? "Critical" : metric >= 1 ? "Warning" : "Normal")),
				Match.exhaustive,
			),
	})

export const formatWindow = (minutes: number): string => {
	if (minutes < 60) return `${minutes}m`
	const hours = Num.divideUnsafe(minutes, 60)
	return Num.remainder(hours, 1) === 0 ? `${hours}h` : `${minutes}m`
}

/**
 * A rule's window as a notification names it. A cost budget has no rolling one: its check
 * reads the period to date, which its detail names. A notice that measured nothing has a zero window.
 */
export const formatRuleWindow = (rule: {
	readonly signalType: string
	readonly windowMinutes: number
}): string =>
	rule.signalType === "cost_budget"
		? "budget period"
		: rule.windowMinutes === 0
			? "n/a"
			: formatWindow(rule.windowMinutes)

export const severityEmoji = (severity: AlertSeverity): string =>
	Match.value(severity).pipe(
		Match.when("critical", () => "\u{1F534}"),
		Match.when("warning", () => "\u{1F7E0}"),
		Match.exhaustive,
	)

export const formatSeverityLabel = (severity: AlertSeverity): string =>
	Match.value(severity).pipe(
		Match.when("critical", () => "Critical"),
		Match.when("warning", () => "Warning"),
		Match.exhaustive,
	)

export const alertAccentColor = (eventType: string, severity: string): string => {
	if (eventType === "resolve") return "#2eb67d"
	if (eventType === "test") return "#36c5f0"
	if (severity === "critical") return "#e01e5a"
	return "#ecb22e"
}

export const discordEmbedColor = (eventType: string, severity: string): number => {
	if (eventType === "resolve") return 0x2eb67d
	if (eventType === "test") return 0x36c5f0
	if (severity === "critical") return 0xe01e5a
	return 0xecb22e
}

type ObservedContext = SignalContext &
	Pick<TemplateRenderContext, "value" | "comparator" | "threshold" | "thresholdUpper" | "detail"> &
	Partial<Pick<TemplateRenderContext, "windowMinutes" | "eventType">>
type ThresholdContext = Omit<ObservedContext, "value">

export const formatThresholdSummary = (context: ThresholdContext): string => {
	const display = signalDisplayOf(context)
	return context.comparator === "between" || context.comparator === "not_between"
		? `${formatComparator(context.comparator)} ${formatSignalMetric(context.threshold, display)} and ${formatSignalMetric(context.thresholdUpper ?? context.threshold, display)}`
		: `${formatComparator(context.comparator)} ${formatSignalMetric(context.threshold, display)}`
}

/** An uptime rule's value is 1 while down; what it says is the check's own error. */
const uptimeObserved = (context: Pick<ObservedContext, "value" | "detail">): string =>
	context.detail ?? (context.value === 1 ? "The check is failing" : "The check is passing")

/** An escalated issue or an overdue finding: nothing was measured over a window, so its detail is the message. */
export const isUnmeasuredNotice = <T extends { windowMinutes?: number; detail?: string | null }>(
	context: T,
): context is T & { readonly detail: string } => context.windowMinutes === 0 && context.detail != null

/** Whether a rule's notifications carry the evaluator's reason as their `detail`. */
export const signalCarriesDetail = (signalType: string): boolean =>
	signalType === "uptime" ||
	signalType === "slo_burn_rate" ||
	signalType === "anomaly" ||
	signalType === "audit" ||
	signalType === "cost_budget" ||
	signalType === "smart_alert"

/** An anomaly rule's value is its severity code; what it says is the detector's sentence. */
const anomalyObserved = (context: Pick<ObservedContext, "value" | "detail">): string =>
	context.detail ??
	(context.value === 2 ? "Critical anomaly" : context.value === 1 ? "Warning anomaly" : "No open anomaly")

const asSentence = (text: string): string => {
	const capitalized = Str.capitalize(text)
	return /[.!?]$/u.test(capitalized) ? capitalized : `${capitalized}.`
}

/** One sentence for an anomaly rule's notification body. */
export const anomalySummaryLine = (
	context: Pick<TemplateRenderContext, "eventType" | "value" | "detail">,
): string =>
	context.eventType === "test"
		? "This is a test notification. Live alerts fire when the anomaly detector opens an anomaly in this rule's scope."
		: asSentence(anomalyObserved(context))

/** A breach without a value is a rule alerting on an empty window; a resolve by hand carries a note. */
export const formatObservedSummary = (context: ObservedContext): string =>
	context.signalType === "uptime"
		? uptimeObserved(context)
		: context.signalType === "anomaly"
			? anomalyObserved(context)
			: (context.signalType === "slo_burn_rate" ||
						context.signalType === "audit" ||
						context.signalType === "cost_budget" ||
						context.signalType === "smart_alert" ||
						isUnmeasuredNotice(context) ||
						isResolutionNote(context.detail)) &&
				  context.detail != null
				? context.detail
				: context.value === null
					? `No data (threshold ${formatThresholdSummary(context)})`
					: // Back within the threshold, so "1.2% > 5%" would state something false.
						context.eventType === "resolve"
						? `${formatSignalMetric(context.value, signalDisplayOf(context))} (threshold ${formatThresholdSummary(context)})`
						: `${formatSignalMetric(context.value, signalDisplayOf(context))} ${formatThresholdSummary(context)}`

/**
 * A notification's subject line without its emoji: `checkout-api is down` for an uptime rule,
 * the rule name and event label for the rest. A resolve with no measured value was a config change.
 */
export const formatAlertHeadline = (
	context: Pick<TemplateRenderContext, "signalType" | "ruleName" | "eventType" | "value"> &
		Partial<Pick<TemplateRenderContext, "severity" | "detail" | "groupKey">>,
): string => {
	// An anomaly names what moved, e.g. `Critical anomaly: error rate 4.2% vs baseline 0.3% in checkout`.
	if (context.signalType === "anomaly" && context.detail != null) {
		if (context.eventType === "resolve") return `${context.ruleName}: anomaly resolved`
		if (context.eventType !== "test" && context.value !== 0) {
			const severity = context.severity === undefined ? "" : `${formatSeverityLabel(context.severity)} `
			return Str.capitalize(`${severity}anomaly: ${context.detail}`)
		}
	}
	// A monitor's certificate group is a warning ahead of expiry, never an outage.
	if (context.signalType === "uptime" && context.groupKey === UPTIME_CERTIFICATE_GROUP_KEY) {
		if (context.eventType === "trigger") return `${context.ruleName}: certificate expires soon`
		if (context.eventType === "renotify") return `${context.ruleName}: certificate still expiring`
		if (context.eventType === "resolve" && context.value === 0)
			return `${context.ruleName}: certificate renewed`
	}
	// An SLO's budget group is a standing warning of its own, never a burn.
	if (context.signalType === "slo_burn_rate" && context.groupKey === SLO_BUDGET_GROUP_KEY) {
		const slo = sloNameFromRuleName(context.ruleName) ?? context.ruleName
		if (context.eventType === "trigger") return `SLO ${slo}: error budget spent`
		if (context.eventType === "renotify") return `SLO ${slo}: error budget still spent`
		if (context.eventType === "resolve")
			return `SLO ${slo}: ${context.value === null ? formatEventTypeLabel("resolve") : "error budget is back"}`
	}
	// Every Maple AI Alerts incident shares one rule, so its all-clear names the service instead.
	if (context.signalType === "smart_alert" && context.eventType === "resolve" && context.groupKey != null)
		return `${context.groupKey}: ${formatEventTypeLabel(context.eventType)}`
	if (context.signalType === "uptime") {
		if (context.eventType === "trigger") return `${context.ruleName} is down`
		if (context.eventType === "renotify") return `${context.ruleName} is still down`
		if (context.eventType === "resolve" && context.value === 0) return `${context.ruleName} is back up`
	}
	return `${context.ruleName}: ${formatEventTypeLabel(context.eventType)}`
}

/** Whether a provider's short title should be the signal's own headline rather than rule and event. */
export const hasSignalHeadline = (signalType: AlertSignalType): boolean =>
	signalType === "uptime" || signalType === "anomaly"

/** One sentence for an uptime rule's notification body. */
export const uptimeSummaryLine = (
	context: Pick<TemplateRenderContext, "eventType" | "value" | "detail">,
): string => {
	if (context.eventType === "test") {
		return "This is a test notification. Live alerts fire when this monitor goes down."
	}
	const text = uptimeObserved(context)
	return /[.!?]$/u.test(text) ? text : `${text}.`
}

export const comparatorBreachPhrase = (context: ThresholdContext): string => {
	const display = signalDisplayOf(context)
	const threshold = formatSignalMetric(context.threshold, display)
	const upper = formatSignalMetric(context.thresholdUpper ?? context.threshold, display)
	return Match.value(context.comparator).pipe(
		Match.whenOr("gt", "gte", () => `above the ${threshold} threshold`),
		Match.whenOr("lt", "lte", () => `below the ${threshold} threshold`),
		Match.when("eq", () => `at the ${threshold} threshold`),
		Match.when("neq", () => `away from the ${threshold} target`),
		Match.when("between", () => `inside the ${threshold}–${upper} range`),
		Match.when("not_between", () => `outside the ${threshold}–${upper} range`),
		Match.exhaustive,
	)
}
