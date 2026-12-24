/** The incident page's view: loading, not found, unavailable, or the incident with its dialogs. */
import * as Policy from "@maple/domain/policy"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { ruleToFormState } from "@maple/web-data/alerts/form-utils"
import { buildIncidentTimeline } from "@maple/web-data/alerts/incident-timeline"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { alertsHref } from "../../../kit/alert-links"
import { denialReason } from "../../../kit/session-grants"
import { incidentChecksOf, summaryChecksOf } from "../model/shared/check-summary"
import { previewIssue } from "../model/shared/preview"
import { previewResultState } from "../shared-preview"
import { providerOf } from "../model/shared/providers"
import { activeSilenceFor } from "../model/shared/silences"
import { monitorHref } from "../../../kit/uptime/commands"
import { sloHref } from "../model/shared/slo-commands"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { DetailTitleSkeleton } from "../../../kit/DetailHeader"
import { GatedControl } from "../../../kit/GatedControl"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { SilenceBadge, SilenceButton, SilenceCheckFailed } from "../../../kit/SilenceMarks"
import { SilenceDialogNoDeps } from "../silence-dialog/SilenceDialog"
import { incidentAgentPrompt } from "./agent-prompt"
import { IncidentBody } from "./body"
import { groupPreviewOf, type IncidentView, ruleStatesOf } from "./derive"
import {
	AcknowledgeAction,
	HeaderTitle,
	InvestigateAction,
	RESOLVE_DIALOG_DESCRIPTION,
	ResolveAction,
} from "./header"
import type { IncidentDef, IncidentModel } from "./IncidentPage"
import { IncidentMessage as Msg } from "./messages"
import { IncidentRail } from "./rail"
import { type PageState, stateOf } from "./state"

type ViewH = Parameters<Parameters<typeof IncidentDef.view>[0]>[0]
type H = Html.H<Msg>

export const RESOLVE_DIALOG_ID = "alert-incident-resolve"
export const SILENCE_DIALOG_ID = "alert-incident-silence"

const successOr = <A, E>(result: AsyncResult.AsyncResult<A, E>, fallback: A): A =>
	AsyncResult.isSuccess(result) ? result.value : fallback

const isPending = <A, E>(result: AsyncResult.AsyncResult<A, E>) => AsyncResult.isInitial(result)

/** "Silenced until 15:00" over an open incident, or a note when the silences could not be read. */
const SilenceBadges = (h: ViewH, model: IncidentModel, view: IncidentView, timeZone: string) => {
	if (view.incident.status !== "open") return []
	// The unfloored clock: a silence created this minute is in force already.
	const now = model.clockMs ?? model.nowMs ?? 0
	const silences = h.queries.silences
	if (AsyncResult.isFailure(silences)) return [SilenceCheckFailed(h)]
	return Option.toArray(
		Option.map(
			Option.flatMap(Option.fromNullishOr(view.rule), (rule) =>
				activeSilenceFor(
					successOr(silences, []),
					rule,
					view.incident.groupKey,
					now,
					view.incident.labels ?? null,
				),
			),
			(silence) => SilenceBadge(h, silence, now, timeZone),
		),
	)
}

/** A respond control for who may respond, else locked with who can. */
const Respond = (h: H, canRespond: boolean, control: View.Content<Msg> | undefined) =>
	control === undefined || canRespond
		? control
		: LockedControl(h, denialReason("incidents:respond"), control)

const Body = (
	h: ViewH,
	model: IncidentModel,
	view: IncidentView,
	grants: ReadonlyArray<Policy.Permission>,
	hasSession: boolean,
) => {
	const { incident, rule } = view
	const timeZone = h.props.context.timeZone
	const now = model.nowMs ?? 0
	const q = h.queries
	const preview = previewResultState(
		q.preview,
		Option.isSome(view.payload),
		previewIssue(rule === null ? null : ruleToFormState(rule)),
	)
	const checkSummary = successOr(q.checks, null)
	const isChartReady = AsyncResult.isSuccess(q.chartRuntime) && AsyncResult.isSuccess(q.themeColors)
	const sloLink = Option.map(
		Arr.findFirst(successOr(q.slos, []), (slo) => slo.alert_rule_id === incident.ruleId),
		(slo) => sloHref(slo.id),
	)
	const monitorLink = Option.map(
		Arr.findFirst(successOr(q.monitors, []), (monitor) => monitor.alert_rule_id === incident.ruleId),
		(monitor) => monitorHref(monitor.id),
	)
	return IncidentBody(h, {
		incident,
		rule,
		sourceHref: Option.getOrNull(incident.signalType === "uptime" ? monitorLink : sloLink),
		// No grants yet is no answer yet: an admin must not read that the log is not theirs.
		canReadAuditLog: !hasSession ? null : Policy.can(grants, "audit_log:read"),
		preview: groupPreviewOf(preview.preview, incident),
		checks:
			rule === null || checkSummary === null
				? []
				: incidentChecksOf(summaryChecksOf(rule, checkSummary), incident),
		// A raw SQL rule may only chart from its checks, so it waits for them instead of flashing the error.
		isPreviewLoading:
			preview.isLoading ||
			!isChartReady ||
			(incident.signalType === "raw_query" && Option.isSome(view.checksQuery) && isPending(q.checks)),
		previewError: preview.error,
		range: view.range,
		now,
		timeZone,
		entries: buildIncidentTimeline({
			incident,
			deliveries: successOr(q.deliveries, []),
			activity: successOr(q.activity, []),
			investigation: successOr(q.investigation, null),
			renotifyIntervalMinutes:
				rule != null && rule.destinationIds.length > 0 ? rule.renotifyIntervalMinutes : null,
			destinationTypeLabel: (type) => providerOf(type).label,
		}),
		isEntriesLoading: isPending(q.deliveries),
		isEntriesFailed: AsyncResult.isFailure(q.deliveries) || AsyncResult.isFailure(q.activity),
		chart: model.chart,
		onChartMessage: (message) => Msg.GotChartMessage({ message }),
		colors: successOr(q.themeColors, {}),
		anomaly:
			incident.anomalyIncidentId == null
				? null
				: {
						anomalyIncidentId: incident.anomalyIncidentId,
						anomaly: q.anomaly,
						timeseries: q.anomalyTimeseries,
						chart: model.anomalyChart,
						onChartMessage: (message) => Msg.GotAnomalyChartMessage({ message }),
						chartRuntime: AsyncResult.isSuccess(q.chartRuntime)
							? { _tag: "Ready" }
							: { _tag: "Loading" },
						colors: AsyncResult.isSuccess(q.themeColors) ? q.themeColors.value : null,
						now,
						timeZone,
					},
		smartAlert:
			incident.signalType !== "smart_alert" || h.props.context.canReadSmartAlerts !== true
				? null
				: {
						serviceName:
							incident.labels?.service ?? incident.groupLabel ?? incident.groupKey ?? null,
						decisions: q.smartAlertDecisions,
						timeZone,
					},
	})
}

const Loaded = (h: ViewH, model: IncidentModel, state: PageState, view: IncidentView) => {
	const timeZone = h.props.context.timeZone
	const now = model.nowMs ?? 0
	// Self-hosted mode has no session and holds every permission.
	const hasSession = !h.props.context.requiresSession || AsyncResult.isSuccess(h.queries.grants)
	const grants = !h.props.context.requiresSession
		? Policy.allPermissions
		: (successOr(h.queries.grants, null) ?? [])
	const canRespond = Policy.can(grants, "incidents:respond")
	const investigation = successOr(h.queries.investigation, null)
	return DashboardPage(
		h,
		{
			titleContent: HeaderTitle(
				h,
				view.incident,
				view.rule,
				now,
				timeZone,
				SilenceBadges(h, model, view, timeZone),
				h.props.context.hasAlertFlows ? view.flow : null,
			),
			actions: HStack(h, { gap: "2", wrap: true }).children(
				Respond(
					h,
					canRespond,
					AcknowledgeAction(h, {
						incident: view.incident,
						isLoading: model.isUpdatingAcknowledgement,
						isDisabled: !canRespond,
						onAcknowledge: (acknowledged) => Msg.ClickedAcknowledge({ acknowledged }),
					}),
				),
				Respond(
					h,
					canRespond,
					ResolveAction(h, {
						incident: view.incident,
						isLoading: model.isResolving,
						isDisabled: !canRespond,
						onResolve: Msg.ClickedResolve(),
					}),
				),
				view.incident.status === "open" &&
					GatedControl(h, { grants }, "alerts:manage", (isLocked) =>
						SilenceButton(h, Msg.ClickedSilence(), isLocked || state.rules === null),
					),
				InvestigateAction(h, {
					grants: { grants },
					investigation,
					aiCardGate: h.props.context.aiCardGate,
					isBusy: model.isStartingInvestigation || isPending(h.queries.investigation),
					onInvestigate: Msg.ClickedInvestigate(),
				}),
				CopyButton(h, {
					key: "incident-prompt-copy",
					props: {
						value: incidentAgentPrompt(view.incident, view.rule, view.flow !== null),
						label: "agent prompt",
						idleLabel: "Copy prompt",
						variant: "outline",
						size: "sm",
						className: "text-foreground",
					},
				}),
			),
			rightPanel: IncidentRail(h, {
				rule: view.rule,
				incident: view.incident,
				states: ruleStatesOf(state.states, view.incident.ruleId),
				ruleIncidents: view.ruleIncidents,
				window: view.range,
				now,
				escalation: h.queries.escalation,
				timeZone,
				hasSmartAlerts:
					view.incident.signalType === "smart_alert" && h.props.context.hasSmartAlerts === true,
			}),
			rails: railSheetsOf(h.props, Msg.ClosedRailSheet()),
		},
		[Body(h, model, view, grants, hasSession)],
	)
}

export const IncidentPageView = (h: ViewH, model: IncidentModel) => {
	const state = stateOf({ props: h.props, model, queries: h.queries })
	const page = Option.match(state.view, {
		onNone: () =>
			state.isUnavailable
				? DashboardPage(h, {}, [
						ErrorState(h, {
							failure: toLoadFailure(
								new globalThis.Error("The incidents' sync stopped before it answered."),
							),
							title: "Couldn't load the incident",
							onRetry: Msg.ClickedReconnect(),
						}),
					])
				: state.incidents === null || model.nowMs === null
					? DashboardPage(h, { titleContent: DetailTitleSkeleton(h) }, [
							h.div.class("h-[300px]").children(ChartSkeleton(h, "area")),
							Skeleton(h, { className: "h-40 w-full" }),
						])
					: DashboardPage(h, {}, [
							ResourceNotFound(h, {
								title: "Incident not found",
								description: "It may have been pruned, or the link is stale.",
								back: { href: alertsHref({}), label: "Back to alerts" },
							}),
						]),
		onSome: (view) => Loaded(h, model, state, view),
	})
	return h.div.class("contents").children(
		page,
		model.silenceScope !== null &&
			SilenceDialogNoDeps(h, {
				key: `${SILENCE_DIALOG_ID}-${model.silenceOpening}`,
				props: {
					id: SILENCE_DIALOG_ID,
					open: model.silenceOpen,
					scope: model.silenceScope,
					timeZone: h.props.context.timeZone,
					nowMs: model.clockMs ?? 0,
				},
				onEmit: (event) =>
					event._tag === "Closed"
						? Msg.ClosedSilence()
						: event._tag === "Created"
							? Msg.CreatedSilence({ silence: event.silence })
							: Msg.FailedSilence({ message: event.message }),
			}),
		ConfirmDialog(h, {
			id: RESOLVE_DIALOG_ID,
			open: model.resolveOpen,
			onClose: Msg.ClosedResolveDialog(),
			title: "Resolve this incident?",
			description: RESOLVE_DIALOG_DESCRIPTION,
			confirmLabel: "Resolve incident",
			tone: "default",
			isPending: model.isResolving,
			onConfirm: Msg.ClickedConfirmResolve(),
		}),
	)
}
