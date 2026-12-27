/** The alerts hub's component: props, Model and reads. */
import { UptimeMonitorId } from "@maple/domain"
import {
	AlertDestinationId,
	AlertIncidentId,
	AlertMaintenanceWindowId,
	AlertRuleId,
	AlertSilenceId,
	EscalationChainId,
	OnCallScheduleId,
} from "@maple/domain/http"
import { V2AlertIncident, V2AlertMaintenanceWindow } from "@maple/domain/http/v2"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Html } from "effect/ui/html"
import { AsyncResult } from "effect/reactivity"
import { Option, Schema } from "effect"
import { windowIdOfParam } from "../model/shared/maintenance-windows"
import { AlertsHubSearch, AlertsTab } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { DestinationForm } from "../../../kit/destination-dialog/form"
import { AlertDestinationLiveRows } from "../../../queries/alerts"
import {
	AlertDestinationsSnapshot,
	AlertIncidentsSnapshot,
	AlertRulesSnapshot,
} from "../../../queries/alerts-snapshot"
import { ListMonitors } from "../../../queries/alerts-core"
import {
	ListEscalationChains,
	ListHubDeliveries,
	ListHubSchedules,
	ListHubSilences,
	ListMaintenanceWindows,
	ListRoutingDeliveries,
	ListServiceNamespaces,
	ListSloRows,
} from "../../../queries/alerts-hub"
import { ListOrgMembers } from "../../../queries/oncall"
import { ListAlertFlows } from "../../../queries/alert-flows"
import { GetSmartAlertsShadow, ReadSmartAlertsSettings } from "../../../queries/smart-alerts"
import { AlertIncidentRows, AlertRuleRows, AlertRuleStateRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { HubMessage as Msg, UptimeKindFilter, UptimeStatusFilter } from "./messages"

export const HubProps = nativePageProps({ tab: AlertsTab, search: AlertsHubSearch })
export type HubProps = typeof HubProps.Type

/** How long the hub waits on its live rules and incidents before showing the failure. */
export const HUB_LOAD_TIMEOUT_MS = 10_000

/** `?sheet=silence`: the new-silence side panel. */
export const SILENCE_SHEET = "silence"

const isTab =
	(...tabs: ReadonlyArray<AlertsTab>) =>
	(props: HubProps): boolean =>
		tabs.includes(props.tab)

export const byOrg = (props: HubProps) => ({ orgId: props.context.orgId })
export const onTab = (...tabs: ReadonlyArray<AlertsTab>) => {
	const matches = isTab(...tabs)
	return ({ props }: { readonly props: HubProps }) => (matches(props) ? byOrg(props) : undefined)
}

export const HubModel = Schema.Struct({
	/** The clock the overview and the time-placed sections read; `null` until read on entry. */
	nowMs: Schema.NullOr(Schema.Number),
	/** Keys the overview HTTP fallback snapshots: retries and recovery bump it to fetch fresh data. */
	syncAttempt: Schema.Number,
	/** Keys the destinations HTTP fallback snapshot independently of rules/incidents recovery. */
	destinationsSyncAttempt: Schema.Number,
	/** Live rules/incidents sync gave up before answering: plain-HTTP `/v2` snapshots stand in until sync returns. */
	isSnapshotRequested: Schema.Boolean,
	/** Live destinations sync gave up before answering: plain-HTTP `/v2` destinations stand in until sync returns. */
	isDestinationsSnapshotRequested: Schema.Boolean,
	/** Rules tab: the search box and "Show all". */
	rulesQuery: Schema.String,
	isShowingAllRules: Schema.Boolean,
	/** The enable/disable PATCH in flight and the last one's failure. */
	togglingRuleId: Schema.NullOr(AlertRuleId),
	toggleFailure: Schema.NullOr(LoadFailure),
	/** Inbox: the keyboard-focused open incident, by id (the live list reorders under it). */
	focusedIncidentId: Schema.NullOr(Schema.String),
	/** Acknowledgements that landed, laid over the live rows until they sync. */
	acknowledged: Schema.Array(V2AlertIncident),
	acknowledgingIncidentIds: Schema.Array(AlertIncidentId),
	testingDestinationIds: Schema.Array(AlertDestinationId),
	deletingDestinationIds: Schema.Array(AlertDestinationId),
	confirmDeleteId: Schema.NullOr(AlertDestinationId),
	brokenLogos: Schema.Array(Schema.String),
	/** Bumped per dialog opening: each one mounts a fresh form. */
	openings: Schema.Number,
	destinationDialog: Schema.NullOr(
		Schema.Struct({ form: DestinationForm, editingId: Schema.NullOr(AlertDestinationId) }),
	),
	uptimeQuery: Schema.String,
	uptimeStatus: UptimeStatusFilter,
	uptimeKind: UptimeKindFilter,
	togglingMonitorIds: Schema.Array(UptimeMonitorId),
	deletingMonitorId: Schema.NullOr(UptimeMonitorId),
	confirmDeleteMonitorId: Schema.NullOr(UptimeMonitorId),
	confirmDeleteChainId: Schema.NullOr(EscalationChainId),
	deletingChainId: Schema.NullOr(EscalationChainId),
	deleteChainError: Schema.NullOr(Schema.String),
	/** The refusal was "in use": its message is rebuilt from the chains read after it. */
	isDeleteChainInUse: Schema.Boolean,
	/** When the clock last asked for the schedules again; a failing read waits out the max age. */
	schedulesAskedAtMs: Schema.NullOr(Schema.Number),
	confirmDeleteScheduleId: Schema.NullOr(OnCallScheduleId),
	deletingScheduleId: Schema.NullOr(OnCallScheduleId),
	deleteScheduleError: Schema.NullOr(Schema.String),
	endingSilenceIds: Schema.Array(AlertSilenceId),
	/** The silence panel closed itself: its `?sheet=` is on its way out and must not reopen it. */
	isSilenceDismissed: Schema.Boolean,
	togglingWindowIds: Schema.Array(AlertMaintenanceWindowId),
	deletingWindowId: Schema.NullOr(AlertMaintenanceWindowId),
	confirmDeleteWindowId: Schema.NullOr(AlertMaintenanceWindowId),
	/** The maintenance window dialog: a new window (`window` null) or one being edited. */
	windowDialog: Schema.NullOr(Schema.Struct({ window: Schema.NullOr(V2AlertMaintenanceWindow) })),
})
export type HubModel = typeof HubModel.Type

export const ENTRY_MODEL: HubModel = {
	nowMs: null,
	syncAttempt: 0,
	destinationsSyncAttempt: 0,
	isSnapshotRequested: false,
	isDestinationsSnapshotRequested: false,
	rulesQuery: "",
	isShowingAllRules: false,
	togglingRuleId: null,
	toggleFailure: null,
	focusedIncidentId: null,
	acknowledged: [],
	acknowledgingIncidentIds: [],
	testingDestinationIds: [],
	deletingDestinationIds: [],
	confirmDeleteId: null,
	brokenLogos: [],
	openings: 0,
	destinationDialog: null,
	uptimeQuery: "",
	uptimeStatus: "all",
	uptimeKind: "all",
	togglingMonitorIds: [],
	deletingMonitorId: null,
	confirmDeleteMonitorId: null,
	confirmDeleteChainId: null,
	deletingChainId: null,
	deleteChainError: null,
	isDeleteChainInUse: false,
	schedulesAskedAtMs: null,
	confirmDeleteScheduleId: null,
	deletingScheduleId: null,
	deleteScheduleError: null,
	endingSilenceIds: [],
	isSilenceDismissed: false,
	togglingWindowIds: [],
	deletingWindowId: null,
	confirmDeleteWindowId: null,
	windowDialog: null,
}

export const HubDef = Html.component({
	name: "AlertsHubPage",
	props: HubProps,
	model: HubModel,
	message: Msg,
	queries: {
		rules: {
			query: AlertRuleRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: HUB_LOAD_TIMEOUT_MS }),
			onChange: (result) =>
				AsyncResult.isSuccess(result)
					? Msg.ChangedLiveSync({ isUnavailable: result.value._tag === "Unavailable" })
					: undefined,
		},
		incidents: {
			query: AlertIncidentRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: HUB_LOAD_TIMEOUT_MS }),
			onChange: (result) =>
				AsyncResult.isSuccess(result)
					? Msg.ChangedLiveSync({ isUnavailable: result.value._tag === "Unavailable" })
					: undefined,
		},
		states: { query: AlertRuleStateRows, args: ({ props }) => byOrg(props) },
		destinations: {
			query: AlertDestinationLiveRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: HUB_LOAD_TIMEOUT_MS }),
			onChange: (result) =>
				AsyncResult.isSuccess(result)
					? Msg.ChangedDestinationsLiveSync({ isUnavailable: result.value._tag === "Unavailable" })
					: undefined,
		},
		rulesSnapshot: {
			query: AlertRulesSnapshot,
			args: ({ props, model }) =>
				model.isSnapshotRequested
					? { orgId: props.context.orgId, attempt: model.syncAttempt }
					: undefined,
		},
		incidentsSnapshot: {
			query: AlertIncidentsSnapshot,
			args: ({ props, model }) =>
				model.isSnapshotRequested
					? { orgId: props.context.orgId, attempt: model.syncAttempt }
					: undefined,
		},
		destinationsSnapshot: {
			query: AlertDestinationsSnapshot,
			args: ({ props, model }) =>
				model.isDestinationsSnapshotRequested || model.isSnapshotRequested
					? { orgId: props.context.orgId, attempt: model.destinationsSyncAttempt }
					: undefined,
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? byOrg(props) : undefined),
		},
		deliveries: { query: ListHubDeliveries, args: ({ props }) => byOrg(props) },
		// The Routing tab mounts its own read; the overview's stays with the tab counts.
		routingDeliveries: { query: ListRoutingDeliveries, args: onTab("routing") },
		monitors: { query: ListMonitors, args: onTab("uptime") },
		namespaces: { query: ListServiceNamespaces, args: onTab("uptime") },
		slos: { query: ListSloRows, args: onTab("slos") },
		// Routing lists the chains; On-call names the ones paging a schedule.
		chains: { query: ListEscalationChains, args: onTab("routing", "on-call") },
		// Every tab: the inbox strip, the On-call tab and the chain names.
		schedules: { query: ListHubSchedules, args: ({ props }) => byOrg(props) },
		// Only the tabs that name people read the members.
		members: { query: ListOrgMembers, args: onTab("inbox", "on-call", "routing") },
		silences: {
			query: ListHubSilences,
			args: ({ props }) =>
				props.tab === "silences"
					? {
							orgId: props.context.orgId,
							windowId: Option.getOrNull(windowIdOfParam(props.search.window)),
						}
					: undefined,
			// Rows are placed by the clock: read it again once the list lands.
			onChange: (result) => (AsyncResult.isSuccess(result) ? Msg.TickedClockAgain() : undefined),
		},
		// Maintenance lists the windows; Silences names the windows its silences belong to.
		// In the alertFlows rollout: a rule a live flow routes is not flagged as notifying nobody.
		flows: {
			query: ListAlertFlows,
			args: ({ props }) => (props.context.hasAlertFlows ? byOrg(props) : undefined),
		},
		smartAlertsStatus: {
			query: GetSmartAlertsShadow,
			args: ({ props }) =>
				props.context.hasSmartAlerts === true && (props.tab === "inbox" || props.tab === "rules")
					? byOrg(props)
					: undefined,
		},
		smartAlertsSettings: {
			query: ReadSmartAlertsSettings,
			args: ({ props }) =>
				props.context.hasSmartAlerts === true && (props.tab === "inbox" || props.tab === "rules")
					? byOrg(props)
					: undefined,
		},
		windows: {
			query: ListMaintenanceWindows,
			args: onTab("maintenance", "silences"),
			onChange: (result) => (AsyncResult.isSuccess(result) ? Msg.TickedClockAgain() : undefined),
		},
	},
})

export type HubQueries = Parameters<Parameters<typeof HubDef.view>[0]>[0]["queries"]

/**
 * Row menu ids carry what they act on: `rule:<id>@<tag group>` (a rule is listed under each of
 * its tags), `destination:<id>`, `monitor:<id>`, `chain:<id>`, `schedule:<id>`, `window:<id>`.
 */
export const ruleMenuId = (ruleId: string, groupKey: string) => `rule:${ruleId}@${groupKey}`
export const destinationMenuId = (destinationId: string) => `destination:${destinationId}`
export const monitorMenuId = (monitorId: string) => `monitor:${monitorId}`
export const chainMenuId = (chainId: string) => `chain:${chainId}`
export const scheduleMenuId = (scheduleId: string) => `schedule:${scheduleId}`
export const windowMenuId = (windowId: string) => `window:${windowId}`

export const DELETE_DESTINATION_DIALOG_ID = "alerts-delete-destination"
export const DELETE_MONITOR_DIALOG_ID = "alerts-delete-monitor"
export const DELETE_CHAIN_DIALOG_ID = "alerts-delete-chain"
export const DELETE_SCHEDULE_DIALOG_ID = "alerts-delete-schedule"
export const DELETE_WINDOW_DIALOG_ID = "alerts-delete-window"
export const WINDOW_DIALOG_ID = "alerts-maintenance-window"
