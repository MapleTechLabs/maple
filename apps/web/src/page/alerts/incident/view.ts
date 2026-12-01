import type { AiCardGate } from "@maple/domain/billing"
import { aiCardAction } from "../../kit/billing/ai-card-gate"
import { isSloBudgetIncident } from "@maple/domain/slo"
import { isUptimeCertificateIncident } from "@maple/domain/uptime"
import type {
	AlertCheckDocument,
	AlertIncidentDocument,
	AlertRulePreviewResponse,
	AlertRuleDocument,
} from "@maple/domain/http"
import type { AlertRuleStateRow } from "@maple/web-data/collections/alerts"
import type { V2Investigation } from "@maple/domain/http/v2"
import {
	formatAlertDuration,
	formatSignalValue,
	ruleToFormState,
	signalLabels,
} from "@maple/web-data/alerts/form-utils"
import {
	acknowledgedLine,
	budgetUsedLabel,
	buildIncidentTimeline,
	conditionPhrase,
	holdReasonLabel,
	incidentGroup,
	type IncidentTimelineEntry,
	signalTitle,
	timeToAcknowledge,
} from "@maple/web-data/alerts/incident-timeline"
import { incidentTitle, isQueryIncident } from "@maple/web-data/alerts/overview-derive"
import { confirmDialog } from "@maple/views/ui/confirm-dialog"
import { formatDateInTimezone, formatTimeInTimezone } from "@maple/ui/lib/timezone-format"
import { Option, Array as Arr, String as Str } from "effect"
import { AsyncData, Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import type * as Chart from "@maple/views/charts/chart"
import { isChartRuntimeReady } from "@maple/views/charts/chart-runtime"
import { ResolveThemeColors, type ThemeColors } from "@maple/views/charts/theme-colors"
import { AppRoute, hrefOf } from "../../../route"
import { budgetsHref } from "../../cost/kit/budget-format"
import { button, linkButton } from "@maple/views/ui/button"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { textLink } from "@maple/views/ui/text-link"
import { icon } from "@maple/views/ui/icon"
import { detailTitle, detailTitleSkeleton } from "../../kit/detail-header"
import { skeleton } from "@maple/views/ui/skeleton"
import { hstack, vstack } from "@maple/views/ui/stack"
import type { PageViewInputs } from "../../contract"
import { dashboardPage } from "../../kit/dashboard-page"
import { resourceNotFound } from "../../kit/resource-not-found"
import { severityBadge } from "../shared/badges"
import { alertsHref, ruleHref } from "../../kit/alert-links"
import { sloHref, slosTabHref } from "../shared/slo-commands"
import { monitorHref, uptimeTabHref } from "../../kit/uptime/commands"
import { incidentChecksOf, summaryChecksOf } from "../shared/check-summary"
import { previewIssue, previewStateOf } from "../shared/preview"
import { providerOf } from "../shared/providers"
import { RULE_CHART_TOKENS, ruleChart } from "../shared/rule-chart"
import { msIso } from "../../kit/alert-time"
import { groupPreviewOf, type IncidentFlow, type IncidentView, incidentViewOf, ruleStatesOf } from "./derive"
import { flowHref, runHref } from "../flows/shared/data"
import { Message } from "./message"
import { type Model, RESOLVE_DIALOG_ID } from "./model"
import { type EscalationData, incidentRail } from "./view-rail"
import { activeSilenceFor } from "../shared/silences"
import { silenceBadge, silenceButton, silenceCheckFailed } from "../shared/silence-view"
import * as SilenceDialogView from "../silence-dialog/view"
import { incidentTimeline } from "./view-timeline"
import { anomalyEvidence, type AnomalyEvidenceInputs } from "./view-anomaly"
import { ANOMALY_CHART_TOKENS } from "../../kit/anomaly-evidence"
import { timestamp } from "@maple/views/ui/timestamp"
import { typography } from "@maple/views/ui/typography"
import { canReadAuditLog, canRespondToIncidents, denialReason, gatedControl } from "../../kit/session-grants"
import { lockedControl } from "@maple/views/ui/locked-control"

type H = HtmlBuilder<Message>

/** The rule chart's tokens and the anomaly chart's, which an anomaly rule's incident draws instead. */
export const INCIDENT_CHART_TOKENS: ReadonlyArray<string> = Arr.dedupe([
	...RULE_CHART_TOKENS,
	...ANOMALY_CHART_TOKENS,
])

const statusLine = <M>(
	h: HtmlBuilder<M>,
	incident: AlertIncidentDocument,
	now: number,
	timeZone: string,
): ReadonlyArray<Html | string> => {
	const at = (iso: string): Html =>
		timestamp(h, {
			value: iso,
			timeZone,
			nowMs: now,
			label:
				formatDateInTimezone(iso, { timeZone }) === formatDateInTimezone(now, { timeZone })
					? formatTimeInTimezone(iso, { timeZone })
					: `${formatDateInTimezone(iso, { timeZone })} ${formatTimeInTimezone(iso, { timeZone })}`,
		})
	if (incident.status === "resolved")
		return [
			"Resolved ",
			...(incident.resolvedAt ? [at(incident.resolvedAt)] : []),
			` · lasted ${formatAlertDuration(incident.firstTriggeredAt, incident.resolvedAt)}`,
			...Option.match(Option.fromNullishOr(timeToAcknowledge(incident)), {
				onNone: () => [],
				onSome: (waited) => [` · acknowledged after ${waited}`],
			}),
		]
	const acked = acknowledgedLine(incident)
	const waited = timeToAcknowledge(incident)
	const ackSuffix: ReadonlyArray<Html | string> =
		acked === null || incident.acknowledgedAt === null
			? []
			: [
					` · ${acked} at `,
					at(incident.acknowledgedAt),
					...(waited === null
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

export const headerTitle = <M>(
	h: HtmlBuilder<M>,
	incident: AlertIncidentDocument,
	rule: AlertRuleDocument | null,
	now: number,
	timeZone: string,
	badges: ReadonlyArray<Html> = [],
	flow: IncidentFlow | null = null,
) => {
	if (flow !== null) return flowHeaderTitle(h, incident, rule, now, timeZone, badges, flow)
	const group = incidentGroup(incident)
	const isUptime = incident.signalType === "uptime"
	const isSlo = incident.signalType === "slo_burn_rate"
	const isQuery = isQueryIncident(incident)
	const isAnomaly = incident.signalType === "anomaly"
	// An uptime or SLO incident names its monitor or SLO, a query incident its rule, an anomaly its group.
	const title =
		isUptime || isSlo || isQuery || isAnomaly
			? incidentTitle(incident)
			: `${signalTitle(incident.signalType)} ${formatSignalValue(incident.signalType, incident.lastObservedValue)}${group != null ? ` on ${group}` : ""}`
	const subline = Arr.join(
		Arr.filter(
			isUptime
				? ["Uptime check", group]
				: // An anomaly's severity badge says how bad it is: no threshold to read out.
					isAnomaly
					? [`Rule ${rule?.name ?? incident.ruleName}`, "detected by Maple's anomaly detector"]
					: isSloBudgetIncident(incident)
						? [
								// A spent budget is no burn: it reads the share used, never a factor.
								"SLO error budget",
								incident.status === "resolved"
									? null
									: Str.uncapitalize(budgetUsedLabel(incident.lastObservedValue)),
							]
						: isSlo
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
									`${isQuery ? "value" : Str.toLowerCase(signalLabels[incident.signalType])} ${conditionPhrase(incident)}${rule != null ? ` over ${rule.windowMinutes}m` : ""}`,
									rule != null && rule.environments.length > 0
										? Arr.join(rule.environments, ", ")
										: null,
								],
			(part) => part != null,
		),
		" · ",
	)
	return detailTitle(h, {
		kind: ["Incident"],
		title: [title],
		description: [subline],
		meta: [
			severityBadge(h, incident.severity),
			...badges,
			typography(h, { size: "xs", tone: "muted" }, statusLine(h, incident, now, timeZone)),
		],
	})
}

const isOpenIncident = (model: Model): boolean =>
	Option.match(incidentViewOf(model), {
		onNone: () => false,
		onSome: ({ incident }) => incident.status === "open",
	})

/** "Silenced until 15:00" over an open incident, or a note when the silences could not be read. */
const silenceBadges = (h: H, model: Model, view: IncidentView, timeZone: string) => {
	if (view.incident.status !== "open") return []
	// The unfloored clock: a silence created this minute is in force already.
	const now = model.clockMs ?? model.nowMs ?? 0
	if (AsyncData.isFailure(model.silences.data)) return [silenceCheckFailed(h)]
	return Option.toArray(
		Option.map(
			Option.flatMap(Option.fromNullishOr(view.rule), (rule) =>
				activeSilenceFor(
					AsyncData.getOrElse(model.silences.data, () => []),
					rule,
					view.incident.groupKey,
					now,
					view.incident.labels ?? null,
				),
			),
			(silence) => silenceBadge(h, silence, now, timeZone),
		),
	)
}

/** The incident header's Acknowledge or Unacknowledge button; nothing once the incident resolved. */
export const acknowledgeAction = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		incident: AlertIncidentDocument
		isLoading: boolean
		isDisabled?: boolean
		onAcknowledge: (acknowledged: boolean) => M
	}>,
): ReadonlyArray<Html> => {
	if (options.incident.status !== "open") return []
	const acknowledged = options.incident.acknowledgedAt !== null
	return [
		button(
			h,
			{
				variant: acknowledged ? "outline" : "default",
				size: "sm",
				isLoading: options.isLoading,
				isDisabled: options.isDisabled,
				attributes: [h.OnClick(options.onAcknowledge(!acknowledged))],
			},
			acknowledged ? ["Unacknowledge"] : [icon(h, "CheckIcon"), "Acknowledge"],
		),
	]
}

/** The incident header's Resolve button, which asks first; nothing once the incident resolved. */
export const resolveAction = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		incident: AlertIncidentDocument
		isLoading: boolean
		isDisabled?: boolean
		onResolve: M
	}>,
): ReadonlyArray<Html> =>
	options.incident.status !== "open"
		? []
		: [
				button(
					h,
					{
						variant: "outline",
						size: "sm",
						isLoading: options.isLoading,
						isDisabled: options.isDisabled,
						attributes: [h.OnClick(options.onResolve)],
					},
					["Resolve"],
				),
			]

/** What a resolve by hand does, said before it is done: the all-clear cannot be taken back. */
export const RESOLVE_DIALOG_DESCRIPTION =
	"Everyone this incident notified gets the all-clear, and its escalation stops. If the rule still breaches, no new incident opens for it until a check reads healthy or reads no data, and for a day at most."

/** A link to the incident's investigation, or the button that starts one for who may run one. */
const investigateAction = (
	h: H,
	model: Model,
	investigation: V2Investigation | null,
	aiCardGate: AiCardGate | undefined,
): ReadonlyArray<Html> => {
	if (investigation !== null)
		return [
			linkButton(
				h,
				{
					variant: "outline",
					size: "sm",
					href: hrefOf(AppRoute.Investigation({ id: String(investigation.id), search: {} })),
				},
				[icon(h, "ChatBubbleSparkleIcon"), "Open investigation"],
			),
		]
	return [
		// The permission denial wins: the card link only takes a start button the viewer could use.
		gatedControl(h, model, "investigations:run", (isLocked) =>
			aiCardGate !== undefined && !isLocked
				? aiCardAction(h, aiCardGate)
				: button(
						h,
						{
							variant: "outline",
							size: "sm",
							isDisabled:
								isLocked ||
								model.isStartingInvestigation ||
								AsyncData.isLoading(model.investigation.data) ||
								AsyncData.isIdle(model.investigation.data),
							attributes: [h.OnClick(Message.ClickedInvestigate())],
						},
						[icon(h, "ChatBubbleSparkleIcon"), "Investigate"],
					),
		),
	]
}

/** What `incidentBody` renders: the page reads it off its Model, the lab off a fixture. */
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
	/** The read of the incident's latest escalation run; a success of `null` means it has none. */
	escalation?: EscalationData
	/** An SLO or uptime incident's SLO or monitor page; its tab stands in until it is known. */
	sourceHref?: string | null
	/**
	 * Whether the viewer may open the audit log; null until the session answers. An audit
	 * incident links it only for someone who may: anyone else is sent home.
	 */
	canReadAuditLog?: boolean | null
	chartId: string
	chart: Chart.Model
	toChartMessage: (message: Chart.Message) => M
	colors: ThemeColors
	/** An anomaly rule's incident: the detector's evidence, in place of the rule's chart. */
	anomaly?: AnomalyEvidenceInputs<M> | null
}>

/** Where an audit detection's events are listed; only roles with `audit_log:read` can open it. */
const auditLogHref = () => hrefOf(AppRoute.SecurityAuditLog({ search: {} }))

/**
 * A managed incident's note on what opened it, and a link to its SLO or monitor (its tab until
 * known). With neither a link nor a fallback it is the note alone.
 */
const sourceNote = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		text: string
		href: string | null
		label: string
		fallback?: Readonly<{ href: string; label: string }>
	}>,
): Html => {
	const href = options.href ?? options.fallback?.href
	return vstack(h, { gap: "3", align: "start" }, [
		typography(h, { size: "sm", tone: "muted", as: "p" }, [options.text]),
		href === undefined
			? h.empty
			: linkButton(h, { size: "sm", variant: "outline", href }, [
					options.href === null ? (options.fallback?.label ?? options.label) : options.label,
					icon(h, "ArrowRightIcon"),
				]),
	])
}

/** Signal chart, timeline and rail. */
export const incidentBody = <M>(h: HtmlBuilder<M>, inputs: IncidentBodyInputs<M>): Html => {
	const { incident, rule } = inputs
	const group = incidentGroup(incident)
	const heading = `${signalTitle(incident.signalType)}${group != null ? ` · ${group}` : ""}`
	const anomaly = inputs.anomaly ?? null
	return h.div(
		[h.Class("grid gap-8 lg:grid-cols-[minmax(0,1fr)_18rem]")],
		[
			h.div(
				[h.Class("min-w-0 space-y-8")],
				[
					incident.signalType === "anomaly" && anomaly !== null
						? anomalyEvidence(h, heading, anomaly)
						: h.section(
								[h.Class("space-y-3")],
								[
									eyebrow(h, { as: "h2" }, [
										isSloBudgetIncident(incident)
											? "SLO error budget"
											: signalTitle(incident.signalType),
										...(group != null ? [` · ${group}`] : []),
									]),
									incident.signalType === "anomaly"
										? typography(h, { size: "sm", tone: "muted", as: "p" }, [
												"The anomaly behind this incident is no longer recorded, so its signal cannot be shown.",
											])
										: incident.signalType === "uptime"
											? sourceNote(h, {
													text: isUptimeCertificateIncident(incident)
														? "This incident follows an uptime monitor's TLS certificate: it opened when the certificate came within 14 days of expiry and resolves once a check sees a renewed one. The monitor stays up meanwhile."
														: "This incident follows an uptime monitor: it opened when the monitor's checks went down and resolves when one passes again. The monitor's page lists each check with its failing trace.",
													href: inputs.sourceHref ?? null,
													label: "Open monitor",
													fallback: {
														href: uptimeTabHref(),
														label: "Open monitors",
													},
												})
											: incident.signalType === "slo_burn_rate"
												? sourceNote(h, {
														text: isSloBudgetIncident(incident)
															? "This incident follows an SLO's error budget: it opened when the SLO's window had used the whole budget, and resolves once bad hours leave the window and budget is left again. It reminds once a day while open. The SLO's page charts the budget."
															: "This incident follows an SLO burning its error budget: it opened when the burn rate held at a tier's factor over both of its windows, and resolves when the short window cools. The SLO's page charts the budget and each window's burn rate.",
														href: inputs.sourceHref ?? null,
														label: "Open SLO",
														fallback: { href: slosTabHref(), label: "Open SLOs" },
													})
												: incident.signalType === "audit"
													? sourceNote(h, {
															text: `This incident follows an audit log detection: it opened when the matching events that arrived within the detection's window reached its count, and resolves when they fall back below it. ${inputs.canReadAuditLog === false ? "The audit log lists the events; your role can't open it." : "The audit log lists the events."}`,
															href:
																inputs.canReadAuditLog === true
																	? auditLogHref()
																	: null,
															label: "Open audit log",
														})
													: incident.signalType === "cost_budget"
														? sourceNote(h, {
																text: "This incident follows a cost budget: it opened when the spend, or its forecast for the period, reached a percent of the budget's amount, and resolves once it is back under: a new period starts, the forecast eases, or the budget is raised. The budgets page shows where each one stands.",
																href: budgetsHref(),
																label: "Open budgets",
															})
														: rule === null
															? typography(
																	h,
																	{ size: "sm", tone: "muted", as: "p" },
																	[
																		"The rule behind this incident was deleted, so its signal cannot be replayed.",
																	],
																)
															: ruleChart(h, {
																	chartId: inputs.chartId,
																	chart: inputs.chart,
																	toChartMessage: inputs.toChartMessage,
																	colors: inputs.colors,
																	timeZone: inputs.timeZone,
																	preview: inputs.preview,
																	checks: inputs.checks,
																	incidents: [incident],
																	threshold: incident.threshold,
																	thresholdUpper: incident.thresholdUpper,
																	comparator: incident.comparator,
																	signalType: incident.signalType,
																	window: {
																		min: inputs.range.start,
																		max: inputs.range.end,
																	},
																	source: "preview",
																	isLoading: inputs.isPreviewLoading,
																	error: inputs.previewError,
																}),
								],
							),
					incidentTimeline(h, {
						entries: inputs.entries,
						timeZone: inputs.timeZone,
						nowMs: inputs.now,
						isLoading: inputs.isEntriesLoading,
						isFailed: inputs.isEntriesFailed,
					}),
				],
			),
			incidentRail(h, {
				rule,
				incident,
				states: inputs.states,
				ruleIncidents: inputs.ruleIncidents,
				window: inputs.range,
				now: inputs.now,
				escalation: inputs.escalation ?? AsyncData.succeed(null),
				timeZone: inputs.timeZone,
			}),
		],
	)
}

const body = (h: H, model: Model, view: IncidentView, timeZone: string, now: number): Html => {
	const { incident, rule } = view
	const previewState = previewStateOf(
		model.preview,
		Option.isSome(view.payload),
		previewIssue(rule === null ? null : ruleToFormState(rule)),
	)
	const checkSummary = AsyncData.getOrElse(model.checks.data, () => null)
	const deliveries = AsyncData.getOrElse(model.deliveries.data, () => [])
	const investigation = AsyncData.getOrElse(model.investigation.data, () => null)
	const isChartReady = model.themeColors !== null && isChartRuntimeReady(model.chartRuntime)
	const sloLink = Option.flatMap(AsyncData.getData(model.slos.data), (slos) =>
		Option.map(
			Arr.findFirst(slos, (slo) => slo.alert_rule_id === incident.ruleId),
			(slo) => sloHref(slo.id),
		),
	)
	const monitorLink = Option.flatMap(AsyncData.getData(model.monitors.data), (monitors) =>
		Option.map(
			Arr.findFirst(monitors, (monitor) => monitor.alert_rule_id === incident.ruleId),
			(monitor) => monitorHref(monitor.id),
		),
	)
	return incidentBody(h, {
		incident,
		rule,
		sourceHref: Option.getOrNull(incident.signalType === "uptime" ? monitorLink : sloLink),
		// No grants yet is no answer yet: an admin must not read that the log is not theirs.
		canReadAuditLog: model.grants.length === 0 ? null : canReadAuditLog(model),
		escalation: model.escalation.data,
		ruleIncidents: view.ruleIncidents,
		states: ruleStatesOf(model, incident.ruleId),
		preview: groupPreviewOf(previewState.preview, incident),
		checks:
			rule === null || checkSummary === null
				? []
				: incidentChecksOf(summaryChecksOf(rule, checkSummary), incident),
		// A raw SQL rule may only chart from its checks, so it waits for them instead of flashing the error.
		isPreviewLoading:
			previewState.isLoading ||
			!isChartReady ||
			(incident.signalType === "raw_query" &&
				(AsyncData.isIdle(model.checks.data) || AsyncData.isLoading(model.checks.data))),
		previewError: previewState.error,
		range: view.range,
		now,
		timeZone,
		entries: buildIncidentTimeline({
			incident,
			deliveries,
			activity: AsyncData.getOrElse(model.activity.data, () => []),
			investigation,
			renotifyIntervalMinutes:
				rule != null && rule.destinationIds.length > 0 ? rule.renotifyIntervalMinutes : null,
			destinationTypeLabel: (type) => providerOf(type).label,
		}),
		isEntriesLoading:
			AsyncData.isLoading(model.deliveries.data) || AsyncData.isIdle(model.deliveries.data),
		isEntriesFailed:
			AsyncData.isFailure(model.deliveries.data) || AsyncData.isFailure(model.activity.data),
		chartId: "alert-incident-chart",
		chart: model.chart,
		toChartMessage: (message) => Message.GotChartMessage({ message }),
		colors: model.themeColors ?? {},
		anomaly:
			incident.anomalyIncidentId == null
				? null
				: {
						anomalyIncidentId: incident.anomalyIncidentId,
						anomaly: model.anomaly.data,
						timeseries: model.anomalyTimeseries.data,
						chart: model.anomalyChart,
						toChartMessage: (message) => Message.GotAnomalyChartMessage({ message }),
						chartRuntime: model.chartRuntime,
						colors: model.themeColors,
						now,
						timeZone,
					},
	})
}

const loading = (h: H): Html =>
	dashboardPage(
		h,
		{
			titleContent: detailTitleSkeleton(h),
		},
		[skeleton(h, "h-[300px] w-full"), skeleton(h, "h-40 w-full")],
	)

const notFound = (h: H): Html =>
	dashboardPage(h, {}, [
		resourceNotFound(h, {
			title: "Incident not found",
			description: "It may have been pruned, or the link is stale.",
			back: { href: alertsHref({}), label: "Back to alerts" },
		}),
	])

/** A flow's incident: named after the flow, with the flow, its run and the rule that started it. */
const flowHeaderTitle = <M>(
	h: HtmlBuilder<M>,
	incident: AlertIncidentDocument,
	rule: AlertRuleDocument | null,
	now: number,
	timeZone: string,
	badges: ReadonlyArray<Html>,
	flow: IncidentFlow,
) =>
	detailTitle(h, {
		kind: ["Incident"],
		title: [incident.ruleName],
		description: [
			textLink(h, { href: flowHref(flow.id), size: "sm" }, ["Alert flow"]),
			...(flow.runId === null
				? []
				: [" · ", textLink(h, { href: runHref(flow.runId), size: "sm" }, ["This run"])]),
			...(rule === null ? [] : [` · started by ${rule.name}`]),
		],
		meta: [
			severityBadge(h, incident.severity),
			...badges,
			typography(h, { size: "xs", tone: "muted" }, statusLine(h, incident, now, timeZone)),
		],
	})

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) => {
	const timeZone = inputs.context.timeZone
	const page = Option.match(incidentViewOf(model), {
		onNone: () => (model.incidents === null || model.nowMs === null ? loading(h) : notFound(h)),
		onSome: (view) => {
			const now = model.nowMs ?? 0
			return dashboardPage(
				h,
				{
					titleContent: headerTitle(
						h,
						view.incident,
						view.rule,
						now,
						timeZone,
						silenceBadges(h, model, view, timeZone),
						model.hasAlertFlows ? view.flow : null,
					),
					actions: hstack(h, { gap: "2", wrap: true }, [
						...Arr.map(
							acknowledgeAction(h, {
								incident: view.incident,
								isLoading: model.isUpdatingAcknowledgement,
								isDisabled: !canRespondToIncidents(model),
								onAcknowledge: (acknowledged) => Message.ClickedAcknowledge({ acknowledged }),
							}),
							(control) =>
								canRespondToIncidents(model)
									? control
									: lockedControl(h, denialReason("incidents:respond"), control),
						),
						...Arr.map(
							resolveAction(h, {
								incident: view.incident,
								isLoading: model.isResolving,
								isDisabled: !canRespondToIncidents(model),
								onResolve: Message.ClickedResolve(),
							}),
							(control) =>
								canRespondToIncidents(model)
									? control
									: lockedControl(h, denialReason("incidents:respond"), control),
						),
						...(isOpenIncident(model)
							? [
									gatedControl(h, model, "alerts:manage", (isLocked) =>
										silenceButton(
											h,
											Message.ClickedSilence(),
											isLocked || model.rules === null,
										),
									),
								]
							: []),
						...investigateAction(
							h,
							model,
							AsyncData.getOrElse(model.investigation.data, () => null),
							inputs.context.aiCardGate,
						),
					]),
				},
				[body(h, model, view, timeZone, now)],
			)
		},
	})
	return h.div(
		[h.Class("contents"), h.OnMount(ResolveThemeColors({ tokens: INCIDENT_CHART_TOKENS }))],
		[
			page,
			h.submodel({
				slotId: "alert-incident-silence",
				model: model.silenceDialog,
				view: SilenceDialogView.view,
				viewInputs: { id: "alert-incident-silence" },
				toParentMessage: (message) => Message.GotSilenceDialogMessage({ message }),
			}),
			confirmDialog(h, {
				slotId: RESOLVE_DIALOG_ID,
				model: model.resolveDialog,
				toParentMessage: (message) => Message.GotResolveDialogMessage({ message }),
				title: "Resolve this incident?",
				description: RESOLVE_DIALOG_DESCRIPTION,
				confirmLabel: "Resolve incident",
				tone: "default",
				isPending: model.isResolving,
				onConfirm: Message.ClickedConfirmResolve(),
			}),
		],
	)
})

export const breadcrumbsOf = (model: Model) =>
	Option.match(incidentViewOf(model), {
		onNone: () => [
			{ label: "Alerts", href: "/alerts" },
			{ label: model.incidents === null || model.nowMs === null ? "Loading…" : "Not found" },
		],
		onSome: ({ incident, rule, flow }) => [
			{ label: "Alerts", href: "/alerts" },
			flow === null || !model.hasAlertFlows
				? { label: rule?.name ?? incident.ruleName, href: ruleHref(incident.ruleId) }
				: { label: incident.ruleName, href: flowHref(flow.id) },
			{ label: "Incident" },
		],
	})
