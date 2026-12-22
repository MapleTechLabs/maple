/** The status line above the cards: alerts and page failures in one frame that never changes height. */
import type { View } from "effect/ui"
import { cn } from "@maple/ui/lib/utils"
import type { Html } from "effect/ui/html"
import { pluralize } from "@maple/ui/lib/format"
import * as AsyncData from "@maple/views/data/async-data"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, Order, Record as Rec } from "effect"
import { alertsHref, incidentHref, ruleHref } from "../../kit/alert-links"
import type { HealthIncident } from "../../kit/service-health"
import { smartAlertsHref } from "../alerts/model/smart/data"

/** One rule with open incidents: its worst severity and how many of its groups are open. */
export type FiringRule = Readonly<{
	ruleId: string
	ruleName: string
	signalType?: HealthIncident["signalType"]
	severity: HealthIncident["severity"]
	openGroups: number
	/** Its worst open incident, whose page lists the rule's other open groups. */
	incidentId?: string | undefined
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
			const worst = Arr.findFirst(group, (incident) => incident.severity === "critical")
			return {
				ruleId: first.ruleId,
				ruleName: first.ruleName,
				signalType: first.signalType,
				severity: Arr.some(group, (incident) => incident.severity === "critical")
					? "critical"
					: "warning",
				openGroups: group.length,
				incidentId: Option.getOrElse(worst, () => first).id,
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

/** A firing rule: its name to its open incident, then its severity and, past one, its open groups. */
const RuleItem = <M>(h: Html.H<M>, rule: FiringRule, hasSmartAlerts: boolean, className?: string) =>
	HStack(h, { gap: "1.5", shrink: true, className: cn("min-w-0", className) }).children(
		TextLink(h, {
			href:
				rule.signalType === "smart_alert"
					? hasSmartAlerts
						? smartAlertsHref()
						: alertsHref({ signal: "smart_alert" })
					: rule.incidentId === undefined
						? ruleHref(rule.ruleId)
						: incidentHref(rule.incidentId),
			tone: "inherit",
			className: "min-w-0",
		}).children(Typography(h, { size: "sm", weight: "medium", truncate: true }).children(rule.ruleName)),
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

const FRAME = "@container/status h-10 shrink-0 overflow-hidden rounded-md border px-4"

const Label = <M>(h: Html.H<M>, text: string) =>
	Typography(h, { size: "sm", weight: "medium", className: "shrink-0" }).children(text)
/** Links give way first on a narrow line: what is wrong matters more than where to read on. */
const WIDE_ONLY = "hidden @2xl/status:flex"

const InboxLink = <M>(h: Html.H<M>, text: string, className?: string) =>
	TextLink(h, {
		href: alertsHref({}),
		tone: "muted",
		size: "xs",
		className: cn("shrink-0", className),
	}).children(`${text} →`)

const Firing = <M>(h: Html.H<M>, firing: Arr.NonEmptyReadonlyArray<FiringRule>, hasSmartAlerts: boolean) => {
	const worst = Arr.headNonEmpty(firing).severity
	const named = Arr.take(firing, NAMED_RULES)
	return [
		StatusDot(h, { tone: dotToneOf(worst) }),
		Typography(h, {
			size: "sm",
			weight: "medium",
			tone: textToneOf(worst),
			className: "shrink-0",
		}).children("Firing now"),
		HStack(h, { gap: "4", shrink: true, className: "min-w-0" }).children(
			// A narrow line names the worst rule and counts the rest from it.
			Arr.map(named, (rule, i) =>
				RuleItem(h, rule, hasSmartAlerts, i === 0 ? undefined : "hidden @3xl/status:flex"),
			),
			firing.length > 1
				? InboxLink(h, `+${Num.decrement(firing.length)} more`, "@3xl/status:hidden")
				: null,
			firing.length > named.length
				? InboxLink(
						h,
						`+${Num.subtract(firing.length, named.length)} more`,
						"hidden @3xl/status:inline-flex",
					)
				: null,
		),
	]
}

export type StatusLineInputs<M> = Readonly<{
	/** `Failure`: the live sync failed or stalled. */
	incidents: AsyncData.AsyncData<ReadonlyArray<HealthIncident>, "Unavailable">
	rules: AsyncData.AsyncData<ReadonlyArray<string>, "Unavailable">
	hasSmartAlerts: boolean
	/** The page-level read that failed, said here so it moves nothing. */
	failure: Readonly<{ failure: LoadFailure; title: string; onRetry: M }> | null
}>

/**
 * One line that is always there: checking, all clear, firing, or unable to tell. Firing rules tone it
 * by the worst of them; open anomalies stay a muted link.
 */
export const StatusLine = <M>(h: Html.H<M>, inputs: StatusLineInputs<M>) => {
	const { incidents, hasSmartAlerts, failure } = inputs
	const isKnown = AsyncData.isSuccess(incidents)
	const summary = heroSummaryOf(
		isKnown ? incidents.data : [],
		AsyncData.isSuccess(inputs.rules) ? inputs.rules.data : [],
	)
	const firing = summary.firing
	const isFiring = Arr.isReadonlyArrayNonEmpty(firing)
	const left: ReadonlyArray<View.Content<M>> = isFiring
		? Firing(h, firing, hasSmartAlerts)
		: isKnown
			? [StatusDot(h, { tone: "ok" }), Label(h, "No alerts firing")]
			: AsyncData.isFailure(incidents)
				? [
						StatusDot(h, { tone: "warn" }),
						Label(h, "Couldn't load alert status"),
						Typography(h, {
							size: "xs",
							tone: "muted",
							truncate: true,
							className: "hidden @2xl/status:inline",
						}).children("Firing alerts are not shown."),
					]
				: [
						StatusDot(h, { tone: "neutral" }),
						HStack(h, { className: "h-5" })
							.key("checking")
							.children(Skeleton(h, { className: "h-3 w-32" })),
					]
	const share = isFiring
		? firingShare(summary)
		: AsyncData.isSuccess(inputs.rules)
			? `${summary.rulesEnabled} enabled ${pluralize(summary.rulesEnabled, "rule")}`
			: "View alerts"
	const tone = !isFiring
		? "bg-card"
		: Arr.headNonEmpty(firing).severity === "critical"
			? "border-severity-error-a3 bg-severity-error-a1"
			: "border-severity-warn-a3 bg-severity-warn-a1"
	return HStack(h, { gap: "4", className: cn(FRAME, tone) }).children(
		HStack(h, {
			gap: "2",
			shrink: true,
			grow: true,
			// Unless a rule fires, a phone gives the whole line to the failure.
			className: cn("overflow-hidden", failure !== null && !isFiring && WIDE_ONLY),
		})
			.attrs({
				role: "status",
				"aria-label": "Alert status",
				"aria-busy": AsyncData.isLoading(incidents) ? "true" : undefined,
			})
			.children(left),
		failure !== null
			? ErrorState(h, {
					...failure,
					variant: "quiet",
					hasVisibleMessage: true,
					// On a phone a firing rule outranks it; Reload in the header asks again.
					className: cn("min-w-0", isFiring && WIDE_ONLY),
				})
			: HStack(h, { gap: "4", className: cn("shrink-0", isFiring && WIDE_ONLY) }).children(
					summary.anomalyCount > 0 && !AsyncData.isLoading(inputs.rules)
						? AnomalyLink(h, summary.anomalyCount)
						: null,
					// Waits for the rules it counts, so the link never changes under the pointer.
					isKnown && !AsyncData.isLoading(inputs.rules)
						? InboxLink(h, share, summary.anomalyCount > 0 ? WIDE_ONLY : undefined)
						: null,
				),
	)
}
