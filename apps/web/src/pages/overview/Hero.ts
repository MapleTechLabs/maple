/** The one-line alert strip above the health rail; nothing when all is clear. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { pluralize } from "@maple/ui/lib/format"
import { Card, CardPanel } from "@maple/views/kit/Card"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Order, Record as Rec } from "effect"
import { alertsHref, ruleHref } from "../../kit/alert-links"
import type { HealthIncident } from "../../kit/service-health"
import { smartAlertsHref } from "../alerts/model/smart/data"

/** One rule with open incidents: its worst severity and how many of its groups are open. */
export type FiringRule = Readonly<{
	ruleId: string
	ruleName: string
	signalType?: HealthIncident["signalType"]
	severity: HealthIncident["severity"]
	openGroups: number
}>

export type HeroSummary = Readonly<{
	/** Rules with open incidents, anomaly rules' excluded: critical first, then most groups, then name. */
	firing: ReadonlyArray<FiringRule>
	/** Open incidents of anomaly rules. */
	anomalyCount: number
	rulesEnabled: number
	/** Firing rules that are enabled; a disabled rule's incident lingers until its resolve syncs. */
	enabledFiring: number
}>

/** Rules the strip names before "+N more". */
const NAMED_RULES = 2

const byUrgency = Order.combineAll<FiringRule>([
	Order.mapInput(Order.Boolean, (rule) => rule.severity !== "critical"),
	Order.mapInput(Order.flip(Order.Number), (rule) => rule.openGroups),
	Order.mapInput(Order.String, (rule) => rule.ruleName),
])

/** The strip's rules from the alert incidents and the enabled rules' ids. Anomaly rules' incidents are open anomalies. */
export const heroSummaryOf = (
	incidents: ReadonlyArray<HealthIncident>,
	enabledRuleIds: ReadonlyArray<string>,
): HeroSummary => {
	const openAll = Arr.filter(incidents, (incident) => incident.status === "open")
	const open = Arr.filter(openAll, (incident) => incident.signalType !== "anomaly")
	const firing = Arr.map(
		Rec.values(Arr.groupBy(open, (incident) => incident.ruleId)),
		(group): FiringRule => {
			const first = Arr.headNonEmpty(group)
			return {
				ruleId: first.ruleId,
				ruleName: first.ruleName,
				signalType: first.signalType,
				severity: Arr.some(group, (incident) => incident.severity === "critical")
					? "critical"
					: "warning",
				openGroups: group.length,
			}
		},
	)
	const enabled = new Set(enabledRuleIds)
	return {
		firing: Arr.sort(firing, byUrgency),
		anomalyCount: Num.subtract(openAll.length, open.length),
		rulesEnabled: enabled.size,
		enabledFiring: Arr.filter(firing, (rule) => enabled.has(rule.ruleId)).length,
	}
}

const dotToneOf = (severity: FiringRule["severity"]) => (severity === "critical" ? "crit" : "warn")
const textToneOf = (severity: FiringRule["severity"]) => (severity === "critical" ? "error" : "warning")

// Anomalies are hints, not pages: a quiet link to the inbox, never a tinted card of their own.
const AnomalyLink = <M>(h: Html.H<M>, count: number) =>
	TextLink(h, {
		href: alertsHref({ signal: "anomaly" }),
		tone: "muted",
		size: "xs",
		className: "shrink-0",
	}).children(
		StatusDot(h, { tone: "warn" }),
		`${count} ${pluralize(count, "open anomaly", "open anomalies")} →`,
	)

/** A firing rule: its name to its page, then its severity and, past one, its open groups. */
const RuleItem = <M>(h: Html.H<M>, rule: FiringRule, hasSmartAlerts: boolean) =>
	HStack(h, { gap: "1.5", shrink: true, className: "min-w-0" }).children(
		TextLink(h, {
			href:
				rule.signalType === "smart_alert"
					? hasSmartAlerts
						? smartAlertsHref()
						: alertsHref({ signal: "smart_alert" })
					: ruleHref(rule.ruleId),
			tone: "inherit",
			className: "min-w-0",
		}).children(
			Typography(h, { size: "sm", weight: "medium", truncate: true }).children(rule.ruleName),
		),
		Typography(h, { size: "xs", tone: "muted", numeric: true, className: "shrink-0" }).children(
			Typography(h, { tone: textToneOf(rule.severity) }).children(rule.severity),
			rule.openGroups > 1 ? ` · ${rule.openGroups} groups` : null,
		),
	)

/** "2 of 19 enabled rules firing", counting only enabled rules; "View alerts" when none of them fire. */
const firingShare = (summary: HeroSummary): string =>
	summary.enabledFiring > 0
		? `${summary.enabledFiring} of ${summary.rulesEnabled} enabled ${pluralize(summary.rulesEnabled, "rule")} firing`
		: "View alerts"

const FiringStrip = <M>(
	h: Html.H<M>,
	firing: Arr.NonEmptyReadonlyArray<FiringRule>,
	summary: HeroSummary,
	hasSmartAlerts: boolean,
) => {
	const worst = Arr.headNonEmpty(firing).severity
	const named = Arr.take(firing, NAMED_RULES)
	const rest = Num.subtract(firing.length, named.length)
	const inbox = alertsHref({})
	return Card(
		h,
		worst === "critical"
			? "border-severity-error-a3 bg-severity-error-a1"
			: "border-severity-warn-a3 bg-severity-warn-a1",
	).children(
		CardPanel(h, "flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2").children(
			HStack(h, { gap: "2", shrink: true, wrap: true, className: "min-w-0 gap-y-1" }).children(
				StatusDot(h, { tone: dotToneOf(worst) }),
				Typography(h, { size: "sm", weight: "medium", tone: textToneOf(worst) }).children(
					"Firing now",
				),
				HStack(h, { gap: "4", shrink: true, wrap: true, className: "min-w-0 gap-y-1" }).children(
					Arr.map(named, (rule) => RuleItem(h, rule, hasSmartAlerts)),
					rest > 0
						? TextLink(h, {
								href: inbox,
								tone: "muted",
								size: "xs",
								className: "shrink-0",
							}).children(`+${rest} more`)
						: null,
				),
			),
			HStack(h, { gap: "4", className: "ml-auto" }).children(
				summary.anomalyCount > 0 ? AnomalyLink(h, summary.anomalyCount) : null,
				TextLink(h, { href: inbox, tone: "muted", size: "xs", className: "shrink-0" }).children(
					`${firingShare(summary)} →`,
				),
			),
		),
	)
}

/**
 * The alert strip, absent when all clear. Firing rules get a card toned by the worst of them; open
 * anomalies are a muted link beside it, or alone on a line when nothing fires.
 */
export const AlertFiringHero = <M>(
	h: Html.H<M>,
	summary: HeroSummary,
	hasSmartAlerts = false,
): ReadonlyArray<View.Content<M>> => {
	if (Arr.isReadonlyArrayNonEmpty(summary.firing))
		return [FiringStrip(h, summary.firing, summary, hasSmartAlerts)]
	if (summary.anomalyCount > 0)
		return [HStack(h, { justify: "end" }).children(AnomalyLink(h, summary.anomalyCount))]
	return []
}
