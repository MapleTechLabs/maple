// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The hub's dialogs: the delete confirmations, and the destination, silence and maintenance window forms. */
import type { Html } from "@effect/ui/html"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Array as Arr, Option } from "effect"
import { isClerkAuthEnabled } from "../../../../platform/auth-mode"
import { DestinationDialogNoDeps } from "../../../kit/destination-dialog/DestinationDialog"
import { MaintenanceDialogNoDeps } from "../maintenance-dialog/MaintenanceDialog"
import { NO_CHIPS } from "../silence-dialog/form"
import { SilenceDialogNoDeps } from "../silence-dialog/SilenceDialog"
import {
	DELETE_DESTINATION_DIALOG_ID,
	DELETE_MONITOR_DIALOG_ID,
	DELETE_WINDOW_DIALOG_ID,
	SILENCE_SHEET,
	WINDOW_DIALOG_ID,
} from "./def"
import { silenceSuggestionsOf } from "./derive"
import { HubMessage as Msg } from "./messages"
import { canManageAlerts, type HubState, listOf } from "./state"
import { deleteChainDialog } from "./view-chains"
import { deleteScheduleDialog } from "./view-oncall"

type H = Html.H<Msg>

const SILENCE_DIALOG_ID = "alerts-silence"
const DESTINATION_DIALOG_ID = "alerts-destination"

const nameOf = <A extends { readonly id: string; readonly name: string }>(
	rows: ReadonlyArray<A>,
	id: string | null,
	fallback: string,
): string =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(rows, (row) => row.id === id),
			(row) => row.name,
		),
		() => fallback,
	)

const deleteDestinationDialog = (h: H, s: HubState) => {
	const id = s.model.confirmDeleteId
	return ConfirmDialog(h, {
		id: DELETE_DESTINATION_DIALOG_ID,
		open: id !== null,
		onClose: Msg.ClosedDeleteDialog(),
		title: `Delete ${nameOf(s.destinationRows, id, "destination")}?`,
		description: "Alert rules will stop notifying this destination. This cannot be undone.",
		confirmLabel: "Delete destination",
		isPending: id !== null && s.model.deletingDestinationIds.includes(id),
		onConfirm: Msg.ClickedConfirmDeleteDestination(),
	})
}

const deleteMonitorDialog = (h: H, s: HubState) =>
	ConfirmDialog(h, {
		id: DELETE_MONITOR_DIALOG_ID,
		open: s.model.confirmDeleteMonitorId !== null,
		onClose: Msg.ClosedDeleteDialog(),
		title: `Delete ${nameOf(listOf(s.monitors), s.model.confirmDeleteMonitorId, "monitor")}?`,
		description:
			"Maple stops checking it and its incidents close. Recorded check traces stay. This cannot be undone.",
		confirmLabel: "Delete monitor",
		isPending: s.model.deletingMonitorId !== null,
		onConfirm: Msg.ClickedConfirmDeleteMonitor(),
	})

/** "Delete {window}?": ends a running occurrence and drops the ones ahead. */
const deleteWindowDialog = (h: H, s: HubState) =>
	ConfirmDialog(h, {
		id: DELETE_WINDOW_DIALOG_ID,
		open: s.model.confirmDeleteWindowId !== null,
		onClose: Msg.ClosedDeleteDialog(),
		title: `Delete ${nameOf(listOf(s.windows), s.model.confirmDeleteWindowId, "maintenance window")}?`,
		description:
			"An occurrence in progress ends now and the ones ahead are dropped. Past occurrences stay listed as ended silences.",
		confirmLabel: "Delete window",
		isPending: s.model.deletingWindowId !== null,
		onConfirm: Msg.ClickedConfirmDeleteWindow(),
	})

/**
 * The silence panel follows `?sheet=silence` on the Silences section, once the clock is read (the
 * form checks its end against it), for a viewer who may save, until it closes itself.
 */
export const isSilenceOpen = (s: HubState): boolean =>
	s.props.search.sheet === SILENCE_SHEET &&
	s.props.tab === "silences" &&
	s.model.nowMs !== null &&
	canManageAlerts(s) &&
	!s.model.isSilenceDismissed

export const HubDialogs = (h: H, s: HubState) => {
	const destination = s.model.destinationDialog
	const windowDialog = s.model.windowDialog
	const nowMs = s.model.nowMs
	return [
		deleteDestinationDialog(h, s),
		deleteMonitorDialog(h, s),
		deleteChainDialog(h, s),
		deleteScheduleDialog(h, s),
		deleteWindowDialog(h, s),
		destination !== null &&
			DestinationDialogNoDeps(h, {
				key: `${DESTINATION_DIALOG_ID}-${s.model.openings}`,
				props: {
					id: DESTINATION_DIALOG_ID,
					open: true,
					orgId: s.props.context.orgId,
					grants: s.grants,
					isEmailAvailable: isClerkAuthEnabled,
					form: destination.form,
					editingId: destination.editingId,
					isProviderLocked: false,
				},
				onEmit: (event) =>
					event._tag === "Closed"
						? Msg.ClosedDestinationDialog()
						: event._tag === "Created"
							? Msg.CreatedDestination()
							: Msg.ToastedFromDialog({
									type: event.type,
									title: event.title,
									description: event.description,
								}),
			}),
		isSilenceOpen(s) &&
			nowMs !== null &&
			SilenceDialogNoDeps(h, {
				key: `${SILENCE_DIALOG_ID}-${s.model.openings}`,
				props: {
					id: SILENCE_DIALOG_ID,
					open: true,
					scope: NO_CHIPS,
					timeZone: s.props.context.timeZone,
					nowMs,
					suggestions: silenceSuggestionsOf(
						s.rules,
						s.namespaces._tag === "Loaded" ? s.namespaces.value : null,
					),
				},
				onEmit: (event) =>
					event._tag === "Closed"
						? Msg.ClosedSilenceDialog()
						: event._tag === "Created"
							? Msg.CreatedSilence()
							: Msg.ToastedFromDialog({
									type: "error",
									title: "Couldn't silence alerts",
									description: event.message,
								}),
			}),
		windowDialog !== null &&
			nowMs !== null &&
			MaintenanceDialogNoDeps(h, {
				key: `${WINDOW_DIALOG_ID}-${s.model.openings}`,
				props: {
					id: WINDOW_DIALOG_ID,
					open: true,
					window: windowDialog.window,
					nowMs,
					timeZone: s.props.context.timeZone,
					rules: s.rules === null ? null : Arr.map(s.rules, ({ id, name }) => ({ id, name })),
				},
				onEmit: (event) =>
					event._tag === "Closed"
						? Msg.ClosedWindowDialog()
						: Msg.SavedWindow({ isNew: event.isNew }),
			}),
	]
}
