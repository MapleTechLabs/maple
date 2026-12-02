// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Google Cloud card's update, as `update-gcp` and `update-gcp-configure`: the band's filter,
 * the connection menus, removal and cleanup reminders, and every step of the configure wizard.
 */
import { Command } from "@effect/ui"
import { Array as Arr } from "effect"
import { gcpInfraHref, gcpLogsHref } from "../../../../page/infra-integrations/gcp/integration/update-gcp"
import { flagsOf } from "../../../../page/infra-integrations/gcp/integration/gcp-configure"
import { chooseChanges } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-derive"
import { disconnectSpec } from "../../../../page/integrations/disconnect"
import { Navigate } from "../../../app-requests"
import { TrackIntegration } from "../detail/detail-commands"
import { canManageOf, ProviderCardEvents } from "../detail/provider-card"
import {
	connectorsOf,
	type Impl,
	metricsAvailableOf,
	nowOf,
	configureFor,
	openConfigure,
	reread,
	save,
	shownOf,
	toast,
	toMethod,
	withConfigure,
	writeRemoved,
} from "./gcp-def"
import { gcpFlowUpdate, toggledNewCollect } from "./gcp-flow-update"
import { GcpCardMessage as Msg } from "./gcp-model"
import { ConfirmGcpRemoval, CopyGcpPrompt, DeleteGcpConnector, RetryGcpScripts } from "./gcp-queries"
import { cleanupEntry, enteredApply, findConnector, toggledCollect, toggledRuntime } from "./gcp-rules"

export const gcpUpdate: Impl["update"] = {
	TickedRefresh: ($, { nowMs }) => $.evolve({ clockMs: nowMs }).run(reread),
	CompletedReadRemoved: ($, { removed }) => $.evolve({ removed }),
	ChangedWorkloadFilter: ($, { value }) => $.evolve({ workloadFilter: value }),
	PickedConnectionAction: ($, { id, action }) => {
		const connector = findConnector(connectorsOf($.queries), id)
		if (connector === undefined) return $
		if (action === "logs" || action === "infra")
			return $.run(
				Navigate.make({
					url: action === "logs" ? gcpLogsHref(connector) : gcpInfraHref(connector),
					isReplace: false,
				}),
			)
		if (!canManageOf($.props)) return $
		return action === "configure"
			? openConfigure($, id, "choose")
			: $.evolve({ disconnect: { id, isScriptShown: false, isPending: false } })
	},
	ClosedDisconnect: ($) => ($.model.disconnect?.isPending === true ? $ : $.evolve({ disconnect: null })),
	ConfirmedDisconnect: ($) => {
		const disconnect = $.model.disconnect
		const connector =
			disconnect === null ? undefined : findConnector(connectorsOf($.queries), disconnect.id)
		if (disconnect === null || connector === undefined || disconnect.isPending) return $
		const entry = cleanupEntry(connector)
		return $.evolve({ disconnect: { ...disconnect, isPending: true } }).run(
			DeleteGcpConnector.make({ id: connector.id }).pipe(
				Command.match({
					onSuccess: (cleanupScript) =>
						Msg.CompletedDisconnect({ entry, cleanupScript, error: null }),
					onFailure: (error) =>
						Msg.CompletedDisconnect({ entry, cleanupScript: null, error: error.message }),
				}),
			),
		)
	},
	// Kept for its cleanup script unless the last run removed everything; the dialog closes on success.
	CompletedDisconnect: ($, { entry, cleanupScript, error }) => {
		const disconnect = $.model.disconnect
		if (error !== null || cleanupScript === null)
			return $.evolve({
				disconnect: disconnect === null ? null : { ...disconnect, isPending: false },
			}).run(toast("error", disconnectSpec("gcp").error, error ?? ""))
		const removed = entry === null ? $.model.removed : [...$.model.removed, { ...entry, cleanupScript }]
		return $.evolve({ disconnect: null, removed })
			.run(
				writeRemoved($, removed),
				TrackIntegration.make({ event: "integration_disconnected", provider: "gcp" }),
			)
			.emit(
				entry !== null && entry.id === ($.props.focusId ?? null)
					? ProviderCardEvents.RemovedFocus()
					: ProviderCardEvents.WroteSource(),
			)
	},
	// The source page's Delete: its own connector's removal, while it is still connected.
	RequestedRemoval: ($) => {
		const focusId = $.props.focusId ?? null
		const opened = $.emit(ProviderCardEvents.OpenedRemoval())
		const connector = focusId === null ? undefined : findConnector(connectorsOf($.queries), focusId)
		return connector === undefined || $.model.disconnect?.isPending === true
			? opened
			: opened.evolve({ disconnect: { id: connector.id, isScriptShown: false, isPending: false } })
	},
	ClickedScriptToggle: ($) =>
		$.model.disconnect === null
			? $
			: $.evolve({
					disconnect: { ...$.model.disconnect, isScriptShown: !$.model.disconnect.isScriptShown },
				}),
	ClickedScriptRetry: ($) => $.run(RetryGcpScripts.make({})),
	ClickedDismissCleanup: ($, { id }) => $.evolve({ dismissingId: id }),
	ClosedDismiss: ($) => $.evolve({ dismissingId: null }),
	ConfirmedDismiss: ($) => {
		const removed = Arr.filter($.model.removed, (entry) => entry.id !== $.model.dismissingId)
		return $.evolve({ removed, dismissingId: null }).run(writeRemoved($, removed))
	},
	ClickedConfigure: ($, { id, stage }) => openConfigure($, id, stage),
	ClosedConfigure: ($) => $.evolve({ configure: null }),
	// `/sources/new`'s new connection flips its own flags until it is created.
	ToggledCollect: ($, { capability }) =>
		$.model.draft !== null && $.model.draft.created === null
			? toggledNewCollect($, capability)
			: withConfigure($, (configure) =>
					toggledCollect(configure, capability, metricsAvailableOf($.queries)),
				),
	// A connection's switch: its data step opens with the flip drafted, so saving goes the usual way.
	ToggledFeature: ($, { id, capability }) => {
		const opened = configureFor($, id, "choose")
		return opened === null
			? $
			: $.evolve({
					configure: toggledCollect(opened, capability, metricsAvailableOf($.queries)),
					configureOpens: opened.opens,
				})
	},
	ClickedLogFilter: ($) => withConfigure($, (configure) => ({ isFilterOpen: !configure.isFilterOpen })),
	ChangedFilterMode: ($, { value }) =>
		withConfigure($, (configure) => ({ filter: { ...configure.filter, keep: value === "keep" } })),
	ClickedForwardOutput: ($) =>
		withConfigure($, (configure) => ({ filter: { ...configure.filter, runtimes: [] } })),
	ClickedUseOpenTelemetry: ($) =>
		withConfigure($, (configure) => ({ filter: { ...configure.filter, runtimes: null } })),
	ToggledRuntime: ($, { runtime }) => withConfigure($, (configure) => toggledRuntime(configure, runtime)),
	// Unchanged leads on; a change that acts in Maple at once asks first; any other saves.
	ClickedChooseApply: ($) => {
		const configure = $.model.configure
		const connector = shownOf($)
		if (configure === null || connector === undefined || configure.isSaving) return $
		const { changed, immediate } = chooseChanges(connector, configure.chooseFlags)
		if (changed.length === 0) return toMethod($, true)
		return immediate.length > 0 ? withConfigure($, () => ({ isConfirmOpen: true })) : save($)
	},
	ClosedConfirm: ($) =>
		withConfigure($, (configure) => (configure.isSaving ? {} : { isConfirmOpen: false })),
	ConfirmedSave: save,
	// A failed save keeps the confirmation open for a retry; a saved one leads into the Method step.
	CompletedUpdate: ($, { opens, flags, error }) => {
		const configure = $.model.configure
		const isCurrent = configure !== null && configure.opens === opens
		const freed = configure === null ? null : { ...configure, isSaving: false }
		if (error !== null || !isCurrent || freed === null) {
			const settled = $.evolve({ isWriting: false, configure: freed })
			return error !== null && isCurrent
				? settled.run(toast("error", "Couldn't save the change", error))
				: settled
		}
		return $.evolve({
			isWriting: false,
			configure: {
				...freed,
				asked: flags,
				isConfirmOpen: false,
				connectionStage: "method",
				rerun: false,
				opened: null,
			},
		})
	},
	// From the Set up step the Method step again; from the Method step the data step, drafted afresh.
	ClickedRunEdit: ($) => {
		const configure = $.model.configure
		const connector = shownOf($)
		if (configure === null || connector === undefined) return $
		return configure.opened !== null
			? withConfigure($, () => ({ opened: null, connectionStage: "method" }))
			: withConfigure($, () => ({
					connectionStage: "choose",
					chooseFlags: flagsOf(connector),
					isConfirmOpen: false,
				}))
	},
	ClickedScriptExpand: ($) =>
		withConfigure($, (configure) => ({ isScriptExpanded: !configure.isScriptExpanded })),
	ClickedMethod: ($, { method }) => withConfigure($, () => ({ method })),
	ClickedMethodContinue: ($) => {
		const configure = $.model.configure
		if (configure === null || configure.opened !== null) return $
		const saved = findConnector(connectorsOf($.queries), configure.id)
		const shown = shownOf($)
		if (saved === undefined || shown === undefined) return $
		return $.evolve({
			configure: enteredApply(configure, saved, shown, nowOf($), configure.rerun ?? true),
		})
	},
	// One console step open at a time; the open one closes on its own click.
	ClickedManualStep: ($, { title, firstTitle }) =>
		withConfigure($, (configure) => {
			const open = configure.isManualTouched ? configure.manualOpen : firstTitle
			return { manualOpen: open === title ? null : title, isManualTouched: true }
		}),
	ClickedCopyPrompt: ($, { prompt }) =>
		withConfigure($, () => ({ isPromptShown: true, promptCopied: null })).run(
			CopyGcpPrompt.make({ text: prompt }).pipe(
				Command.map((isCopied) => Msg.CompletedPromptCopy({ isCopied })),
			),
		),
	CompletedPromptCopy: ($, { isCopied }) => withConfigure($, () => ({ promptCopied: isCopied })),
	ClickedPromptBack: ($) => withConfigure($, () => ({ isPromptShown: false })),
	// "I've removed them": recorded on the admin's word; the status is read again with it.
	ClickedConfirmRemoval: ($) => {
		const configure = $.model.configure
		const connector = shownOf($)
		if (configure === null || connector === undefined || configure.isConfirmingRemoval) return $
		return withConfigure($, () => ({ isConfirmingRemoval: true })).run(
			ConfirmGcpRemoval.make({ id: connector.id }).pipe(
				Command.match({
					onSuccess: () => Msg.CompletedConfirmRemoval({ error: null }),
					onFailure: (error) => Msg.CompletedConfirmRemoval({ error: error.message }),
				}),
			),
		)
	},
	CompletedConfirmRemoval: ($, { error }) => {
		const settled = withConfigure($, () => ({ isConfirmingRemoval: false }))
		return error === null ? settled : settled.run(toast("error", "Couldn't record the removal", error))
	},
	ClickedRetry: ($) => $.emit(ProviderCardEvents.ClickedRetryStatus({ name: "gcp" })),
	...gcpFlowUpdate,
}
