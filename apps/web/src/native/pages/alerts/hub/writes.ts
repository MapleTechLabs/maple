// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The alerts hub's writes, each answering with the message its outcome is. */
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
import { V2AlertDestinationUpdateParams } from "@maple/domain/http/v2"
import { Command, Component } from "effect/ui"
import { Clock, Effect, Schema } from "effect"
import { trackProduct } from "../../../../data/analytics"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import {
	deleteDestination,
	setIncidentAcknowledged,
	setRuleEnabled,
	testDestination,
	updateDestination,
} from "../../../model/alerts/shared/commands"
import { deleteEscalationChain } from "../../../model/alerts/shared/escalation-chains"
import {
	deleteMaintenanceWindow,
	updateMaintenanceWindow,
} from "../../../model/alerts/shared/maintenance-windows"
import { deleteOnCallSchedule } from "../../../model/alerts/shared/oncall-schedules"
import { endSilence } from "../../../model/alerts/shared/silences"
import { deleteMonitor, setMonitorEnabled } from "../../../model/kit/uptime/commands"
import { dismissSheetUrl, pushSheetUrl } from "../../../model/kit/sheet-param"
import { MonitorsTag, SilencesTag } from "../../../queries/alerts-core"
import { UptimeMonitorsTag } from "../../../queries/alerts"
import { DeliveriesTag, MaintenanceWindowsTag } from "../../../queries/alerts-hub"
import {
	AlertDestinationsSnapshotTag,
	AlertIncidentsSnapshotTag,
	AlertRulesSnapshotTag,
} from "../../../queries/alerts-snapshot"
import { EscalationChainsTag } from "../../../queries/escalation"
import { OnCallSchedulesTag } from "../../../queries/oncall"
import { HubMessage as Msg } from "./messages"

/** A write over the API client the island provides, its outcome mapped to a message. */
const viaClient =
	<Args, A, E>(
		run: (args: Args) => Effect.Effect<A, E, MapleApiV2Client>,
		onSuccess: (value: A, args: Args) => Msg,
		onFailure: (error: E, args: Args) => Msg,
	) =>
	(client: typeof MapleApiV2Client.Service) =>
	(args: Args) =>
		run(args).pipe(
			Effect.provideService(MapleApiV2Client, client),
			Effect.match({
				onSuccess: (value) => onSuccess(value, args),
				onFailure: (error) => onFailure(error, args),
			}),
		)

const clientLayer = <Args>(
	write: (client: typeof MapleApiV2Client.Service) => (args: Args) => Effect.Effect<Msg>,
) => Effect.map(Effect.service(MapleApiV2Client), write)

export class ToggleRule extends Command.Service<ToggleRule>()("alertsHub/ToggleRule", {
	args: { ruleId: AlertRuleId, isEnabled: Schema.Boolean },
	success: Msg,
	invalidates: () => [AlertRulesSnapshotTag],
}) {
	static readonly layer = this.toLayer(
		clientLayer(
			viaClient(
				({ ruleId, isEnabled }: { ruleId: AlertRuleId; isEnabled: boolean }) =>
					setRuleEnabled(ruleId, isEnabled),
				() => Msg.CompletedToggleRule({ isFailed: false }),
				() => Msg.CompletedToggleRule({ isFailed: true }),
			),
		),
	)
}

export class AcknowledgeIncident extends Command.Service<AcknowledgeIncident>()("alertsHub/Acknowledge", {
	args: { incidentId: AlertIncidentId, acknowledged: Schema.Boolean },
	success: Msg,
	invalidates: () => [AlertIncidentsSnapshotTag],
}) {
	static readonly layer = this.toLayer(
		clientLayer(
			viaClient(
				({ incidentId, acknowledged }: { incidentId: AlertIncidentId; acknowledged: boolean }) =>
					setIncidentAcknowledged(incidentId, acknowledged),
				(incident, { incidentId, acknowledged }) =>
					Msg.SucceededAcknowledge({ incidentId, acknowledged, incident }),
				(failure, { incidentId, acknowledged }) =>
					Msg.FailedAcknowledge({ incidentId, acknowledged, failure }),
			),
		),
	)
}

/** An acknowledgement that landed is the `alert_incident_acknowledged` product event. */
export const TrackAcknowledged = Command.make("alertsHub/TrackAcknowledged", {}, () =>
	trackProduct("alert_incident_acknowledged").pipe(Effect.as(Component.noop)),
)

export class UpdateDestination extends Command.Service<UpdateDestination>()("alertsHub/UpdateDestination", {
	args: { destinationId: AlertDestinationId, payload: V2AlertDestinationUpdateParams },
	success: Msg,
	invalidates: () => [AlertDestinationsSnapshotTag],
}) {
	static readonly layer = this.toLayer(
		clientLayer(
			viaClient(
				({
					destinationId,
					payload,
				}: {
					destinationId: AlertDestinationId
					payload: V2AlertDestinationUpdateParams
				}) => updateDestination(destinationId, payload),
				() => Msg.UpdatedDestination(),
				(failure) => Msg.FailedUpdateDestination({ failure }),
			),
		),
	)
}

export class TestDestination extends Command.Service<TestDestination>()("alertsHub/TestDestination", {
	args: { destinationId: AlertDestinationId },
	success: Msg,
	// The test lands in the delivery log and updates the destination's last test status.
	invalidates: () => [DeliveriesTag, AlertDestinationsSnapshotTag],
}) {
	static readonly layer = this.toLayer(
		clientLayer(
			viaClient(
				({ destinationId }: { destinationId: AlertDestinationId }) => testDestination(destinationId),
				(outcome, { destinationId }) =>
					Msg.CompletedTestDestination({ destinationId, outcome, failure: null }),
				(failure, { destinationId }) =>
					Msg.CompletedTestDestination({ destinationId, outcome: null, failure }),
			),
		),
	)
}

export class DeleteDestination extends Command.Service<DeleteDestination>()("alertsHub/DeleteDestination", {
	args: { destinationId: AlertDestinationId },
	success: Msg,
	invalidates: () => [AlertDestinationsSnapshotTag],
}) {
	static readonly layer = this.toLayer(
		clientLayer(
			viaClient(
				({ destinationId }: { destinationId: AlertDestinationId }) =>
					deleteDestination(destinationId),
				(_, { destinationId }) => Msg.SucceededDeleteDestination({ destinationId }),
				(failure, { destinationId }) => Msg.FailedDeleteDestination({ destinationId, failure }),
			),
		),
	)
}

export class ToggleMonitor extends Command.Service<ToggleMonitor>()("alertsHub/ToggleMonitor", {
	args: { monitorId: UptimeMonitorId, enabled: Schema.Boolean },
	success: Msg,
	invalidates: () => [MonitorsTag, UptimeMonitorsTag],
}) {
	static readonly layer = this.toLayer(
		clientLayer(
			viaClient(
				({ monitorId, enabled }: { monitorId: UptimeMonitorId; enabled: boolean }) =>
					setMonitorEnabled(monitorId, enabled),
				(monitor) => Msg.SucceededToggleMonitor({ monitor }),
				(failure, { monitorId }) => Msg.FailedToggleMonitor({ monitorId, failure }),
			),
		),
	)
}

export class DeleteMonitor extends Command.Service<DeleteMonitor>()("alertsHub/DeleteMonitor", {
	args: { monitorId: UptimeMonitorId },
	success: Msg,
	invalidates: () => [MonitorsTag, UptimeMonitorsTag],
}) {
	static readonly layer = this.toLayer(
		clientLayer(
			viaClient(
				({ monitorId }: { monitorId: UptimeMonitorId }) => deleteMonitor(monitorId),
				() => Msg.SucceededDeleteMonitor(),
				(failure) => Msg.FailedDeleteMonitor({ failure }),
			),
		),
	)
}

/** A chain delete; either way the chains and the schedules naming them are read again. */
export class DeleteChain extends Command.Service<DeleteChain>()("alertsHub/DeleteChain", {
	args: { chainId: EscalationChainId },
	success: Msg,
	invalidates: () => [EscalationChainsTag, OnCallSchedulesTag],
}) {
	static readonly layer = this.toLayer(
		clientLayer(
			viaClient(
				({ chainId }: { chainId: EscalationChainId }) => deleteEscalationChain(chainId),
				() => Msg.SucceededDeleteChain(),
				(failure, { chainId }) => Msg.FailedDeleteChain({ chainId, failure }),
			),
		),
	)
}

export class DeleteSchedule extends Command.Service<DeleteSchedule>()("alertsHub/DeleteSchedule", {
	args: { scheduleId: OnCallScheduleId },
	success: Msg,
	invalidates: () => [OnCallSchedulesTag],
}) {
	static readonly layer = this.toLayer(
		clientLayer(
			viaClient(
				({ scheduleId }: { scheduleId: OnCallScheduleId }) => deleteOnCallSchedule(scheduleId),
				() => Msg.SucceededDeleteSchedule(),
				(failure, { scheduleId }) => Msg.FailedDeleteSchedule({ scheduleId, failure }),
			),
		),
	)
}

export class EndSilence extends Command.Service<EndSilence>()("alertsHub/EndSilence", {
	args: { silenceId: AlertSilenceId },
	success: Msg,
	invalidates: () => [SilencesTag],
}) {
	static readonly layer = this.toLayer(
		clientLayer(
			viaClient(
				({ silenceId }: { silenceId: AlertSilenceId }) => endSilence(silenceId),
				(silence) => Msg.SucceededEndSilence({ silence }),
				(failure, { silenceId }) => Msg.FailedEndSilence({ silenceId, failure }),
			),
		),
	)
}

/** A window's occurrences are silences too: both are read again. */
export class ToggleWindow extends Command.Service<ToggleWindow>()("alertsHub/ToggleWindow", {
	args: { windowId: AlertMaintenanceWindowId, enabled: Schema.Boolean },
	success: Msg,
	invalidates: () => [MaintenanceWindowsTag, SilencesTag],
}) {
	static readonly layer = this.toLayer(
		clientLayer(
			viaClient(
				({ windowId, enabled }: { windowId: AlertMaintenanceWindowId; enabled: boolean }) =>
					updateMaintenanceWindow(windowId, { enabled }),
				(window) => Msg.SucceededToggleWindow({ window }),
				(failure, { windowId }) => Msg.FailedToggleWindow({ windowId, failure }),
			),
		),
	)
}

export class DeleteWindow extends Command.Service<DeleteWindow>()("alertsHub/DeleteWindow", {
	args: { windowId: AlertMaintenanceWindowId },
	success: Msg,
	invalidates: () => [MaintenanceWindowsTag, SilencesTag],
}) {
	static readonly layer = this.toLayer(
		clientLayer(
			viaClient(
				({ windowId }: { windowId: AlertMaintenanceWindowId }) => deleteMaintenanceWindow(windowId),
				() => Msg.SucceededDeleteWindow(),
				(failure) => Msg.FailedDeleteWindow({ failure }),
			),
		),
	)
}

/** The clock, for the overview's staleness and the sections that place rows by it. */
export const ReadHubClock = Command.make("alertsHub/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.TickedClock({ nowMs })),
)

const sheetArgs = { href: Schema.String, id: Schema.String }

/** Opens a side panel: a history entry carrying `?sheet=`, marked as this tab's. */
export const PushHubSheet = Command.make("alertsHub/PushSheet", { args: sheetArgs }, ({ href, id }) =>
	pushSheetUrl(href, id).pipe(Effect.as(Component.noop)),
)

/** Closes it: Back over the entry this tab pushed, else `?sheet=` replaced away. */
export const DismissHubSheet = Command.make("alertsHub/DismissSheet", { args: sheetArgs }, ({ href, id }) =>
	dismissSheetUrl(href, id).pipe(Effect.as(Component.noop)),
)

/** The hub's writes, provided with the page (a lab or test swaps in its own). */
export const hubWriteLayers = [
	ToggleRule.layer,
	AcknowledgeIncident.layer,
	UpdateDestination.layer,
	TestDestination.layer,
	DeleteDestination.layer,
	ToggleMonitor.layer,
	DeleteMonitor.layer,
	DeleteChain.layer,
	DeleteSchedule.layer,
	EndSilence.layer,
	ToggleWindow.layer,
	DeleteWindow.layer,
] as const
