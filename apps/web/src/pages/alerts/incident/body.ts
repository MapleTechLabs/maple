/** The incident's body: its signal (chart, evidence or a note on what opened it), timeline and rail. */
import type {
	AlertCheckDocument,
	AlertIncidentDocument,
	AlertRuleDocument,
	AlertRulePreviewResponse,
} from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { isSloBudgetIncident } from "@maple/domain/slo"
import { isUptimeCertificateIncident } from "@maple/domain/uptime"
import {
	incidentGroup,
	type IncidentTimelineEntry,
	signalTitle,
} from "@maple/web-data/alerts/incident-timeline"
import type { AlertRuleStateRow } from "@maple/web-data/collections/alerts"
import type * as Chart from "@maple/views/charts/chart"
import { LinkButton } from "@maple/views/kit/Button"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { AppRoute, hrefOf } from "../../../route"
import { budgetsHref } from "../../cost/shared/budget-format"
import { slosTabHref } from "../model/shared/slo-commands"
import { uptimeTabHref } from "../../../kit/uptime/commands"
import { RuleChart } from "../../../kit/RuleChart"
import { AnomalyEvidenceSection, type AnomalyEvidenceInputs } from "./anomaly"
import { type EscalationResult, IncidentRail } from "./rail"
import { SmartAlertEvidenceSection, type SmartAlertEvidenceInputs } from "./smart-alert"
import { IncidentTimeline } from "./timeline"

/** What `IncidentBody` draws: the page reads it off its queries, the lab off a fixture. */
export type IncidentBodyInputs<M> = Readonly<{
	incident: AlertIncidentDocument
	rule: AlertRuleDocument | null
	ruleIncidents: ReadonlyArray<AlertIncidentDocument>
	states: ReadonlyArray<AlertRuleStateRow>
	preview: AlertRulePreviewResponse | null
	/** The evaluator's recorded checks: the line when the preview has none, else its dashed comparison. */
	checks: ReadonlyArray<AlertCheckDocument>
	isPreviewLoading: boolean
	previewError: string | null
	range: Readonly<{ start: number; end: number }>
	now: number
	timeZone: string
	entries: ReadonlyArray<IncidentTimelineEntry>
	isEntriesLoading: boolean
	isEntriesFailed: boolean
	escalation: EscalationResult
	/** An SLO or uptime incident's SLO or monitor page; its tab stands in until it is known. */
	sourceHref: string | null
	/** Whether the viewer may open the audit log; null until the session answers. */
	canReadAuditLog: boolean | null
	chart: Chart.Model
	onChartMessage: (message: Chart.Message) => M
	colors: ThemeColors
	/** An anomaly rule's incident: the detector's evidence, in place of the rule's chart. */
	anomaly: AnomalyEvidenceInputs<M> | null
	/** A Maple AI Alerts incident: the scorer's evidence and decisions in place of a threshold chart. */
	smartAlert?: SmartAlertEvidenceInputs | null
}>

/** Where an audit detection's events are listed; only roles with `audit_log:read` can open it. */
const auditLogHref = () => hrefOf(AppRoute.SecurityAuditLog({ search: {} }))

/** A managed incident's note on what opened it, and a link to its SLO or monitor (its tab until known). */
const SourceNote = <M>(
	h: Html.H<M>,
	options: Readonly<{
		text: string
		href: string | null
		label: string
		fallback?: Readonly<{ href: string; label: string }>
	}>,
) => {
	const href = options.href ?? options.fallback?.href
	return VStack(h, { gap: "3", align: "start" }).children(
		Typography(h, { size: "sm", tone: "muted", as: "p" }).children(options.text),
		href !== undefined &&
			LinkButton(h, { size: "sm", variant: "outline", href }, [
				options.href === null ? (options.fallback?.label ?? options.label) : options.label,
				Icon(h, "ArrowRightIcon"),
			]),
	)
}

const muted = <M>(h: Html.H<M>, text: string) =>
	Typography(h, { size: "sm", tone: "muted", as: "p" }).children(text)

/** What the signal section shows under its heading, by what opened the incident. */
const SignalContent = <M>(h: Html.H<M>, inputs: IncidentBodyInputs<M>) => {
	const { incident, rule } = inputs
	switch (incident.signalType) {
		case "anomaly":
			return muted(
				h,
				"The anomaly behind this incident is no longer recorded, so its signal cannot be shown.",
			)
		case "uptime":
			return SourceNote(h, {
				text: isUptimeCertificateIncident(incident)
					? "This incident follows an uptime monitor's TLS certificate: it opened when the certificate came within 14 days of expiry and resolves once a check sees a renewed one. The monitor stays up meanwhile."
					: "This incident follows an uptime monitor: it opened when the monitor's checks went down and resolves when one passes again. The monitor's page lists each check with its failing trace.",
				href: inputs.sourceHref,
				label: "Open monitor",
				fallback: { href: uptimeTabHref(), label: "Open monitors" },
			})
		case "slo_burn_rate":
			return SourceNote(h, {
				text: isSloBudgetIncident(incident)
					? "This incident follows an SLO's error budget: it opened when the SLO's window had used the whole budget, and resolves once bad hours leave the window and budget is left again. It reminds once a day while open. The SLO's page charts the budget."
					: "This incident follows an SLO burning its error budget: it opened when the burn rate held at a tier's factor over both of its windows, and resolves when the short window cools. The SLO's page charts the budget and each window's burn rate.",
				href: inputs.sourceHref,
				label: "Open SLO",
				fallback: { href: slosTabHref(), label: "Open SLOs" },
			})
		case "audit":
			return SourceNote(h, {
				text: `This incident follows an audit log detection: it opened when the matching events that arrived within the detection's window reached its count, and resolves when they fall back below it. ${inputs.canReadAuditLog === false ? "The audit log lists the events; your role can't open it." : "The audit log lists the events."}`,
				href: inputs.canReadAuditLog === true ? auditLogHref() : null,
				label: "Open audit log",
			})
		case "cost_budget":
			return SourceNote(h, {
				text: "This incident follows a cost budget: it opened when the spend, or its forecast for the period, reached a percent of the budget's amount, and resolves once it is back under: a new period starts, the forecast eases, or the budget is raised. The budgets page shows where each one stands.",
				href: budgetsHref(),
				label: "Open budgets",
			})
		case "smart_alert":
			return muted(
				h,
				"Maple AI Alerts opened this incident after detecting abnormal behavior on this service.",
			)
		default:
			return rule === null
				? muted(h, "The rule behind this incident was deleted, so its signal cannot be replayed.")
				: RuleChart(h, {
						chartId: "alert-incident-chart",
						model: inputs.chart,
						onMessage: inputs.onChartMessage,
						colors: inputs.colors,
						timeZone: inputs.timeZone,
						preview: inputs.preview,
						checks: inputs.checks,
						incidents: [incident],
						threshold: incident.threshold,
						thresholdUpper: incident.thresholdUpper,
						comparator: incident.comparator,
						signalType: incident.signalType,
						window: { min: inputs.range.start, max: inputs.range.end },
						source: "preview",
						isLoading: inputs.isPreviewLoading,
						error: inputs.previewError,
					})
	}
}

/** Signal chart, timeline and rail. */
export const IncidentBody = <M>(h: Html.H<M>, inputs: IncidentBodyInputs<M>) => {
	const { incident, rule } = inputs
	const group = incidentGroup(incident)
	const heading = `${signalTitle(incident.signalType)}${group != null ? ` · ${group}` : ""}`
	const anomaly = inputs.anomaly
	const smartAlert = inputs.smartAlert ?? null
	return h.div.class("grid gap-8 lg:grid-cols-[minmax(0,1fr)_18rem]").children(
		h.div.class("min-w-0 space-y-8").children(
			incident.signalType === "smart_alert"
				? smartAlert !== null
					? SmartAlertEvidenceSection(h, heading, smartAlert)
					: null
				: incident.signalType === "anomaly" && anomaly !== null
					? AnomalyEvidenceSection(h, heading, anomaly)
					: h.section
							.class("space-y-3")
							.children(
								Eyebrow(h, { as: "h2" }, [
									isSloBudgetIncident(incident)
										? "SLO error budget"
										: signalTitle(incident.signalType),
									...(group != null ? [` · ${group}`] : []),
								]),
								SignalContent(h, inputs),
							),
			IncidentTimeline(h, {
				entries: inputs.entries,
				timeZone: inputs.timeZone,
				nowMs: inputs.now,
				isLoading: inputs.isEntriesLoading,
				isFailed: inputs.isEntriesFailed,
			}),
		),
		IncidentRail(h, {
			rule,
			incident,
			states: inputs.states,
			ruleIncidents: inputs.ruleIncidents,
			window: inputs.range,
			now: inputs.now,
			escalation: inputs.escalation,
			timeZone: inputs.timeZone,
			hasSmartAlerts: smartAlert !== null,
		}),
	)
}
