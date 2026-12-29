/** Incidents: the Post incident, Post update and Edit details dialogs, publishing a draft, deleting. */
import type {
	StatusPageComponentId,
	StatusPageComponentStatus,
	StatusPageIncidentId,
	StatusPageIncidentKind,
} from "@maple/domain"
import { StatusPageIncidentImpact, StatusPageIncidentStatus } from "@maple/domain"
import type { V2StatusPageIncident } from "@maple/domain/http/v2"
import { worstStatus } from "@maple/domain/status-page"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Equal, Option, Schema, String as Str } from "effect"
import { closingStatus, componentStatus, isOpenIncident } from "../model/shared/derive"
import {
	emptyIncidentForm,
	endedIssue,
	hasIncidentIssues,
	type IncidentEditField,
	incidentEditFormOf,
	incidentEditIssues,
	incidentEditPayload,
	incidentIssues,
	incidentPayload,
	type IncidentTextField,
	updateBodyLengthIssue,
	type UpdateForm,
	updateFormFor,
	updatePayload,
	updateStatusIssue,
	withMaintenanceStatus,
} from "../model/shared/form"
import { ReadEditorClock } from "./commands-local"
import {
	CreateEditorIncident,
	DeleteEditorIncident,
	PostEditorIncidentUpdate,
	PublishEditorIncident,
	SaveEditorIncident,
} from "./commands-writes"
import type { UpdateTextField } from "./messages"
import { type EditorModel, IncidentDialog } from "./model"
import { componentsOf, type Ctx, incidentsOf, monitorsOf, pageIdOf } from "./reads"
import { andRun, errorToast, out, type Out, toast } from "./step"

const decodeImpact = Schema.decodeUnknownOption(StatusPageIncidentImpact)
const decodeStatus = Schema.decodeUnknownOption(StatusPageIncidentStatus)

/** The clock as of now: a typed time is checked against it, so it must not be one read minutes ago. */
const nowOf = (c: Ctx): number => c.model.nowMs ?? 0

/** A typed time re-reads the clock, so the not-in-the-future check holds the time it was typed. */
const withClock = (step: Out): Out => andRun(step, ReadEditorClock.make({}))

const timeZoneOf = (c: Ctx): string => c.props.context.timeZone

const IMPACT_OF_STATUS = {
	operational: "minor",
	maintenance: "minor",
	degraded: "minor",
	partial_outage: "major",
	major_outage: "critical",
} as const satisfies Record<StatusPageComponentStatus, StatusPageIncidentImpact>

const findIncident = (c: Ctx, incidentId: StatusPageIncidentId) =>
	Arr.findFirst(incidentsOf(c), (row) => row.id === incidentId)

/**
 * The Post incident dialog on its write step, prefilled: the selected component, or else every
 * component visitors already see as not operational, with the impact their worst status suggests.
 */
export const openComposer = (c: Ctx, kind: StatusPageIncidentKind): Out => {
	const components = componentsOf(c)
	const statusOf = (component: (typeof components)[number]) =>
		componentStatus(component, monitorsOf(c), incidentsOf(c))
	const selected = c.model.panel?._tag === "Component" ? c.model.panel.componentId : null
	const affected =
		selected !== null
			? Arr.filter(components, (component) => component.id === selected)
			: Arr.filter(components, (component) => statusOf(component) !== "operational")
	const blank = emptyIncidentForm(kind)
	const componentIds = Arr.map(affected, (component) => component.id)
	const form =
		kind === "maintenance" || affected.length === 0
			? { ...blank, componentIds }
			: { ...blank, componentIds, impact: IMPACT_OF_STATUS[worstStatus(Arr.map(affected, statusOf))] }
	// The editor may have sat open: the window's checks and derived status read a fresh clock.
	return withClock(
		out({
			...c.model,
			incidentForm: form,
			composeStep: "write",
			incidentFailure: null,
			isComposeOpen: true,
		}),
	)
}

const isSending = (c: Ctx, dialog: IncidentDialog): boolean => {
	switch (dialog) {
		case "compose":
			return c.model.isCreatingIncident
		case "update":
			return c.model.updateForm._tag === "Posting"
		case "edit":
			return c.model.isSavingIncident
	}
}

/** What the Post incident dialog opens without, so any of it was typed. */
const TYPED_FIELDS = ["title", "body", "startedAt", "scheduledStart", "scheduledEnd"] as const

/** The dialog is open with something typed that no request is sending. */
const hasUnsentIn = (c: Ctx, dialog: IncidentDialog): boolean => {
	const { incidentEdit, incidentForm, openedUpdate, updateForm } = c.model
	if (isSending(c, dialog)) return false
	switch (dialog) {
		case "compose":
			return (
				c.model.isComposeOpen &&
				Arr.some(TYPED_FIELDS, (field) => Str.trim(incidentForm[field]) !== "")
			)
		case "update":
			return (
				c.model.isUpdateOpen &&
				updateForm._tag !== "Closed" &&
				openedUpdate !== null &&
				!Equal.equals(updateForm.form, openedUpdate)
			)
		case "edit":
			return (
				c.model.isEditIncidentOpen &&
				incidentEdit !== null &&
				!Option.exists(findIncident(c, incidentEdit.incidentId), (row) =>
					Equal.equals(incidentEditFormOf(row, timeZoneOf(c)), incidentEdit),
				)
			)
	}
}

/** Any open dialog holds words that were not sent: leaving the page would lose them. */
export const hasUnsentText = (c: Ctx): boolean =>
	Arr.some(IncidentDialog.literals, (dialog) => hasUnsentIn(c, dialog))

const CLOSED_DIALOG = {
	compose: { isComposeOpen: false },
	update: { isUpdateOpen: false },
	edit: { isEditIncidentOpen: false },
} as const satisfies Record<IncidentDialog, Partial<EditorModel>>

/** That dialog closed, with what was written in it; one under it stays. */
export const closedDialog = (dialog: IncidentDialog): Partial<EditorModel> => CLOSED_DIALOG[dialog]

/** Escape, the X, Cancel or a click outside: held while a request is out, asked about with words in it. */
export const closeIncidentDialog = (c: Ctx, dialog: IncidentDialog): Out =>
	isSending(c, dialog)
		? out(c.model)
		: out({
				...c.model,
				...(hasUnsentIn(c, dialog) ? { discardingIncident: dialog } : closedDialog(dialog)),
			})

/** Switching Incident and Maintenance keeps what was typed; only kind-specific defaults reset. */
export const changeIncidentKind = (c: Ctx, kind: StatusPageIncidentKind): Out => {
	const blank = emptyIncidentForm(kind)
	return out({
		...c.model,
		incidentForm: { ...c.model.incidentForm, kind, status: blank.status, impact: blank.impact },
	})
}

/** Impact and status arrive as select values; anything else is not one of theirs and is dropped. */
export const changeIncident = (c: Ctx, field: IncidentTextField, value: string): Out => {
	const form = c.model.incidentForm
	switch (field) {
		case "impact":
			return Option.match(decodeImpact(value), {
				onNone: () => out(c.model),
				onSome: (impact) => out({ ...c.model, incidentForm: { ...form, impact } }),
			})
		case "status":
			return Option.match(decodeStatus(value), {
				onNone: () => out(c.model),
				onSome: (status) => out({ ...c.model, incidentForm: { ...form, status } }),
			})
		case "startedAt":
		case "scheduledStart":
		case "scheduledEnd":
			return withClock(out({ ...c.model, incidentForm: { ...form, [field]: value } }))
		default:
			return out({ ...c.model, incidentForm: { ...form, [field]: value } })
	}
}

export const toggleIncidentComponent = (c: Ctx, componentId: StatusPageComponentId): Out => {
	const ids = c.model.incidentForm.componentIds
	return out({
		...c.model,
		incidentForm: {
			...c.model.incidentForm,
			componentIds: ids.includes(componentId)
				? Arr.filter(ids, (id) => id !== componentId)
				: [...ids, componentId],
		},
	})
}

/** Review is reached only with nothing missing; the footer names what is. */
export const reviewIncident = (c: Ctx): Out =>
	hasIncidentIssues(incidentIssues(c.model.incidentForm, timeZoneOf(c), nowOf(c)))
		? out(c.model)
		: out({
				...c.model,
				incidentForm: withMaintenanceStatus(c.model.incidentForm, timeZoneOf(c), nowOf(c)),
				composeStep: "review",
				incidentFailure: null,
			})

export const backToIncidentWrite = (c: Ctx): Out =>
	c.model.isCreatingIncident ? out(c.model) : out({ ...c.model, composeStep: "write" })

/** Sent from the review step only: Publish (or Schedule) or Save as draft. */
export const submitIncident = (c: Ctx, isPublished: boolean): Out => {
	const form = withMaintenanceStatus({ ...c.model.incidentForm, isPublished }, timeZoneOf(c), nowOf(c))
	const pageId = pageIdOf(c)
	return pageId === null ||
		c.model.isCreatingIncident ||
		c.model.composeStep !== "review" ||
		hasIncidentIssues(incidentIssues(form, timeZoneOf(c), nowOf(c)))
		? out(c.model)
		: out(
				{ ...c.model, incidentForm: form, isCreatingIncident: true, incidentFailure: null },
				CreateEditorIncident.make({ payload: incidentPayload(form, pageId, timeZoneOf(c)) }),
			)
}

/** A created incident closes the dialog and opens in the sheet. */
export const createdIncident = (c: Ctx, incident: V2StatusPageIncident): Out => {
	const noun = incident.kind === "incident" ? "Incident" : "Maintenance"
	return out(
		{
			...c.model,
			isCreatingIncident: false,
			isComposeOpen: false,
			panel: { _tag: "Incident", incidentId: incident.id },
			// Shown even while the incident list is read again.
			sheetIncident: incident,
			createdIncident: incident,
		},
		toast(
			"success",
			incident.published ? `${noun} published` : `${noun} saved as a draft`,
			incident.title,
		),
	)
}

/** A refused create stays on review with why. */
export const createIncidentFailed = (c: Ctx, incidentFailure: LoadFailure): Out =>
	out({ ...c.model, isCreatingIncident: false, incidentFailure })

/** Opens the incident in the sheet. */
export const selectIncident = (c: Ctx, incidentId: StatusPageIncidentId): Out =>
	Option.isSome(findIncident(c, incidentId))
		? out({ ...c.model, panel: { _tag: "Incident", incidentId } })
		: out(c.model)

/** The next status along, or the closing one when the API would refuse it (maintenance past its window). */
const allowedUpdateForm = (
	incident: V2StatusPageIncident,
	isResolving: boolean,
	nowMs: number,
): UpdateForm => {
	const form = updateFormFor(incident, isResolving)
	return updateStatusIssue(incident, form.status, nowMs) === null
		? form
		: { ...form, status: closingStatus(incident.kind) }
}

/** The Post update dialog on its write step: the next status along, or the closing one for Resolve. */
export const openUpdate = (c: Ctx, incidentId: StatusPageIncidentId, isResolving: boolean): Out => {
	const incident = Option.getOrUndefined(findIncident(c, incidentId))
	if (incident === undefined || !isOpenIncident(incident) || c.model.updateForm._tag === "Posting")
		return out(c.model)
	const form = allowedUpdateForm(incident, isResolving, nowOf(c))
	return out({
		...c.model,
		panel: { _tag: "Incident", incidentId },
		updateForm: { _tag: "Writing", form },
		openedUpdate: form,
		isUpdateOpen: true,
	})
}

/** Edits apply while the update is being written. */
export const changeUpdate = (c: Ctx, field: UpdateTextField, value: string): Out => {
	const state = c.model.updateForm
	if (state._tag !== "Writing") return out(c.model)
	const withForm = (form: UpdateForm): Out => out({ ...c.model, updateForm: { ...state, form } })
	if (field === "body") return withForm({ ...state.form, body: value })
	if (field === "endedAt") return withClock(withForm({ ...state.form, endedAt: value }))
	const incident = findIncident(c, state.form.incidentId)
	return Option.match(decodeStatus(value), {
		onNone: () => out(c.model),
		onSome: (status) =>
			Option.isSome(incident) && updateStatusIssue(incident.value, status, nowOf(c)) === null
				? withForm({ ...state.form, status })
				: out(c.model),
	})
}

/** Review is reached only with a message and an end time the API takes. */
export const reviewUpdate = (c: Ctx): Out => {
	const state = c.model.updateForm
	if (state._tag !== "Writing") return out(c.model)
	const incident = findIncident(c, state.form.incidentId)
	return Option.isNone(incident) ||
		Str.trim(state.form.body) === "" ||
		updateBodyLengthIssue(state.form.body) !== null ||
		endedIssue(state.form, incident.value.started_at, timeZoneOf(c), nowOf(c)) !== null
		? out(c.model)
		: out({ ...c.model, updateForm: { _tag: "Reviewing", form: state.form } })
}

/** Back to writing, from the review or a failed post; a post in flight holds what it sends. */
export const backToUpdateWrite = (c: Ctx): Out => {
	const state = c.model.updateForm
	return state._tag === "Reviewing" || state._tag === "Failed"
		? out({ ...c.model, updateForm: { _tag: "Writing", form: state.form } })
		: out(c.model)
}

export const submitUpdate = (c: Ctx): Out => {
	const state = c.model.updateForm
	return state._tag !== "Reviewing" && state._tag !== "Failed"
		? out(c.model)
		: out(
				{ ...c.model, updateForm: { _tag: "Posting", form: state.form } },
				PostEditorIncidentUpdate.make({
					incidentId: state.form.incidentId,
					payload: updatePayload(state.form, timeZoneOf(c)),
				}),
			)
}

/** A post landed: the dialog closes on the form as reviewed. */
export const postedUpdate = (c: Ctx, incident: V2StatusPageIncident): Out => {
	const state = c.model.updateForm
	if (state._tag !== "Posting") return out(c.model)
	return out(
		{ ...c.model, updateForm: { _tag: "Reviewing", form: state.form }, isUpdateOpen: false },
		toast(
			"success",
			isOpenIncident(incident)
				? "Update posted"
				: incident.kind === "incident"
					? "Incident resolved"
					: "Maintenance completed",
			incident.title,
		),
	)
}

/** A refused post stays on the review with why. */
export const postUpdateFailed = (c: Ctx, failure: LoadFailure): Out => {
	const state = c.model.updateForm
	return state._tag !== "Posting"
		? out(c.model)
		: out({ ...c.model, updateForm: { _tag: "Failed", form: state.form, failure } })
}

export const publishIncident = (c: Ctx, incidentId: StatusPageIncidentId): Out =>
	c.model.publishingIncidentIds.includes(incidentId)
		? out(c.model)
		: out(
				{ ...c.model, publishingIncidentIds: [...c.model.publishingIncidentIds, incidentId] },
				PublishEditorIncident.make({ incidentId }),
			)

const settlePublish = (c: Ctx, incidentId: StatusPageIncidentId) => ({
	...c.model,
	publishingIncidentIds: Arr.filter(c.model.publishingIncidentIds, (id) => id !== incidentId),
})

export const publishedIncident = (c: Ctx, incident: V2StatusPageIncident): Out =>
	out(settlePublish(c, incident.id), toast("success", "Draft published", incident.title))

export const publishIncidentFailed = (c: Ctx, incidentId: StatusPageIncidentId, failure: LoadFailure): Out =>
	out(settlePublish(c, incidentId), errorToast("Couldn't publish the draft", failure))

// DETAILS

const nounOf = (kind: StatusPageIncidentKind): string => (kind === "incident" ? "Incident" : "Maintenance")

/** The Edit details dialog on the incident as saved. */
export const openIncidentEdit = (c: Ctx, incidentId: StatusPageIncidentId): Out =>
	c.model.isSavingIncident
		? out(c.model)
		: Option.match(findIncident(c, incidentId), {
				onNone: () => out(c.model),
				onSome: (incident) =>
					out({
						...c.model,
						panel: { _tag: "Incident", incidentId },
						incidentEdit: incidentEditFormOf(incident, timeZoneOf(c)),
						incidentEditFailure: null,
						isEditIncidentOpen: true,
					}),
			})

/** Edits apply until the save is sent; impact arrives as a select value. */
export const changeIncidentEdit = (c: Ctx, field: IncidentEditField, value: string): Out => {
	const form = c.model.incidentEdit
	if (form === null || c.model.isSavingIncident) return out(c.model)
	return field === "impact"
		? Option.match(decodeImpact(value), {
				onNone: () => out(c.model),
				onSome: (impact) => out({ ...c.model, incidentEdit: { ...form, impact } }),
			})
		: field === "title"
			? out({ ...c.model, incidentEdit: { ...form, title: value } })
			: withClock(out({ ...c.model, incidentEdit: { ...form, [field]: value } }))
}

export const toggleIncidentEditComponent = (c: Ctx, componentId: StatusPageComponentId): Out => {
	const form = c.model.incidentEdit
	return form === null || c.model.isSavingIncident
		? out(c.model)
		: out({
				...c.model,
				incidentEdit: {
					...form,
					componentIds: form.componentIds.includes(componentId)
						? Arr.filter(form.componentIds, (id) => id !== componentId)
						: [...form.componentIds, componentId],
				},
			})
}

export const changeIncidentEditAutoComplete = (c: Ctx, autoComplete: boolean): Out =>
	c.model.incidentEdit === null || c.model.isSavingIncident
		? out(c.model)
		: out({ ...c.model, incidentEdit: { ...c.model.incidentEdit, autoComplete } })

export const submitIncidentEdit = (c: Ctx): Out => {
	const form = c.model.incidentEdit
	const incident = form === null ? undefined : Option.getOrUndefined(findIncident(c, form.incidentId))
	if (form === null || incident === undefined || c.model.isSavingIncident) return out(c.model)
	const issues = incidentEditIssues(form, timeZoneOf(c), nowOf(c))
	return issues.title !== null || issues.times !== null
		? out(c.model)
		: out(
				{ ...c.model, isSavingIncident: true, incidentEditFailure: null },
				SaveEditorIncident.make({
					incidentId: form.incidentId,
					payload: incidentEditPayload(form, incident, timeZoneOf(c)),
				}),
			)
}

/** A saved edit closes the dialog; a refused one keeps it open with the reason. */
export const savedIncident = (c: Ctx, incident: V2StatusPageIncident): Out =>
	out(
		{ ...c.model, isSavingIncident: false, isEditIncidentOpen: false },
		toast("success", `${nounOf(incident.kind)} updated`, incident.title),
	)

export const saveIncidentFailed = (c: Ctx, incidentEditFailure: LoadFailure): Out =>
	out({ ...c.model, isSavingIncident: false, incidentEditFailure })

// DELETE

export const askDeleteIncident = (c: Ctx, incidentId: StatusPageIncidentId): Out =>
	!c.model.isDeletingIncident && Option.isSome(findIncident(c, incidentId))
		? out({ ...c.model, confirmDeleteIncidentId: incidentId, isDeleteIncidentOpen: true })
		: out(c.model)

export const confirmDeleteIncident = (c: Ctx): Out => {
	const incidentId = c.model.confirmDeleteIncidentId
	return incidentId === null || c.model.isDeletingIncident
		? out(c.model)
		: out({ ...c.model, isDeletingIncident: true }, DeleteEditorIncident.make({ incidentId }))
}

/** A deleted incident leaves the page: its panel closes and the list is read again. */
export const deletedIncident = (c: Ctx, removedId: StatusPageIncidentId): Out => {
	const removed = findIncident(c, removedId)
	const isShown = c.model.panel?._tag === "Incident" && c.model.panel.incidentId === removedId
	return out(
		{
			...c.model,
			isDeletingIncident: false,
			isDeleteIncidentOpen: false,
			panel: isShown ? null : c.model.panel,
		},
		toast(
			"success",
			`${Option.match(removed, { onNone: () => "Incident", onSome: (row) => nounOf(row.kind) })} deleted`,
			Option.match(removed, { onNone: () => "", onSome: (row) => row.title }),
		),
	)
}

export const deleteIncidentFailed = (c: Ctx, failure: LoadFailure): Out =>
	out({ ...c.model, isDeletingIncident: false }, errorToast("Couldn't delete it", failure))
