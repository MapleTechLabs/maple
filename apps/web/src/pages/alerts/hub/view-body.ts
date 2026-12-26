/** The open section's body: the Inbox and Rules over the live overview, every other tab over its own read. */
import { isDefaultAnomalyRule } from "@maple/web-data/alerts/anomaly-rule"
import type { AlertIncidentId } from "@maple/domain/http"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { AlertsOverviewReady } from "@maple/web-data/alerts/overview"
import { makeClientErrorBody } from "@maple/web-data/lib/error-messages"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { Array as Arr, Option } from "effect"
import {
	anomalyOverviewOf,
	isAboutService,
	isFirstRun,
	resolveIncidentStatus,
	resolveSignal,
	resolveStatus,
	smartAlertsOverviewOf,
} from "./derive"
import { HubMessage as Msg } from "./messages"
import { canManageAlerts, canRespondToIncidents, type HubState } from "./state"
import { anomalyInbox, inboxFilters, smartAlertsInbox } from "./view-anomalies"
import { alertsEmptyState } from "./view-empty"
import { type InboxAcknowledge, inboxTab } from "./view-inbox"
import { maintenanceTab } from "./view-maintenance"
import { MapleAiHeroCard, MapleAiInboxStrip } from "./view-maple-ai"
import { oncallTab, whoIsOnCallStrip } from "./view-oncall"
import { routingTab } from "./view-routing"
import { rulesTab } from "./view-rules"
import { silencesTab } from "./view-silences"
import { slosTab } from "./view-slos"
import { uptimeTab } from "./view-uptime-table"

type H = Html.H<Msg>

const HUB_SKELETON_ROWS = ["h-14 w-1/2", "h-40 w-full", "h-48 w-full"]

/** `SyncUnavailable`: the rules or incidents stream stopped before its first answer. */
const SYNC_UNAVAILABLE = makeClientErrorBody({
	_tag: "@maple/web/errors/SyncUnavailable",
	code: "sync_unavailable",
	title: "Couldn't load alerts",
	message: "Live sync is unavailable.",
	retryable: false,
	recovery: "retry",
})

const hubSkeleton = (h: H) =>
	SkeletonList(h, {
		rows: HUB_SKELETON_ROWS.length,
		gap: "6",
		renderRow: (index) => Skeleton(h, { className: HUB_SKELETON_ROWS[index] }),
	})

const acknowledgeOf = (s: HubState): InboxAcknowledge<Msg> =>
	canRespondToIncidents(s)
		? {
				onAcknowledge: (incidentId: AlertIncidentId, acknowledged: boolean) =>
					Msg.ClickedAcknowledgeIncident({ incidentId, acknowledged }),
				pendingIds: s.model.acknowledgingIncidentIds,
			}
		: null

const inboxBody = (h: H, s: HubState, data: AlertsOverviewReady, emptyState: View.Content<Msg>) => {
	const search = s.props.search
	const signal = resolveSignal(search.signal)
	const acknowledge = acknowledgeOf(s)
	// A team can set up on-call before its first rule, so the strip shows on the empty inbox too.
	if (isFirstRun(search.signal, data, "inbox", s.hasSmartAlerts))
		return h.div.class("space-y-6").children(...whoIsOnCallStrip(h, s), emptyState)
	// When Maple AI Alerts is enabled and no custom rules or incidents exist yet, lead with the
	// flagship AI card plus first-run setup instead of showing "0 rules watching".
	const customRules = Arr.filter(
		data.rules,
		(rule) => !isDefaultAnomalyRule(rule) && rule.signalType !== "smart_alert",
	)
	if (s.hasSmartAlerts && signal === null && customRules.length === 0 && data.incidents.length === 0)
		return h.div.class("space-y-6").children(...whoIsOnCallStrip(h, s), MapleAiHeroCard(h, s), emptyState)
	const openSmartAlerts = Arr.filter(
		data.openIncidents,
		(incident) =>
			incident.signalType === "smart_alert" &&
			(search.serviceName === undefined || isAboutService(incident, search.serviceName)),
	).length
	const hasSmartAlertIncidents = Arr.some(
		data.incidents,
		(incident) => incident.signalType === "smart_alert",
	)
	const filters = inboxFilters(h, {
		signal,
		status: resolveIncidentStatus(search.anomalyStatus),
		serviceName: search.serviceName,
		hasSmartAlerts: s.hasSmartAlerts,
		hasSmartAlertIncidents,
		openSmartAlerts,
		hasAnomalies:
			(!s.hasSmartAlerts || Arr.some(customRules, (rule) => rule.signalType === "anomaly")) &&
			Arr.some(data.incidents, (incident) => incident.signalType === "anomaly"),
		// Counted under the same service filter the list applies.
		openAnomalies: Arr.filter(
			data.openIncidents,
			(incident) =>
				incident.signalType === "anomaly" &&
				(search.serviceName === undefined || isAboutService(incident, search.serviceName)),
		).length,
	})
	const body =
		signal === "smart_alert"
			? Option.match(
					smartAlertsOverviewOf(
						{
							rules: s.rules,
							states: s.states,
							incidents: s.incidents,
							deliveries: s.deliveries,
							nowMs: s.model.nowMs,
						},
						search.serviceName,
					),
					{
						onNone: () => hubSkeleton(h),
						onSome: (aiData) =>
							smartAlertsInbox(h, aiData, {
								status: resolveIncidentStatus(search.anomalyStatus),
								serviceName: search.serviceName,
								acknowledge,
							}),
					},
				)
			: signal === "anomaly"
				? Option.match(
						anomalyOverviewOf(
							{
								rules: s.rules,
								states: s.states,
								incidents: s.incidents,
								deliveries: s.deliveries,
								nowMs: s.model.nowMs,
							},
							search.serviceName,
						),
						{
							onNone: () => hubSkeleton(h),
							onSome: (anomalies) =>
								anomalyInbox(h, anomalies, {
									status: resolveIncidentStatus(search.anomalyStatus),
									serviceName: search.serviceName,
									acknowledge,
								}),
						},
					)
				: inboxTab(h, data, acknowledge, s.model.focusedIncidentId, s.hasSmartAlerts)
	return h.div
		.class("space-y-6")
		.children(
			...whoIsOnCallStrip(h, s),
			...(s.hasSmartAlerts ? [MapleAiInboxStrip(h, s)] : []),
			...filters,
			body,
		)
}

const overviewBody = (h: H, s: HubState, tab: "inbox" | "rules") =>
	Option.match(s.overview, {
		onNone: () =>
			s.isLoadFailed
				? ErrorState(h, {
						failure: SYNC_UNAVAILABLE,
						title: "Couldn't load alerts",
						onRetry: Msg.ClickedRetryLoad(),
						className: "py-12",
					})
				: hubSkeleton(h),
		onSome: (data) => {
			const emptyState = alertsEmptyState(h, {
				canEdit: canManageAlerts(s),
				hasDestinations: s.destinations.length > 0,
				hasSmartAlerts: s.hasSmartAlerts,
				serviceName: s.props.search.serviceName,
				onAddDestination: Msg.ClickedNewDestination(),
			})
			return tab === "inbox"
				? inboxBody(h, s, data, emptyState)
				: rulesTab(h, s, {
						data,
						destinations: s.destinations,
						status: resolveStatus(s.props.search.status),
						emptyState,
					})
		},
	})

export const HubBody = (h: H, s: HubState) => {
	const context = s.props.context
	switch (s.props.tab) {
		case "routing":
			return routingTab(h, s, {
				destinations: s.destinations,
				timeZone: context.timeZone,
				nowMs: s.nowMs,
			})
		case "uptime":
			return uptimeTab(h, s, s.nowMs, context.pinnedNamespace)
		case "slos":
			return slosTab(h, s)
		case "silences":
			return silencesTab(h, s, s.nowMs, context.timeZone)
		case "maintenance":
			return maintenanceTab(h, s, s.nowMs, context.timeZone)
		case "on-call":
			return oncallTab(h, s, s.nowMs)
		case "inbox":
		case "rules":
			return overviewBody(h, s, s.props.tab)
	}
}
