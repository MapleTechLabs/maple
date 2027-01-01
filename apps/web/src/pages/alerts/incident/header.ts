/** The incident's header: its title, what it watches, its state, and the actions on it. */
import type { AlertIncidentDocument, AlertRuleDocument } from "@maple/domain/http"
import type { V2Investigation } from "@maple/domain/http/v2"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { isSloBudgetIncident } from "@maple/domain/slo"
import { formatDateInTimezone, formatTimeInTimezone } from "@maple/ui/lib/timezone-format"
import {
	formatAlertDuration,
	formatSignalValue,
	recordedDisplaySignal,
	signalLabels,
} from "@maple/web-data/alerts/form-utils"
import {
	acknowledgedLine,
	budgetUsedLabel,
	conditionPhrase,
	holdReasonLabel,
	incidentGroup,
	signalTitle,
	timeToAcknowledge,
} from "@maple/web-data/alerts/incident-timeline"
import { incidentTitle, isQueryIncident } from "@maple/web-data/alerts/overview-derive"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import { TextLink } from "@maple/views/kit/TextLink"
import { flowHref, runHref } from "../model/flows/data"
import type { IncidentFlow } from "./derive"
import { AppRoute, hrefOf } from "../../../route"
import { msIso } from "../../../kit/alert-time"
import { AiCardAction } from "../../../kit/AiCardGate"
import { AlertSeverityBadge } from "../../../kit/AlertMarks"
import { DetailTitle } from "../../../kit/DetailHeader"
import { GatedControl } from "../../../kit/GatedControl"
import type { Grants } from "../../../kit/session-grants"

/** What a resolve by hand does, said before it is done: the all-clear cannot be taken back. */
export const RESOLVE_DIALOG_DESCRIPTION =
	"Everyone this incident notified gets the all-clear, and its escalation stops. If the rule still breaches, no new incident opens for it until a check reads healthy or reads no data, and for a day at most."

const StatusLine = <M>(
	h: Html.H<M>,
	incident: AlertIncidentDocument,
	now: number,
	timeZone: string,
): ReadonlyArray<View.Content<M> | string> => {
	const at = (iso: string) =>
		Timestamp(h, {
			value: iso,
			timeZone,
			nowMs: now,
			label:
				formatDateInTimezone(iso, { timeZone }) === formatDateInTimezone(now, { timeZone })
					? formatTimeInTimezone(iso, { timeZone })
					: `${formatDateInTimezone(iso, { timeZone })} ${formatTimeInTimezone(iso, { timeZone })}`,
		})
	const waited = timeToAcknowledge(incident)
	if (incident.status === "resolved")
		return [
			"Resolved ",
			...(incident.resolvedAt ? [at(incident.resolvedAt)] : []),
			` · lasted ${formatAlertDuration(incident.firstTriggeredAt, incident.resolvedAt)}`,
			...(waited == null ? [] : [` · acknowledged after ${waited}`]),
		]
	const acked = acknowledgedLine(incident)
	const ackSuffix: ReadonlyArray<View.Content<M> | string> =
		acked === null || incident.acknowledgedAt === null
			? []
			: [
					` · ${acked} at `,
					at(incident.acknowledgedAt),
					...(waited == null
						? []
						: [
								incident.acknowledgedAt === incident.firstAcknowledgedAt
									? `, ${waited} after it opened`
									: `, first acknowledged after ${waited}`,
							]),
				]
	if (incident.holdReason != null)
		return [`Waiting on data · ${holdReasonLabel[incident.holdReason]}`, ...ackSuffix]
	return [
		`Open ${formatAlertDuration(incident.firstTriggeredAt, msIso(now))} · since `,
		at(incident.firstTriggeredAt),
		...ackSuffix,
	]
}

const sublineOf = (incident: AlertIncidentDocument, rule: AlertRuleDocument | null): string => {
	const group = incidentGroup(incident)
	const isQuery = isQueryIncident(incident)
	const parts =
		incident.signalType === "uptime"
			? ["Uptime check", group]
			: // An anomaly's severity badge says how bad it is: no threshold to read out.
				incident.signalType === "anomaly"
				? [`Rule ${rule?.name ?? incident.ruleName}`, "opened by anomaly detection, since removed"]
				: incident.signalType === "smart_alert"
					? ["Maple AI Alerts", "scored continuously against learned baselines"]
					: isSloBudgetIncident(incident)
						? [
								// A spent budget is no burn: it reads the share used, never a factor.
								"SLO error budget",
								incident.status === "resolved"
									? null
									: Str.uncapitalize(budgetUsedLabel(incident.lastObservedValue)),
							]
						: incident.signalType === "slo_burn_rate"
							? [
									"SLO burn rate",
									// A resolved incident's last value is the healthy burn it ended on.
									incident.status === "resolved"
										? null
										: `now ${formatSignalValue(incident.signalType, incident.lastObservedValue)}`,
									group,
								]
							: [
									isQuery ? group : `Rule ${rule?.name ?? incident.ruleName}`,
									`${isQuery ? "value" : Str.toLowerCase(signalLabels[incident.signalType])} ${conditionPhrase({ ...incident, signalType: recordedDisplaySignal(incident, rule) })}${rule != null ? ` over ${rule.windowMinutes}m` : ""}`,
									rule != null && rule.environments.length > 0
										? Arr.join(rule.environments, ", ")
										: null,
								]
	return Arr.join(
		Arr.filter(parts, (part) => part != null),
		" · ",
	)
}

/** A flow's incident: named after the flow, with the flow, its run and the rule that started it. */
const FlowHeaderTitle = <M>(
	h: Html.H<M>,
	incident: AlertIncidentDocument,
	rule: AlertRuleDocument | null,
	now: number,
	timeZone: string,
	badges: ReadonlyArray<View.Content<M>>,
	flow: IncidentFlow,
) =>
	DetailTitle(h, {
		kind: ["Incident"],
		title: [incident.ruleName],
		description: [
			TextLink(h, { href: flowHref(flow.id), size: "sm" }).children("Alert flow"),
			...(flow.runId === null
				? []
				: [" · ", TextLink(h, { href: runHref(flow.runId), size: "sm" }).children("This run")]),
			...(rule === null ? [] : [` · started by ${rule.name}`]),
		],
		meta: [
			AlertSeverityBadge(h, incident.severity),
			...badges,
			Typography(h, { size: "xs", tone: "muted" }).children(StatusLine(h, incident, now, timeZone)),
		],
	})

/** `flow`: the alert flow that opened the incident, shown only in the `alertFlows` rollout. */
export const HeaderTitle = <M>(
	h: Html.H<M>,
	incident: AlertIncidentDocument,
	rule: AlertRuleDocument | null,
	now: number,
	timeZone: string,
	badges: ReadonlyArray<View.Content<M>> = [],
	flow: IncidentFlow | null = null,
) => {
	if (flow !== null) return FlowHeaderTitle(h, incident, rule, now, timeZone, badges, flow)
	const group = incidentGroup(incident)
	const isNamed =
		incident.signalType === "uptime" ||
		incident.signalType === "slo_burn_rate" ||
		isQueryIncident(incident) ||
		incident.signalType === "anomaly" ||
		incident.signalType === "smart_alert"
	// An uptime or SLO incident names its monitor or SLO, a query incident its rule, an anomaly or AI alert its service.
	const title = isNamed
		? incidentTitle(incident)
		: `${signalTitle(incident.signalType)} ${formatSignalValue(incident.signalType, incident.lastObservedValue)}${group != null ? ` on ${group}` : ""}`
	return DetailTitle(h, {
		kind: ["Incident"],
		title: [title],
		description: [sublineOf(incident, rule)],
		meta: [
			AlertSeverityBadge(h, incident.severity),
			...(incident.signalType === "smart_alert"
				? [
						Badge(h, { variant: "outline", size: "sm", className: "gap-1" }).children(
							Icon(h, "SparkleStarIcon", { size: 11, className: "text-primary" }),
							"Maple AI",
						),
					]
				: []),
			...badges,
			Typography(h, { size: "xs", tone: "muted" }).children(StatusLine(h, incident, now, timeZone)),
		],
	})
}

/** The Acknowledge or Unacknowledge button; nothing once the incident resolved. */
export const AcknowledgeAction = <M>(
	h: Html.H<M>,
	options: Readonly<{
		incident: AlertIncidentDocument
		isLoading: boolean
		isDisabled?: boolean
		onAcknowledge: (acknowledged: boolean) => M
	}>,
) => {
	if (options.incident.status !== "open") return undefined
	const acknowledged = options.incident.acknowledgedAt !== null
	return Button(
		h,
		{
			variant: acknowledged ? "outline" : "default",
			size: "sm",
			isLoading: options.isLoading,
			isDisabled: options.isDisabled,
		},
		acknowledged ? ["Unacknowledge"] : [Icon(h, "CheckIcon"), "Acknowledge"],
	).on("click", options.onAcknowledge(!acknowledged))
}

/** The Resolve button, which asks first; nothing once the incident resolved. */
export const ResolveAction = <M>(
	h: Html.H<M>,
	options: Readonly<{
		incident: AlertIncidentDocument
		isLoading: boolean
		isDisabled?: boolean
		onResolve: M
	}>,
) =>
	options.incident.status !== "open"
		? undefined
		: Button(
				h,
				{
					variant: "outline",
					size: "sm",
					isLoading: options.isLoading,
					isDisabled: options.isDisabled,
				},
				["Resolve"],
			).on("click", options.onResolve)

/** A link to the incident's investigation, or the button that starts one for who may run one. */
export const InvestigateAction = <M>(
	h: Html.H<M>,
	options: Readonly<{
		grants: Grants
		investigation: V2Investigation | null
		aiCardGate: "trial" | "no_plan" | null
		/** Starting one, or the investigation read has not answered. */
		isBusy: boolean
		onInvestigate: M
	}>,
) =>
	options.investigation !== null
		? LinkButton(
				h,
				{
					variant: "outline",
					size: "sm",
					href: hrefOf(
						AppRoute.Investigation({ id: String(options.investigation.id), search: {} }),
					),
				},
				[Icon(h, "ChatBubbleSparkleIcon"), "Open investigation"],
			)
		: // The permission denial wins: the card link only takes a start button the viewer could use.
			GatedControl(h, options.grants, "investigations:run", (isLocked) =>
				options.aiCardGate !== null && !isLocked
					? AiCardAction(h, options.aiCardGate)
					: Button(h, { variant: "outline", size: "sm", isDisabled: isLocked || options.isBusy }, [
							Icon(h, "ChatBubbleSparkleIcon"),
							"Investigate",
						]).on("click", options.onInvestigate),
			)
