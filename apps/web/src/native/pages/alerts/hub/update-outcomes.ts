// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The alerts hub's write outcomes: the toasts, and the dialogs a landed write closes. */
import { Array as Arr, Option } from "effect"
import { CHAIN_IN_USE_CODE } from "../../../../page/alerts/shared/escalation-chains"
import { testSendFailureMessage } from "../../../../page/alerts/shared/delivery-failure"
import { SCHEDULE_IN_USE_CODE } from "../../../../page/alerts/shared/oncall-schedules"
import { isCancelledSilence } from "../../../../page/alerts/shared/silences"
import { toast, withoutId } from "./actions"
import { scheduleInUseMessage } from "./chains"
import { SILENCE_SHEET } from "./def"
import { listOf } from "./state"
import { type HubUpdate, hubHref, hubState } from "./update"
import {
	DeleteChain,
	DeleteDestination,
	DeleteMonitor,
	DeleteSchedule,
	DeleteWindow,
	DismissHubSheet,
	EndSilence,
	TestDestination,
	ToggleRule,
	ToggleWindow,
	TrackAcknowledged,
} from "./writes"

type Outcomes = Pick<
	HubUpdate,
	| "ClickedToggleRule"
	| "CompletedToggleRule"
	| "SucceededAcknowledge"
	| "FailedAcknowledge"
	| "UpdatedDestination"
	| "FailedUpdateDestination"
	| "ClickedTestDestination"
	| "CompletedTestDestination"
	| "CreatedDestination"
	| "ToastedFromDialog"
	| "ClickedConfirmDeleteDestination"
	| "SucceededDeleteDestination"
	| "FailedDeleteDestination"
	| "SucceededToggleMonitor"
	| "FailedToggleMonitor"
	| "ClickedConfirmDeleteMonitor"
	| "SucceededDeleteMonitor"
	| "FailedDeleteMonitor"
	| "ClickedConfirmDeleteChain"
	| "SucceededDeleteChain"
	| "FailedDeleteChain"
	| "ClickedConfirmDeleteSchedule"
	| "SucceededDeleteSchedule"
	| "FailedDeleteSchedule"
	| "CreatedSilence"
	| "ClickedEndSilence"
	| "SucceededEndSilence"
	| "FailedEndSilence"
	| "SavedWindow"
	| "ClickedToggleWindow"
	| "SucceededToggleWindow"
	| "FailedToggleWindow"
	| "ClickedConfirmDeleteWindow"
	| "SucceededDeleteWindow"
	| "FailedDeleteWindow"
>

export const outcomeUpdate: Outcomes = {
	ClickedToggleRule: ($, { ruleId, isEnabled }) =>
		$.model.togglingRuleId !== null
			? $.model
			: $.evolve({ togglingRuleId: ruleId }).run(ToggleRule.make({ ruleId, isEnabled })),
	CompletedToggleRule: ($, { isFailed }) => $.evolve({ togglingRuleId: null, hasToggleFailed: isFailed }),
	// Laid over the live rows until they sync the acknowledgement.
	SucceededAcknowledge: ($, { incidentId, acknowledged, incident }) => {
		const next = $.evolve({
			acknowledgingIncidentIds: (ids) => withoutId(ids, incidentId),
			acknowledged: (all) => [...Arr.filter(all, (existing) => existing.id !== incident.id), incident],
		})
		return acknowledged ? next.run(TrackAcknowledged.make({})) : next
	},
	FailedAcknowledge: ($, { incidentId, acknowledged, failure }) =>
		$.evolve({ acknowledgingIncidentIds: (ids) => withoutId(ids, incidentId) }).run(
			toast(
				"error",
				acknowledged ? "Couldn't acknowledge the incident" : "Couldn't unacknowledge the incident",
				failure.message,
			),
		),
	UpdatedDestination: ($) => $.model,
	FailedUpdateDestination: ($, { failure }) =>
		$.run(toast("error", "Couldn't update destination", failure.message)),
	ClickedTestDestination: ($, { destinationId }) =>
		$.model.testingDestinationIds.includes(destinationId)
			? $.model
			: $.evolve({ testingDestinationIds: (ids) => [...ids, destinationId] }).run(
					TestDestination.make({ destinationId }),
				),
	CompletedTestDestination: ($, { destinationId, outcome, failure }) =>
		$.evolve({ testingDestinationIds: (ids) => withoutId(ids, destinationId) }).run(
			outcome !== null
				? toast(outcome.success ? "success" : "error", outcome.message)
				: toast(
						"error",
						"Couldn't send test notification",
						failure === null ? "" : testSendFailureMessage(failure),
					),
		),
	CreatedDestination: ($) =>
		$.evolve({ destinationDialog: null }).run(toast("success", "Destination created")),
	ToastedFromDialog: ($, { type, title, description }) => $.run(toast(type, title, description)),
	ClickedConfirmDeleteDestination: ($) => {
		const id = $.model.confirmDeleteId
		return id === null || $.model.deletingDestinationIds.includes(id)
			? $.model
			: $.evolve({ deletingDestinationIds: (ids) => [...ids, id] }).run(
					DeleteDestination.make({ destinationId: id }),
				)
	},
	SucceededDeleteDestination: ($, { destinationId }) =>
		$.evolve({
			deletingDestinationIds: (ids) => withoutId(ids, destinationId),
			confirmDeleteId: null,
		}).run(toast("success", "Destination deleted")),
	FailedDeleteDestination: ($, { destinationId, failure }) =>
		$.evolve({ deletingDestinationIds: (ids) => withoutId(ids, destinationId) }).run(
			toast("error", "Couldn't delete destination", failure.message),
		),
	SucceededToggleMonitor: ($, { monitor }) =>
		$.evolve({ togglingMonitorIds: (ids) => withoutId(ids, monitor.id) }).run(
			toast("success", monitor.enabled ? "Monitor resumed" : "Monitor paused"),
		),
	FailedToggleMonitor: ($, { monitorId, failure }) =>
		$.evolve({ togglingMonitorIds: (ids) => withoutId(ids, monitorId) }).run(
			toast("error", "Couldn't update the monitor", failure.message),
		),
	ClickedConfirmDeleteMonitor: ($) => {
		const id = $.model.confirmDeleteMonitorId
		return id === null || $.model.deletingMonitorId !== null
			? $.model
			: $.evolve({ deletingMonitorId: id }).run(DeleteMonitor.make({ monitorId: id }))
	},
	SucceededDeleteMonitor: ($) =>
		$.evolve({ deletingMonitorId: null, confirmDeleteMonitorId: null }).run(
			toast("success", "Monitor deleted"),
		),
	FailedDeleteMonitor: ($, { failure }) =>
		$.evolve({ deletingMonitorId: null }).run(
			toast("error", "Couldn't delete the monitor", failure.message),
		),
	ClickedConfirmDeleteChain: ($) => {
		const id = $.model.confirmDeleteChainId
		return id === null || $.model.deletingChainId !== null
			? $.model
			: $.evolve({ deletingChainId: id, deleteChainError: null, isDeleteChainInUse: false }).run(
					DeleteChain.make({ chainId: id }),
				)
	},
	SucceededDeleteChain: ($) =>
		$.evolve({
			deletingChainId: null,
			confirmDeleteChainId: null,
			deleteChainError: null,
			isDeleteChainInUse: false,
		}).run(toast("success", "Escalation chain deleted")),
	// The dialog stays open on a refusal, saying which rules hold the chain; the chains are read
	// again (the delete invalidates them), so its message names a rule attached since.
	FailedDeleteChain: ($, { failure }) =>
		failure.code === CHAIN_IN_USE_CODE
			? $.evolve({ deletingChainId: null, isDeleteChainInUse: true, deleteChainError: null })
			: $.evolve({ deletingChainId: null, deleteChainError: failure.message }),
	ClickedConfirmDeleteSchedule: ($) => {
		const id = $.model.confirmDeleteScheduleId
		return id === null || $.model.deletingScheduleId !== null
			? $.model
			: $.evolve({ deletingScheduleId: id, deleteScheduleError: null }).run(
					DeleteSchedule.make({ scheduleId: id }),
				)
	},
	SucceededDeleteSchedule: ($) =>
		$.evolve({ deletingScheduleId: null, confirmDeleteScheduleId: null, deleteScheduleError: null }).run(
			toast("success", "Schedule deleted"),
		),
	FailedDeleteSchedule: ($, { scheduleId, failure }) => {
		const s = hubState($)
		return $.evolve({
			deletingScheduleId: null,
			deleteScheduleError:
				failure.code === SCHEDULE_IN_USE_CODE
					? scheduleInUseMessage(listOf(s.schedules), listOf(s.chains), scheduleId)
					: failure.message,
		})
	},
	// The save invalidates the silences, so the list reads them again.
	CreatedSilence: ($) =>
		$.evolve({ isSilenceDismissed: true }).run(
			DismissHubSheet.make({ href: hubHref($), id: SILENCE_SHEET }),
			toast("success", "Alerts silenced"),
		),
	ClickedEndSilence: ($, { silenceId }) =>
		$.model.endingSilenceIds.includes(silenceId)
			? $.model
			: $.evolve({ endingSilenceIds: (ids) => [...ids, silenceId] }).run(
					EndSilence.make({ silenceId }),
				),
	// A scheduled silence comes back cancelled: its window collapses to one instant.
	SucceededEndSilence: ($, { silence }) =>
		$.evolve({ endingSilenceIds: (ids) => withoutId(ids, silence.id) }).run(
			toast("success", isCancelledSilence(silence) ? "Silence cancelled" : "Silence ended"),
		),
	FailedEndSilence: ($, { silenceId, failure }) =>
		$.evolve({ endingSilenceIds: (ids) => withoutId(ids, silenceId) }).run(
			toast("error", "Couldn't end silence", failure.message),
		),
	SavedWindow: ($, { isNew }) =>
		$.evolve({ windowDialog: null }).run(
			toast("success", isNew ? "Maintenance window created" : "Maintenance window saved"),
		),
	ClickedToggleWindow: ($, { windowId }) => {
		const window = Arr.findFirst(listOf(hubState($).windows), (candidate) => candidate.id === windowId)
		return Option.isNone(window) || $.model.togglingWindowIds.includes(windowId)
			? $.model
			: $.evolve({ togglingWindowIds: (ids) => [...ids, windowId] }).run(
					ToggleWindow.make({ windowId, enabled: !window.value.enabled }),
				)
	},
	SucceededToggleWindow: ($, { window }) =>
		$.evolve({ togglingWindowIds: (ids) => withoutId(ids, window.id) }).run(
			toast("success", window.enabled ? "Maintenance window enabled" : "Maintenance window disabled"),
		),
	FailedToggleWindow: ($, { windowId, failure }) =>
		$.evolve({ togglingWindowIds: (ids) => withoutId(ids, windowId) }).run(
			toast("error", "Couldn't update the maintenance window", failure.message),
		),
	ClickedConfirmDeleteWindow: ($) => {
		const id = $.model.confirmDeleteWindowId
		return id === null || $.model.deletingWindowId !== null
			? $.model
			: $.evolve({ deletingWindowId: id }).run(DeleteWindow.make({ windowId: id }))
	},
	SucceededDeleteWindow: ($) =>
		$.evolve({ deletingWindowId: null, confirmDeleteWindowId: null }).run(
			toast("success", "Maintenance window deleted"),
		),
	FailedDeleteWindow: ($, { failure }) =>
		$.evolve({ deletingWindowId: null }).run(
			toast("error", "Couldn't delete the maintenance window", failure.message),
		),
}
