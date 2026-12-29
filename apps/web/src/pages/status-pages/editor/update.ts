/** The status page editor's init and update. */
import { STATUS_PAGE_PRESET_DEFAULTS } from "@maple/domain/status-page"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { STATUS_PAGE_BASE_URL } from "../api"
import { historyFrom } from "../preview-model"
import * as A from "./access"
import {
	ComputeEditorOrgKey,
	FetchEditorPreview,
	ReadEditorClock,
	RetryEditorReads,
	RefreshEditorCustomDomain,
	RefreshEditorReads,
} from "./commands-local"
import * as C from "./components"
import {
	closePanel,
	pickPageMenuItem,
	previewDraftOf,
	readLocation,
	schedulePreview,
	selectFromPreview,
} from "./core"
import type { EditorHandlers, EditorImpl } from "./def"
import * as D from "./domain-json"
import * as I from "./incidents"
import { editorInitial } from "./model"
import { ctxOf, errorToast, out, stepWith } from "./step"
import { isFresh } from "./reads"
import * as S from "./settings"

export const editorInit: EditorImpl["init"] = ($) =>
	$.set(editorInitial(STATUS_PAGE_BASE_URL)).run(
		ReadEditorClock.make({}),
		ComputeEditorOrgKey.make({ orgId: $.props.context.orgId }),
	)

const readHandlers = {
	ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
	ComputedOrgKey: ($, { orgKey }) => $.evolve({ orgKey }),
	ReadLocation: ($, { tab, section }) => stepWith($, (c) => readLocation(c, tab, section)),
	// Each fresh read re-reads the clock, so "published 2m ago" never runs ahead. A fresh page
	// read replaces what the last write answered; the preview's history waits on the page.
	ChangedPage: ($) => {
		if (!isFresh($.queries.page)) return $.model
		const settled = { ...$.model, savedPage: null }
		const awaitsHistory = settled.previewShown === 0 && AsyncResult.isSuccess($.queries.components)
		const scheduled = awaitsHistory ? schedulePreview({ ...ctxOf($), model: settled }) : out(settled)
		return $.set(scheduled.model).run(ReadEditorClock.make({}), ...scheduled.run)
	},
	// New components mean new monitors to show history for: the preview reads it again.
	ChangedComponents: ($) =>
		isFresh($.queries.components)
			? stepWith($, (c) => schedulePreview({ ...c, model: { ...c.model, savedComponents: null } }))
			: $.model,
	ChangedIncidents: ($) =>
		isFresh($.queries.incidents)
			? $.evolve({ createdIncident: null }).run(ReadEditorClock.make({}))
			: $.model,
	ChangedDomain: ($) => (isFresh($.queries.customDomain) ? $.evolve({ savedDomain: null }) : $.model),
	// Only a fresh read may rebase the JSON draft after a conflict.
	ChangedConfig: ($) => (isFresh($.queries.config) ? $.set(D.rebaseJsonDraft(ctxOf($))) : $.model),
	ClickedRetry: ($) => $.run(RetryEditorReads.make({})),
	ClickedRetryCustomDomain: ($) => $.run(RefreshEditorReads.make({})),
	TickedCustomDomainPoll: ($) => $.run(RefreshEditorCustomDomain.make({})),
	PickedPageMenuItem: ($, { value }) => stepWith($, (c) => pickPageMenuItem(c, value)),
	ElapsedPreviewDebounce: ($, { generation }) =>
		generation !== $.model.previewGeneration
			? $.model
			: Option.match(previewDraftOf(ctxOf($)), {
					onNone: () => $.model,
					onSome: (draft) => $.run(FetchEditorPreview.make({ generation, draft })),
				}),
	SucceededFetchPreview: ($, { generation, draft, snapshot }) =>
		generation < $.model.previewShown
			? $.model
			: $.evolve({ previewShown: generation, previewHistory: historyFrom(draft, snapshot) }),
	// History is a nicety: a failed read keeps the last bars rather than blanking the page.
	FailedFetchPreview: ($) => $.model,
	ReceivedPreviewSelection: ($, { kind, id }) => stepWith($, (c) => selectFromPreview(c, kind, id)),
	// A second click on the open component closes it.
	ClickedComponent: ($, { componentId }) =>
		stepWith($, (c) =>
			C.leaveComponent(
				c,
				c.model.panel?._tag === "Component" && c.model.panel.componentId === componentId
					? { _tag: "Close" }
					: { _tag: "Open", componentId, isRevealed: false },
			),
		),
	ClickedIncident: ($, { incidentId }) => stepWith($, (c) => I.selectIncident(c, incidentId)),
	// The sheet closed itself (Escape, backdrop, close button), unless a write in it is in flight.
	RequestedCloseSheet: ($) =>
		$.model.isAddingComponents || $.model.addPicker.isCreatingMonitor
			? $.model
			: $.evolve({ panel: null }),
	PressedEscape: ($) => stepWith($, closePanel),
} satisfies Partial<EditorHandlers>

const componentHandlers = {
	ChangedComponentField: ($, { field, value }) =>
		stepWith($, (c) => {
			const changed = C.changeComponent(c, field, value)
			return field === "monitorId" ? schedulePreview({ ...c, model: changed.model }) : changed
		}),
	ToggledComponentUptime: ($) => stepWith($, C.toggleComponentUptime),
	SearchedGroup: ($, { query }) => $.evolve({ groupQuery: query }),
	PickedGroup: ($, { group }) => stepWith($, (c) => C.pickGroup(c, group)),
	ClickedSaveMonitors: ($) => stepWith($, C.saveMonitors),
	ClickedDiscardMonitors: ($) => stepWith($, C.discardMonitors),
	SucceededSaveComponent: ($, { component }) => stepWith($, (c) => C.savedComponent(c, component)),
	FailedSaveComponent: ($, { failure }) => stepWith($, (c) => C.failedSaveComponent(c, failure)),
	ClickedConfirmDiscardComponent: ($) => stepWith($, C.confirmDiscardComponent),
	RequestedCloseDiscard: ($) => $.evolve({ isDiscardOpen: false }),
	DroppedComponent: ($, { componentId, index }) =>
		stepWith($, (c) => C.moveComponent(c, componentId, index)),
	PressedMoveComponent: ($, { componentId, offset }) =>
		stepWith($, (c) => C.nudgeComponent(c, componentId, offset)),
	DroppedGroup: ($, { group, index }) => stepWith($, (c) => C.moveGroup(c, group, index)),
	PressedMoveGroup: ($, { group, offset }) => stepWith($, (c) => C.nudgeGroup(c, group, offset)),
	SucceededReorder: ($) => stepWith($, C.reordered),
	FailedReorder: ($, { failure }) => $.evolve({ isSavingOrder: false, orderFailure: failure }),
	ClickedDeleteComponent: ($, { componentId }) => stepWith($, (c) => C.askDeleteComponent(c, componentId)),
	ClickedConfirmDeleteComponent: ($) => stepWith($, C.confirmDeleteComponent),
	// Held open while the delete is in flight.
	RequestedCloseDeleteComponent: ($) =>
		$.model.isDeletingComponent ? $.model : $.evolve({ isDeleteComponentOpen: false }),
	SucceededDeleteComponent: ($) => stepWith($, C.deletedComponent),
	FailedDeleteComponent: ($, { failure }) =>
		$.evolve({ isDeletingComponent: false }).run(errorToast("Couldn't remove the component", failure)),
	ClickedAddComponent: ($) => stepWith($, (c) => C.leaveComponent(c, { _tag: "Add" })),
	GotAddPickerMessage: ($, { message }) => stepWith($, (c) => C.addPickerStep(c, message)),
	SucceededCreateMonitor: ($, { session, monitor }) =>
		stepWith($, (c) => C.addMonitorCreated(c, session, monitor)),
	FailedCreateMonitor: ($, { session, failure }) =>
		stepWith($, (c) => C.addMonitorFailed(c, session, failure)),
	ClickedSubmitAdd: ($) => stepWith($, C.submitAdd),
	SucceededAddComponents: ($, { session, added }) =>
		stepWith($, (c) => C.addedComponents(c, session, added)),
	FailedAddComponents: ($, { session, failure }) =>
		stepWith($, (c) => C.addComponentsFailed(c, session, failure)),
} satisfies Partial<EditorHandlers>

const incidentHandlers = {
	ClickedNewIncident: ($, { kind }) => stepWith($, (c) => I.openComposer(c, kind)),
	RequestedCloseCompose: ($) => stepWith($, (c) => I.closeIncidentDialog(c, "compose")),
	ClickedConfirmDiscardIncident: ($) =>
		$.model.discardingIncident === null
			? $.model
			: $.evolve({ ...I.closedDialog($.model.discardingIncident), discardingIncident: null }),
	RequestedCloseDiscardIncident: ($) => $.evolve({ discardingIncident: null }),
	ChangedIncidentKind: ($, { kind }) => stepWith($, (c) => I.changeIncidentKind(c, kind)),
	ChangedIncidentField: ($, { field, value }) => stepWith($, (c) => I.changeIncident(c, field, value)),
	ToggledIncidentComponent: ($, { componentId }) =>
		stepWith($, (c) => I.toggleIncidentComponent(c, componentId)),
	ChangedIncidentAutoComplete: ($, { autoComplete }) =>
		$.evolve({ incidentForm: { ...$.model.incidentForm, autoComplete } }),
	SubmittedIncidentWrite: ($) => stepWith($, I.reviewIncident),
	ClickedIncidentBack: ($) => stepWith($, I.backToIncidentWrite),
	SubmittedIncident: ($, { isPublished }) => stepWith($, (c) => I.submitIncident(c, isPublished)),
	SucceededCreateIncident: ($, { incident }) => stepWith($, (c) => I.createdIncident(c, incident)),
	FailedCreateIncident: ($, { failure }) => stepWith($, (c) => I.createIncidentFailed(c, failure)),
	ClickedPostUpdate: ($, { incidentId, isResolving }) =>
		stepWith($, (c) => I.openUpdate(c, incidentId, isResolving)),
	RequestedCloseUpdate: ($) => stepWith($, (c) => I.closeIncidentDialog(c, "update")),
	ChangedUpdateField: ($, { field, value }) => stepWith($, (c) => I.changeUpdate(c, field, value)),
	SubmittedUpdateWrite: ($) => stepWith($, I.reviewUpdate),
	ClickedUpdateBack: ($) => stepWith($, I.backToUpdateWrite),
	SubmittedUpdate: ($) => stepWith($, I.submitUpdate),
	SucceededPostUpdate: ($, { incident }) => stepWith($, (c) => I.postedUpdate(c, incident)),
	FailedPostUpdate: ($, { failure }) => stepWith($, (c) => I.postUpdateFailed(c, failure)),
	ClickedPublishIncident: ($, { incidentId }) => stepWith($, (c) => I.publishIncident(c, incidentId)),
	SucceededPublishIncident: ($, { incident }) => stepWith($, (c) => I.publishedIncident(c, incident)),
	FailedPublishIncident: ($, { incidentId, failure }) =>
		stepWith($, (c) => I.publishIncidentFailed(c, incidentId, failure)),
	ClickedEditIncident: ($, { incidentId }) => stepWith($, (c) => I.openIncidentEdit(c, incidentId)),
	RequestedCloseEditIncident: ($) => stepWith($, (c) => I.closeIncidentDialog(c, "edit")),
	ChangedIncidentEditField: ($, { field, value }) =>
		stepWith($, (c) => I.changeIncidentEdit(c, field, value)),
	ToggledIncidentEditComponent: ($, { componentId }) =>
		stepWith($, (c) => I.toggleIncidentEditComponent(c, componentId)),
	ChangedIncidentEditAutoComplete: ($, { autoComplete }) =>
		stepWith($, (c) => I.changeIncidentEditAutoComplete(c, autoComplete)),
	SubmittedIncidentEdit: ($) => stepWith($, I.submitIncidentEdit),
	SucceededSaveIncident: ($, { incident }) => stepWith($, (c) => I.savedIncident(c, incident)),
	FailedSaveIncident: ($, { failure }) => stepWith($, (c) => I.saveIncidentFailed(c, failure)),
	ClickedDeleteIncident: ($, { incidentId }) => stepWith($, (c) => I.askDeleteIncident(c, incidentId)),
	ClickedConfirmDeleteIncident: ($) => stepWith($, I.confirmDeleteIncident),
	RequestedCloseDeleteIncident: ($) =>
		$.model.isDeletingIncident ? $.model : $.evolve({ isDeleteIncidentOpen: false }),
	SucceededDeleteIncident: ($, { incidentId }) => stepWith($, (c) => I.deletedIncident(c, incidentId)),
	FailedDeleteIncident: ($, { failure }) => stepWith($, (c) => I.deleteIncidentFailed(c, failure)),
} satisfies Partial<EditorHandlers>

const settingsHandlers = {
	ChangedSetting: ($, { field, value }) => stepWith($, (c) => S.changeSetting(c, field, value)),
	ToggledPoweredBy: ($) => stepWith($, S.togglePoweredBy),
	ClickedPickBrandingImage: ($, { field }) => stepWith($, (c) => S.pickBrandingImage(c, field)),
	DraggedOverBrandingImage: ($, { field }) => $.evolve({ brandingDrag: field }),
	LeftBrandingImage: ($) => $.evolve({ brandingDrag: null }),
	ClickedEditBrandingImage: ($, { field }) => stepWith($, (c) => S.editBrandingImage(c, field)),
	RequestedCloseBranding: ($) => $.evolve({ isBrandingOpen: false }),
	ChangedBrandingLink: ($, { value }) => $.evolve({ brandingLink: value }),
	SubmittedBrandingLink: ($) => stepWith($, S.submitBrandingLink),
	PickedBrandingImage: ($, { field, files }) => stepWith($, (c) => S.takeBrandingImage(c, field, files)),
	CompletedReadBrandingImage: ($, { field, read, dataUrl }) =>
		stepWith($, (c) => S.readBrandingImage(c, field, read, dataUrl)),
	ClickedRemoveBrandingImage: ($, { field }) => stepWith($, (c) => S.removeBrandingImage(c, field)),
	PickedThemePreset: ($, { preset }) =>
		stepWith($, (c) => S.changeTheme(c, { preset, ...STATUS_PAGE_PRESET_DEFAULTS[preset] })),
	PickedThemeAppearance: ($, { appearance }) => stepWith($, (c) => S.changeTheme(c, { appearance })),
	ChangedThemeColor: ($, { field, value }) => stepWith($, (c) => S.changeTheme(c, { [field]: value })),
	PickedThemeRadius: ($, { radius }) => stepWith($, (c) => S.changeTheme(c, { radius })),
	PickedThemeFont: ($, { font }) => stepWith($, (c) => S.changeTheme(c, { font })),
	PickedPreviewScheme: ($, { scheme }) => $.evolve({ previewScheme: scheme }),
	PickedPreviewWidth: ($, { width }) => $.evolve({ previewWidth: width }),
	PickedPreviewState: ($, { state }) => $.evolve({ previewState: state }),
	ClickedDiscardSettings: ($) => stepWith($, S.discardSettings),
	ClickedSaveSettings: ($) => stepWith($, S.saveSettings),
	// Basic settings' Save goes on to Who can view once the fields saved; a failure stops there.
	SucceededSaveSettings: ($, { page }) =>
		stepWith($, (c) => {
			const saved = S.savedSettings({ ...c, model: { ...c.model, savesAccessNext: false } }, page)
			if (!c.model.savesAccessNext) return saved
			const access = A.saveAccess({ ...c, model: saved.model })
			return { model: access.model, run: [...saved.run, ...access.run] }
		}),
	FailedSaveSettings: ($, { failure, slug }) =>
		stepWith($, (c) =>
			S.saveSettingsFailed({ ...c, model: { ...c.model, savesAccessNext: false } }, failure, slug),
		),
	ClickedPublish: ($) => stepWith($, S.publish),
	SucceededPublish: ($, { result }) => stepWith($, (c) => S.published(c, result)),
	FailedPublish: ($, { failure }) => stepWith($, (c) => S.publishFailed(c, failure)),
	ClickedRotateToken: ($) => stepWith($, (c) => S.askBreakGlass(c, "rotate")),
	ClickedRevokeToken: ($) => stepWith($, (c) => S.askBreakGlass(c, "revoke")),
	ClickedConfirmBreakGlass: ($) => stepWith($, S.runBreakGlass),
	RequestedCloseBreakGlass: ($) =>
		$.model.isChangingBreakGlass ? $.model : $.evolve({ isBreakGlassOpen: false }),
	SucceededRotateToken: ($, { token }) => stepWith($, (c) => S.rotated(c, token)),
	FailedRotateToken: ($, { failure }) =>
		stepWith($, (c) => S.breakGlassFailed(c, "Couldn't issue a token", failure)),
	SucceededRevokeToken: ($, { page }) => stepWith($, (c) => S.revoked(c, page)),
	FailedRevokeToken: ($, { failure }) =>
		stepWith($, (c) => S.breakGlassFailed(c, "Couldn't revoke the token", failure)),
	ClickedDismissToken: ($) => $.evolve({ revealedToken: null }),
	PickedVisibility: ($, { visibility }) => stepWith($, (c) => A.pickVisibility(c, visibility)),
	ChangedPassword: ($, { value }) => stepWith($, (c) => A.changePassword(c, value)),
	ClickedDiscardAccess: ($) => stepWith($, A.discardAccess),
	ClickedSaveAccess: ($) => stepWith($, A.saveAccess),
	ClickedDiscardBasic: ($) =>
		stepWith($, (c) =>
			A.discardAccess({ ...c, model: { ...c.model, settingsEdits: null, settingsFailure: null } }),
		),
	ClickedSaveBasic: ($) =>
		stepWith($, (c) => {
			const settings = S.saveSettings(c)
			return settings.model.isSavingSettings
				? { ...settings, model: { ...settings.model, savesAccessNext: true } }
				: settings
		}),
	SucceededAccessChange: ($, { action, page }) => stepWith($, (c) => A.changedAccess(c, action, page)),
	FailedAccessChange: ($, { failure }) => stepWith($, (c) => A.accessFailed(c, failure)),
	ChangedCustomDomain: ($, { value }) => stepWith($, (c) => D.changeCustomDomain(c, value)),
	SubmittedCustomDomain: ($) => stepWith($, D.submitCustomDomain),
	SucceededSetCustomDomain: ($, { domain }) => stepWith($, (c) => D.savedCustomDomain(c, domain)),
	FailedSetCustomDomain: ($, { failure }) => stepWith($, (c) => D.setCustomDomainFailed(c, failure)),
	ClickedCheckCustomDomain: ($) => stepWith($, D.checkCustomDomain),
	SucceededCheckCustomDomain: ($, { domain }) => stepWith($, (c) => D.checkedCustomDomain(c, domain)),
	FailedCheckCustomDomain: ($, { failure }) =>
		stepWith($, (c) => D.domainActionFailed(c, "Couldn't check the domain", failure)),
	ClickedRemoveCustomDomain: ($) => $.evolve({ isRemoveDomainOpen: true }),
	ClickedConfirmRemoveCustomDomain: ($) => stepWith($, D.confirmRemoveCustomDomain),
	RequestedCloseRemoveDomain: ($) =>
		$.model.customDomainAction === "remove" ? $.model : $.evolve({ isRemoveDomainOpen: false }),
	SucceededRemoveCustomDomain: ($, { domain }) => stepWith($, (c) => D.removedCustomDomain(c, domain)),
	FailedRemoveCustomDomain: ($, { failure }) =>
		stepWith($, (c) => D.domainActionFailed(c, "Couldn't remove the domain", failure)),
	ClickedDeletePage: ($) => $.evolve({ isDeletePageOpen: true }),
	ClickedConfirmDeletePage: ($) => stepWith($, S.confirmDeletePage),
	RequestedCloseDeletePage: ($) =>
		$.model.isDeletingPage ? $.model : $.evolve({ isDeletePageOpen: false }),
	SucceededDeletePage: ($) => stepWith($, S.deletedPage),
	FailedDeletePage: ($, { failure }) => stepWith($, (c) => S.deletePageFailed(c, failure)),
	ClickedEditJson: ($) => stepWith($, D.editJson),
	ChangedJson: ($, { value }) => stepWith($, (c) => D.changeJson(c, value)),
	ClickedResetJson: ($) => stepWith($, D.editJson),
	ClickedCancelJson: ($) => stepWith($, D.cancelJson),
	ClickedApplyJson: ($) => stepWith($, D.applyJson),
	SucceededApplyJson: ($, { config }) => stepWith($, (c) => D.appliedJson(c, config)),
	FailedApplyJson: ($, { failure }) => stepWith($, (c) => D.applyJsonFailed(c, failure)),
} satisfies Partial<EditorHandlers>

export const editorUpdate: EditorHandlers = {
	...readHandlers,
	...componentHandlers,
	...incidentHandlers,
	...settingsHandlers,
}
