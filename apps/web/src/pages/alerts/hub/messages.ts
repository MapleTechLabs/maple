// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The alerts hub's messages. */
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
import {
	V2AlertIncident,
	V2AlertMaintenanceWindow,
	V2AlertSilence,
	V2UptimeMonitor,
} from "@maple/domain/http/v2"
import { UptimeMonitorKind } from "@maple/primitives"
import { UiSchema } from "effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"

export const RuleBucket = Schema.Literals(["firing", "blind", "healthy", "disabled"])
export type RuleBucket = typeof RuleBucket.Type

/** The Inbox's signal view: every incident, or anomalies alone. */
export const InboxSignal = Schema.NullOr(Schema.Literal("anomaly"))
export type InboxSignal = typeof InboxSignal.Type

/** Which incidents a signal view lists. */
export const IncidentStatusFilter = Schema.Literals(["open", "resolved", "all"])
export type IncidentStatusFilter = typeof IncidentStatusFilter.Type

export const UptimeStatusFilter = Schema.Literals(["all", "down", "degraded", "paused"])
export type UptimeStatusFilter = typeof UptimeStatusFilter.Type
export const UptimeKindFilter = Schema.Literals(["all", ...UptimeMonitorKind.literals])
export type UptimeKindFilter = typeof UptimeKindFilter.Type

export const TestOutcome = Schema.Struct({ message: Schema.String, success: Schema.Boolean })

export const HubMessage = UiSchema.TaggedEnum({
	/** The 30-second clock: the overview's derivation moves, stale schedules are read again. */
	TickedClock: { nowMs: Schema.Number },
	/** A list placed by the clock landed: read the clock again so its rows sit where they belong. */
	TickedClockAgain: {},
	/** A live alert rules/incidents stream answered or gave up: unavailable starts the plain-HTTP `/v2` fallback. */
	ChangedLiveSync: { isUnavailable: Schema.Boolean },
	/** The live destinations stream answered or gave up: unavailable starts the plain-HTTP destinations fallback. */
	ChangedDestinationsLiveSync: { isUnavailable: Schema.Boolean },
	ClickedRetryLoad: {},
	/** The org's alert flows could not be read: read them again. */
	ClickedRetryRoutingFlows: {},
	/** A list key over the Inbox's open incidents: J / K / arrows, Enter, Escape. */
	PressedListKey: { key: Schema.String },
	ChangedRulesQuery: { value: Schema.String },
	ClickedStatusFilter: { bucket: RuleBucket },
	ClickedClearRuleFilters: {},
	ClickedInboxSignal: { signal: InboxSignal },
	ClickedIncidentStatus: { status: IncidentStatusFilter },
	ClickedClearInboxService: {},
	ClickedShowAllRules: {},
	ClickedToggleRule: { ruleId: AlertRuleId, isEnabled: Schema.Boolean },
	CompletedToggleRule: { isFailed: Schema.Boolean },
	ClickedAcknowledgeIncident: { incidentId: AlertIncidentId, acknowledged: Schema.Boolean },
	SucceededAcknowledge: {
		incidentId: AlertIncidentId,
		acknowledged: Schema.Boolean,
		incident: V2AlertIncident,
	},
	FailedAcknowledge: { incidentId: AlertIncidentId, acknowledged: Schema.Boolean, failure: LoadFailure },
	/** The header's "New rule" chevron picked a kind. */
	PickedNewRule: { value: Schema.String },
	/** A row's actions menu picked one; `menuId` names what it acts on. */
	PickedRowAction: { menuId: Schema.String, value: Schema.String },
	ClickedToggleDestination: { destinationId: AlertDestinationId },
	UpdatedDestination: {},
	FailedUpdateDestination: { failure: LoadFailure },
	ClickedTestDestination: { destinationId: AlertDestinationId },
	CompletedTestDestination: {
		destinationId: AlertDestinationId,
		outcome: Schema.NullOr(TestOutcome),
		failure: Schema.NullOr(LoadFailure),
	},
	ClickedNewDestination: {},
	ClosedDestinationDialog: {},
	CreatedDestination: {},
	ToastedFromDialog: {
		type: Schema.Literals(["success", "error"]),
		title: Schema.String,
		description: Schema.String,
	},
	FailedLoadProviderLogo: { type: Schema.String },
	ClosedDeleteDialog: {},
	ClickedConfirmDeleteDestination: {},
	SucceededDeleteDestination: { destinationId: AlertDestinationId },
	FailedDeleteDestination: { destinationId: AlertDestinationId, failure: LoadFailure },
	ChangedUptimeQuery: { value: Schema.String },
	ClickedUptimeStatus: { filter: UptimeStatusFilter },
	ChangedUptimeKind: { kind: UptimeKindFilter },
	ClickedClearUptimeFilters: {},
	ClickedRetryMonitors: {},
	SucceededToggleMonitor: { monitor: V2UptimeMonitor },
	FailedToggleMonitor: { monitorId: UptimeMonitorId, failure: LoadFailure },
	ClickedConfirmDeleteMonitor: {},
	SucceededDeleteMonitor: {},
	FailedDeleteMonitor: { failure: LoadFailure },
	ClickedRetrySlos: {},
	ClickedRetryChains: {},
	ClickedConfirmDeleteChain: {},
	SucceededDeleteChain: {},
	FailedDeleteChain: { chainId: EscalationChainId, failure: LoadFailure },
	ClickedRetrySchedules: {},
	ClickedConfirmDeleteSchedule: {},
	SucceededDeleteSchedule: {},
	FailedDeleteSchedule: { scheduleId: OnCallScheduleId, failure: LoadFailure },
	ClickedRetrySilences: {},
	ClickedNewSilence: {},
	ClosedSilenceDialog: {},
	CreatedSilence: {},
	ClickedEndSilence: { silenceId: AlertSilenceId },
	SucceededEndSilence: { silence: V2AlertSilence },
	FailedEndSilence: { silenceId: AlertSilenceId, failure: LoadFailure },
	ClickedRetryWindows: {},
	ClickedNewWindow: {},
	ClosedWindowDialog: {},
	SavedWindow: { isNew: Schema.Boolean },
	ClickedToggleWindow: { windowId: AlertMaintenanceWindowId },
	SucceededToggleWindow: { window: V2AlertMaintenanceWindow },
	FailedToggleWindow: { windowId: AlertMaintenanceWindowId, failure: LoadFailure },
	ClickedConfirmDeleteWindow: {},
	SucceededDeleteWindow: {},
	FailedDeleteWindow: { failure: LoadFailure },
	ClickedClearWindowFilter: {},
	/** Another tab or signal view is another row set: the Inbox focus starts over. */
	ChangedSection: {},
	/** `?sheet=` left the URL: a closed panel may open again. */
	ClearedSheet: {},
	/** A `?sheet=` nothing here opens, or a panel the viewer may not use: replaced away. */
	DroppedSheet: { sheet: Schema.String },
})
export type HubMessage = typeof HubMessage.Type
