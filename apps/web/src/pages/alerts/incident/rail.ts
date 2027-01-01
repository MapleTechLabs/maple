/** The incident's right column: its escalation, its rule's groups, where to look next and the rule. */
import { breachSideFor } from "@maple/alerting-core/tiers"
import {
	type AlertComparator,
	type AlertIncidentDocument,
	type AlertRuleDocument,
	isManagedSignalType,
} from "@maple/domain/http"
import type { V2AlertIncidentEscalation } from "@maple/domain/http/v2"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatWarehouseDateTime } from "@maple/query-client"
import { pluralize } from "@maple/ui/lib/format"
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { formatSignalValue, ruleDisplaySignal, stateDisplaySignal } from "@maple/web-data/alerts/form-utils"
import { conditionPhrase, incidentGroup, signalTitle } from "@maple/web-data/alerts/incident-timeline"
import type { AlertRuleStateRow } from "@maple/web-data/collections/alerts"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { DetailRailGroup } from "@maple/views/kit/DetailRail"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Order } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../route"
import { createHref, incidentHref, ruleHref } from "../../../kit/alert-links"
import { routingTabHref, runView } from "../model/shared/escalation-chains"
import { smartAlertsHref } from "../model/smart/data"

const GROUP_ROW_LIMIT = 8
const DAY_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

const RailSection = <M>(
	h: Html.H<M>,
	title: string,
	action: View.Content<M> | null,
	children: View.Children<M, never>,
) => DetailRailGroup(h, title).children(children, action)

/** Breaching groups first, then the value furthest past the limit; a group with no value is last. */
export const byBreachThenValue = (comparator: AlertComparator): Order.Order<AlertRuleStateRow> => {
	const isBelow = breachSideFor(comparator) === "below"
	return Order.combine(
		Order.mapInput(Order.Number, (row: AlertRuleStateRow) => Number(row.last_status !== "breached")),
		Order.mapInput(
			isBelow ? Order.Number : Order.flip(Order.Number),
			(row: AlertRuleStateRow) => row.last_value ?? (isBelow ? Infinity : -Infinity),
		),
	)
}

const GroupsSection = <M>(
	h: Html.H<M>,
	rule: AlertRuleDocument,
	incident: AlertIncidentDocument,
	states: ReadonlyArray<AlertRuleStateRow>,
	openIncidents: ReadonlyArray<AlertIncidentDocument>,
) => {
	const rows = Arr.sort(states, byBreachThenValue(rule.comparator))
	const breaching = Arr.filter(rows, (row) => row.last_status === "breached").length
	const openByGroup = new Map(Arr.map(openIncidents, (open) => [open.groupKey, open]))
	// A past anomaly's group key is an incident id; people see the stored label instead.
	const groupName = (groupKey: string): string =>
		openByGroup.get(groupKey)?.groupLabel ??
		(groupKey === incident.groupKey ? incident.groupLabel : null) ??
		(rule.signalType === "anomaly" ? "Anomaly" : groupKey)
	return RailSection(h, `Groups · ${breaching} of ${rows.length} breaching`, null, [
		h.ul.class("space-y-2").children(
			Arr.map(Arr.take(rows, GROUP_ROW_LIMIT), (row) => {
				const breached = row.last_status === "breached"
				const open = openByGroup.get(row.group_key)
				const current = row.group_key === incident.groupKey
				return HStack(h, { gap: "2", align: "center", as: "li", className: "text-sm" })
					.key(row.group_key)
					.children(
						StatusDot(h, {
							tone: breached ? "crit" : row.last_status == null ? "neutral" : "ok",
						}),
						open != null && !current
							? TextLink(h, {
									href: incidentHref(open.id),
									tone: "inherit",
									className: "block min-w-0 flex-1 truncate",
								}).children(groupName(row.group_key))
							: h.span
									.class(
										cn(
											typographyClass({ truncate: true, className: "min-w-0 flex-1" }),
											current && "font-medium",
										),
									)
									.children(groupName(row.group_key)),
						h.span
							.class(
								cn(
									typographyClass({ size: "xs", numeric: true }),
									breached ? "text-severity-error" : "text-muted-foreground",
								),
							)
							.children(formatSignalValue(stateDisplaySignal(row, rule), row.last_value)),
					)
			}),
		),
		rows.length > GROUP_ROW_LIMIT &&
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				String(Num.subtract(rows.length, GROUP_ROW_LIMIT)),
				" more groups",
			),
	])
}

const EvidenceLink = <M>(h: Html.H<M>, detail: string, link: View.Content<M>) =>
	h.li
		.class("space-y-0.5")
		.children(link, Typography(h, { size: "xs", tone: "muted", as: "p" }).children(detail))

const incidentServices = (
	rule: AlertRuleDocument | null,
	incident: AlertIncidentDocument,
): ReadonlyArray<string> => {
	if (incident.labels?.service != null) return [incident.labels.service]
	const group = incidentGroup(incident)
	if (group != null && rule?.groupBy?.length === 1 && rule.groupBy[0] === "service.name") return [group]
	return rule?.serviceNames ?? []
}

const incidentEnvironments = (
	rule: AlertRuleDocument | null,
	incident: AlertIncidentDocument,
): ReadonlyArray<string> =>
	incident.labels?.environment === undefined ? (rule?.environments ?? []) : [incident.labels.environment]

/**
 * The spans the rule measured. A signal reads entry spans, and most services never own a trace's root,
 * so the list is per span. A latency incident opens on the spans over its threshold, slowest first.
 */
export const evidenceSearch = (rule: AlertRuleDocument | null, incident: AlertIncidentDocument) => {
	const services = incidentServices(rule, incident)
	const environments = incidentEnvironments(rule, incident)
	const isSlow =
		(incident.signalType === "p95_latency" || incident.signalType === "p99_latency") &&
		(incident.comparator === "gt" || incident.comparator === "gte")
	return {
		...(services.length > 0 && { services: [...services], rootOnly: false }),
		...(environments.length > 0 && { deploymentEnvs: [...environments] }),
		...(incident.signalType === "error_rate" && { hasError: true }),
		...(isSlow && {
			minDurationMs: incident.threshold,
			sortBy: "durationMs" as const,
			sortDir: "desc" as const,
		}),
	}
}

const EvidenceSection = <M>(
	h: Html.H<M>,
	rule: AlertRuleDocument | null,
	incident: AlertIncidentDocument,
	window: Readonly<{ start: number; end: number }>,
) => {
	const services = incidentServices(rule, incident)
	const range = {
		startTime: formatWarehouseDateTime(window.start),
		endTime: formatWarehouseDateTime(window.end),
	}
	const environments = incidentEnvironments(rule, incident)
	const named = services.length > 0 ? Arr.join(services, ", ") : "all services"
	const scope = environments.length > 0 ? `${named} in ${Arr.join(environments, ", ")}` : named
	const tracesSearch = evidenceSearch(rule, incident)
	const isErrorRate = incident.signalType === "error_rate"
	return RailSection(h, "Evidence", null, [
		h.ul.class("space-y-3 text-sm").children(
			incident.errorIssueId != null &&
				EvidenceLink(
					h,
					"The error issue behind this alert",
					TextLink(h, {
						href: hrefOf(AppRoute.ErrorIssue({ issueId: incident.errorIssueId, search: range })),
						tone: "inherit",
					}).children("Linked error issue"),
				),
			EvidenceLink(
				h,
				`${scope}, incident window`,
				TextLink(h, {
					href: hrefOf(AppRoute.Traces({ search: { ...tracesSearch, ...range } })),
					tone: "inherit",
				}).children(isErrorRate ? "Error traces" : "Traces"),
			),
			EvidenceLink(
				h,
				`${scope}, incident window`,
				TextLink(h, {
					href: hrefOf(
						AppRoute.Logs({
							search: {
								services: tracesSearch.services,
								deploymentEnvs: tracesSearch.deploymentEnvs,
								...range,
							},
						}),
					),
					tone: "inherit",
				}).children("Logs"),
			),
		),
	])
}

const RuleSection = <M>(
	h: Html.H<M>,
	rule: AlertRuleDocument,
	ruleIncidents: ReadonlyArray<AlertIncidentDocument>,
	now: number,
	hasSmartAlerts: boolean,
) => {
	const recent = Arr.filter(
		ruleIncidents,
		(i) => Num.subtract(now, toEpochMs(i.firstTriggeredAt)) <= Num.multiply(30, DAY_MS),
	)
	const durations = Arr.sort(
		Arr.flatMap(recent, (i) =>
			i.resolvedAt != null
				? [Num.subtract(toEpochMs(i.resolvedAt), toEpochMs(i.firstTriggeredAt))]
				: [],
		),
		Order.Number,
	)
	const median = Arr.get(durations, Math.floor(Num.divideUnsafe(durations.length, 2)))
	const scope = Arr.filter(
		[
			rule.groupBy != null && rule.groupBy.length > 0
				? `split by ${Arr.join(rule.groupBy, ", ")}`
				: null,
			rule.environments.length > 0 ? Arr.join(rule.environments, ", ") : null,
		],
		(part) => part != null,
	)
	const breaches = rule.consecutiveBreachesRequired
	const summary = `${signalTitle(rule.signalType)} ${conditionPhrase({ ...rule, signalType: ruleDisplaySignal(rule) })} over ${rule.windowMinutes}m, ${breaches} ${breaches === 1 ? "check" : "checks in a row"} to open${scope.length > 0 ? `, ${Arr.join(scope, ", ")}` : ""}.`
	// A monitor's or SLO's rule is edited through its owner, so it keeps only the history.
	const isSmartAlert = rule.signalType === "smart_alert"
	const isManaged = isManagedSignalType(rule.signalType)
	return RailSection(
		h,
		"Rule",
		isSmartAlert
			? hasSmartAlerts
				? TextLink(h, {
						href: smartAlertsHref(),
						tone: "primary",
						weight: "normal",
						size: "xs",
						className: "w-fit",
					}).children("Configure")
				: null
			: isManaged
				? null
				: TextLink(h, {
						href: createHref({ ruleId: rule.id }),
						tone: "primary",
						weight: "normal",
						size: "xs",
						className: "w-fit",
					}).children("Edit rule"),
		[
			h.div.class("space-y-2").children(
				isSmartAlert
					? hasSmartAlerts
						? TextLink(h, {
								href: smartAlertsHref(),
								tone: "inherit",
								size: "sm",
								className: "block",
							}).children("Maple AI Alerts")
						: Typography(h, { size: "sm", weight: "medium", as: "p" }).children("Maple AI Alerts")
					: !isManaged &&
							TextLink(h, {
								href: ruleHref(rule.id),
								tone: "inherit",
								size: "sm",
								className: "block",
							}).children(rule.name),
				isSmartAlert
					? Typography(h, {
							size: "xs",
							tone: "muted",
							as: "p",
							className: "leading-relaxed",
						}).children(
							"Checks every service against its learned baseline each minute and raises critical alerts or warnings.",
						)
					: !isManaged &&
							Typography(h, {
								size: "xs",
								tone: "muted",
								as: "p",
								className: "leading-relaxed",
							}).children(summary),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					"Fired ",
					String(recent.length),
					" ",
					pluralize(recent.length, "time"),
					" in 30d",
					median._tag === "Some"
						? ` · median ${Num.ReducerMax.combine(1, Num.round(Num.divideUnsafe(median.value, 60_000), 0))}m`
						: "",
				),
			),
		],
	)
}

const RUN_TONE = { escalating: "warn", paused: "neutral", finished: "neutral" } as const satisfies Record<
	ReturnType<typeof runView>["state"],
	Tone
>

/** The chain paging this incident, where it stands, and when it pages next. */
export const EscalationSection = <M>(
	h: Html.H<M>,
	run: V2AlertIncidentEscalation,
	incident: AlertIncidentDocument,
	timeZone: string,
	now: number,
) => {
	const view = runView(run, incident.acknowledgedAt !== null, timeZone, now)
	return RailSection(
		h,
		"Escalation",
		TextLink(h, { size: "xs", href: routingTabHref(), tone: "muted", className: "w-fit" }).children(
			"View chains",
		),
		[
			VStack(h, { gap: "1.5" }).children(
				HStack(h, { gap: "2" }).children(
					StatusDot(h, { tone: RUN_TONE[view.state] }),
					Typography(h, { size: "sm", weight: "medium" }).children(view.label),
				),
				Typography(h, { size: "sm", truncate: true, as: "p" })
					.attr("title", run.chain_name)
					.children(run.chain_name),
				Typography(h, { size: "xs", tone: "muted", as: "p", numeric: true }).children(view.detail),
				Typography(h, { size: "xs", tone: "muted", as: "p", numeric: true }).children(
					String(run.steps_sent),
					" ",
					pluralize(run.steps_sent, "step"),
					view.state === "finished" ? " paged" : " paged so far",
				),
			),
		],
	)
}

export type EscalationResult = AsyncResult.AsyncResult<V2AlertIncidentEscalation | null, LoadFailure>

/** The run once read, a note after it failed, nothing while it loads or for an incident without one. */
const EscalationBlock = <M>(
	h: Html.H<M>,
	escalation: EscalationResult,
	incident: AlertIncidentDocument,
	timeZone: string,
	now: number,
) =>
	AsyncResult.isSuccess(escalation)
		? escalation.value === null
			? undefined
			: EscalationSection(h, escalation.value, incident, timeZone, now)
		: // While loading, most incidents have no chain, so the rail stays as it is rather than shift.
			AsyncResult.isFailure(escalation)
			? RailSection(h, "Escalation", null, [
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"Couldn't load the escalation",
					),
				])
			: undefined

export const IncidentRail = <M>(
	h: Html.H<M>,
	options: Readonly<{
		rule: AlertRuleDocument | null
		incident: AlertIncidentDocument
		states: ReadonlyArray<AlertRuleStateRow>
		ruleIncidents: ReadonlyArray<AlertIncidentDocument>
		window: Readonly<{ start: number; end: number }>
		now: number
		escalation: EscalationResult
		timeZone: string
		hasSmartAlerts?: boolean
	}>,
) => {
	const { rule, incident, states } = options
	const isGrouped = rule != null && rule.groupBy != null && rule.groupBy.length > 0 && states.length > 1
	return VStack(h, {}).children(
		EscalationBlock(h, options.escalation, incident, options.timeZone, options.now),
		isGrouped &&
			rule !== null &&
			GroupsSection(
				h,
				rule,
				incident,
				states,
				Arr.filter(options.ruleIncidents, (i) => i.status === "open"),
			),
		EvidenceSection(h, rule, incident, options.window),
		rule !== null &&
			RuleSection(h, rule, options.ruleIncidents, options.now, options.hasSmartAlerts === true),
	)
}
