import type {
	StatusPageComponentId,
	StatusPageComponentStatus,
	StatusPageIncidentId,
	StatusPageIncidentKind,
} from "@maple/domain"
import { StatusPageIncidentImpact, StatusPageIncidentStatus } from "@maple/domain"
import { worstStatus } from "@maple/domain/status-page"
import type { V2StatusPageIncident } from "@maple/domain/http/v2"
import { Option, Result, Schema, Array as Arr, String as Str } from "effect"
import { AsyncData } from "foldkit"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { PageContext } from "../../contract"
import { closingStatus, componentStatus, isOpenIncident } from "../shared/derive"
import * as Dialog from "@maple/views/ui/dialog"
import {
	CreateIncident,
	DeleteIncident,
	PostIncidentUpdate,
	PublishIncident,
	ReadEditorClock,
	SaveIncident,
} from "./command"
import {
	emptyIncidentForm,
	endedIssue,
	hasIncidentIssues,
	type IncidentEditField,
	incidentEditFormOf,
	incidentEditIssues,
	incidentEditPayload,
	type IncidentTextField,
	incidentIssues,
	withMaintenanceStatus,
	incidentPayload,
	updateBodyLengthIssue,
	type UpdateForm,
	updateFormFor,
	updatePayload,
	updateStatusIssue,
} from "../shared/form"
import { Message } from "./message"
import type { Model } from "./model"
import {
	chain,
	componentsOf,
	errorToast,
	incidentsOf,
	liftDialog,
	monitorsOf,
	readIncidents,
	readPage,
	type Return,
	toast,
} from "./reads"

// Incidents: the Post incident, Post update and Edit details dialogs, publishing a draft, deleting.

const decodeImpact = Schema.decodeUnknownOption(StatusPageIncidentImpact)
const decodeStatus = Schema.decodeUnknownOption(StatusPageIncidentStatus)

/** The clock as of now: a typed time is checked against it, so it must not be one read minutes ago. */
const nowOf = (model: Model): number => model.nowMs ?? 0

/** A typed time re-reads the clock, so the not-in-the-future check holds the time it was typed. */
const withClock = (result: Return): Return => ({
	...result,
	commands: [...(result.commands ?? []), ReadEditorClock()],
})

/** Incidents and the page revision change together: both are read again. */
const reread = (model: Model, context: PageContext): Return =>
	chain(model, readIncidents(context, "Supersede"), readPage(context, "Supersede"))

const IMPACT_OF_STATUS = {
	operational: "minor",
	maintenance: "minor",
	degraded: "minor",
	partial_outage: "major",
	major_outage: "critical",
} as const satisfies Record<StatusPageComponentStatus, StatusPageIncidentImpact>

export const composeDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return =>
	liftDialog(
		model,
		step,
		(next, composeDialog) => ({ ...next, composeDialog }),
		(message) => Message.GotComposeDialogMessage({ message }),
	)

export const updateDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return =>
	liftDialog(
		model,
		step,
		(next, updateDialog) => ({ ...next, updateDialog }),
		(message) => Message.GotUpdateDialogMessage({ message }),
	)

export const editIncidentDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return =>
	liftDialog(
		model,
		step,
		(next, editIncidentDialog) => ({ ...next, editIncidentDialog }),
		(message) => Message.GotEditIncidentDialogMessage({ message }),
	)

/**
 * The Post incident dialog on its write step, prefilled: the selected component, or else every
 * component visitors already see as not operational, with the impact their worst status suggests.
 */
export const openComposer = (model: Model, kind: StatusPageIncidentKind): Return => {
	const components = componentsOf(model)
	const statusOf = (component: (typeof components)[number]) =>
		componentStatus(component, monitorsOf(model), incidentsOf(model))
	const selected = model.panel?._tag === "Component" ? model.panel.componentId : null
	const affected =
		selected !== null
			? Arr.filter(components, (component) => component.id === selected)
			: Arr.filter(components, (component) => statusOf(component) !== "operational")
	const blank = emptyIncidentForm(kind)
	const form =
		kind === "maintenance" || affected.length === 0
			? { ...blank, componentIds: Arr.map(affected, (component) => component.id) }
			: {
					...blank,
					componentIds: Arr.map(affected, (component) => component.id),
					impact: IMPACT_OF_STATUS[worstStatus(Arr.map(affected, statusOf))],
				}
	// The editor may have sat open: the window's checks and derived status read a fresh clock.
	return withClock(
		composeDialog(
			{ ...model, incidentForm: form, composeStep: "write", incidentFailure: null },
			Dialog.open(model.composeDialog),
		),
	)
}

/** Switching Incident and Maintenance keeps what was typed; only kind-specific defaults reset. */
export const changeIncidentKind = (model: Model, kind: StatusPageIncidentKind): Return => {
	const blank = emptyIncidentForm(kind)
	return {
		model: {
			...model,
			incidentForm: { ...model.incidentForm, kind, status: blank.status, impact: blank.impact },
		},
	}
}

/** Impact and status arrive as select values; anything else is not one of theirs and is dropped. */
export const changeIncident = (model: Model, field: IncidentTextField, value: string): Return => {
	const form = model.incidentForm
	switch (field) {
		case "impact":
			return Option.match(decodeImpact(value), {
				onNone: () => ({ model }),
				onSome: (impact) => ({ model: { ...model, incidentForm: { ...form, impact } } }),
			})
		case "status":
			return Option.match(decodeStatus(value), {
				onNone: () => ({ model }),
				onSome: (status) => ({ model: { ...model, incidentForm: { ...form, status } } }),
			})
		case "startedAt":
		case "scheduledStart":
		case "scheduledEnd":
			return withClock({ model: { ...model, incidentForm: { ...form, [field]: value } } })
		default:
			return { model: { ...model, incidentForm: { ...form, [field]: value } } }
	}
}

export const toggleIncidentComponent = (model: Model, componentId: StatusPageComponentId): Return => {
	const ids = model.incidentForm.componentIds
	return {
		model: {
			...model,
			incidentForm: {
				...model.incidentForm,
				componentIds: ids.includes(componentId)
					? Arr.filter(ids, (id) => id !== componentId)
					: [...ids, componentId],
			},
		},
	}
}

/** Review is reached only with nothing missing; the footer names what is. */
export const reviewIncident = (model: Model, context: PageContext): Return =>
	hasIncidentIssues(incidentIssues(model.incidentForm, context.timeZone, nowOf(model)))
		? { model }
		: {
				model: {
					...model,
					incidentForm: withMaintenanceStatus(model.incidentForm, context.timeZone, nowOf(model)),
					composeStep: "review",
					incidentFailure: null,
				},
			}

export const backToIncidentWrite = (model: Model): Return =>
	model.isCreatingIncident ? { model } : { model: { ...model, composeStep: "write" } }

/** Sent from the review step only: Publish (or Schedule) or Save as draft. */
export const submitIncident = (model: Model, context: PageContext, isPublished: boolean): Return => {
	const form = withMaintenanceStatus({ ...model.incidentForm, isPublished }, context.timeZone, nowOf(model))
	return model.pageId === null ||
		model.isCreatingIncident ||
		model.composeStep !== "review" ||
		hasIncidentIssues(incidentIssues(form, context.timeZone, nowOf(model)))
		? { model }
		: {
				model: { ...model, incidentForm: form, isCreatingIncident: true, incidentFailure: null },
				commands: [
					CreateIncident({ payload: incidentPayload(form, model.pageId, context.timeZone) }),
				],
			}
}

/** A created incident closes the dialog and opens in the sheet; a refused one stays on review with why. */
export const createdIncident = (
	model: Model,
	result: Result.Result<V2StatusPageIncident, LoadFailure>,
	context: PageContext,
): Return => {
	const settled = { ...model, isCreatingIncident: false }
	return Result.match(result, {
		onSuccess: (incident): Return => {
			const noun = incident.kind === "incident" ? "Incident" : "Maintenance"
			return {
				...chain(
					{
						...settled,
						panel: { _tag: "Incident", incidentId: incident.id },
						// Shown even while no incident list is loaded to put it in.
						sheetIncident: incident,
						// The sheet shows it at once; the re-read confirms it.
						incidents: {
							...settled.incidents,
							data: AsyncData.map(settled.incidents.data, (rows) => [
								incident,
								...Arr.filter(rows, (row) => row.id !== incident.id),
							]),
						},
					},
					(next) => composeDialog(next, Dialog.close(next.composeDialog)),
					(next) => reread(next, context),
				),
				outMessage: toast(
					"success",
					incident.published ? `${noun} published` : `${noun} saved as a draft`,
					incident.title,
				),
			}
		},
		onFailure: (incidentFailure): Return => ({ model: { ...settled, incidentFailure } }),
	})
}

/** Opens the incident in the sheet. */
export const selectIncident = (model: Model, incidentId: StatusPageIncidentId): Return =>
	Arr.some(incidentsOf(model), (incident) => incident.id === incidentId)
		? { model: { ...model, panel: { _tag: "Incident", incidentId } } }
		: { model }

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
export const openUpdate = (model: Model, incidentId: StatusPageIncidentId, isResolving: boolean): Return => {
	const incident = Option.getOrUndefined(Arr.findFirst(incidentsOf(model), (row) => row.id === incidentId))
	return incident === undefined || !isOpenIncident(incident) || model.updateForm._tag === "Posting"
		? { model }
		: updateDialog(
				{
					...model,
					panel: { _tag: "Incident", incidentId },
					updateForm: {
						_tag: "Writing",
						form: allowedUpdateForm(incident, isResolving, nowOf(model)),
					},
				},
				Dialog.open(model.updateDialog),
			)
}

/** Edits apply while the update is being written. */
export const changeUpdate = (model: Model, field: "status" | "body" | "endedAt", value: string): Return => {
	const state = model.updateForm
	if (state._tag !== "Writing") return { model }
	const withForm = (form: UpdateForm): Return => ({ model: { ...model, updateForm: { ...state, form } } })
	if (field === "body") return withForm({ ...state.form, body: value })
	if (field === "endedAt") return withClock(withForm({ ...state.form, endedAt: value }))
	const incident = Arr.findFirst(incidentsOf(model), (row) => row.id === state.form.incidentId)
	return Option.match(decodeStatus(value), {
		onNone: () => ({ model }),
		onSome: (status) =>
			Option.isSome(incident) && updateStatusIssue(incident.value, status, nowOf(model)) === null
				? withForm({ ...state.form, status })
				: { model },
	})
}

/** Review is reached only with a message and an end time the API takes. */
export const reviewUpdate = (model: Model, context: PageContext): Return => {
	const state = model.updateForm
	if (state._tag !== "Writing") return { model }
	const incident = Arr.findFirst(incidentsOf(model), (row) => row.id === state.form.incidentId)
	return Option.isNone(incident) ||
		Str.trim(state.form.body) === "" ||
		updateBodyLengthIssue(state.form.body) !== null ||
		endedIssue(state.form, incident.value.started_at, context.timeZone, nowOf(model)) !== null
		? { model }
		: { model: { ...model, updateForm: { _tag: "Reviewing", form: state.form } } }
}

/** Back to writing, from the review or a failed post; a post in flight holds what it sends. */
export const backToUpdateWrite = (model: Model): Return => {
	const state = model.updateForm
	return state._tag === "Reviewing" || state._tag === "Failed"
		? { model: { ...model, updateForm: { _tag: "Writing", form: state.form } } }
		: { model }
}

export const submitUpdate = (model: Model, context: PageContext): Return => {
	const state = model.updateForm
	return state._tag !== "Reviewing" && state._tag !== "Failed"
		? { model }
		: {
				model: { ...model, updateForm: { _tag: "Posting", form: state.form } },
				commands: [
					PostIncidentUpdate({
						incidentId: state.form.incidentId,
						payload: updatePayload(state.form, context.timeZone),
					}),
				],
			}
}

/**
 * A post's result: a success closes the dialog and rereads, a failure stays on the review with why.
 * The dialog cannot close or move to another incident while it posts, so the form is the one sent.
 */
export const postedUpdate = (
	model: Model,
	result: Result.Result<V2StatusPageIncident, LoadFailure>,
	context: PageContext,
): Return => {
	const state = model.updateForm
	if (state._tag !== "Posting") return { model }
	return Result.match(result, {
		onSuccess: (incident): Return => ({
			...chain(
				// The form stays as it was reviewed while the dialog fades out.
				{ ...model, updateForm: { _tag: "Reviewing", form: state.form } },
				(next) => updateDialog(next, Dialog.close(next.updateDialog)),
				(next) => reread(next, context),
			),
			outMessage: toast(
				"success",
				isOpenIncident(incident)
					? "Update posted"
					: incident.kind === "incident"
						? "Incident resolved"
						: "Maintenance completed",
				incident.title,
			),
		}),
		onFailure: (failure): Return => ({
			model: { ...model, updateForm: { _tag: "Failed", form: state.form, failure } },
		}),
	})
}

export const publishIncident = (model: Model, incidentId: StatusPageIncidentId): Return =>
	model.publishingIncidentIds.includes(incidentId)
		? { model }
		: {
				model: { ...model, publishingIncidentIds: [...model.publishingIncidentIds, incidentId] },
				commands: [PublishIncident({ incidentId })],
			}

export const publishedIncident = (
	model: Model,
	incidentId: StatusPageIncidentId,
	result: Result.Result<V2StatusPageIncident, LoadFailure>,
	context: PageContext,
): Return => {
	const settled = {
		...model,
		publishingIncidentIds: Arr.filter(model.publishingIncidentIds, (id) => id !== incidentId),
	}
	return Result.match(result, {
		onSuccess: (incident): Return => ({
			...reread(settled, context),
			outMessage: toast("success", "Draft published", incident.title),
		}),
		onFailure: (failure): Return => ({
			model: settled,
			outMessage: errorToast("Couldn't publish the draft", failure),
		}),
	})
}

// DETAILS

const nounOf = (kind: StatusPageIncidentKind): string => (kind === "incident" ? "Incident" : "Maintenance")

/** The Edit details dialog on the incident as saved; over Post update when opened from it. */
export const openIncidentEdit = (
	model: Model,
	incidentId: StatusPageIncidentId,
	context: PageContext,
): Return =>
	model.isSavingIncident
		? { model }
		: Option.match(
				Arr.findFirst(incidentsOf(model), (row) => row.id === incidentId),
				{
					onNone: (): Return => ({ model }),
					onSome: (incident): Return =>
						editIncidentDialog(
							{
								...model,
								panel: { _tag: "Incident", incidentId },
								incidentEdit: incidentEditFormOf(incident, context.timeZone),
								incidentEditFailure: null,
							},
							Dialog.open(model.editIncidentDialog),
						),
				},
			)

/** Edits apply until the save is sent; impact arrives as a select value. */
export const changeIncidentEdit = (model: Model, field: IncidentEditField, value: string): Return => {
	const form = model.incidentEdit
	if (form === null || model.isSavingIncident) return { model }
	return field === "impact"
		? Option.match(decodeImpact(value), {
				onNone: () => ({ model }),
				onSome: (impact) => ({ model: { ...model, incidentEdit: { ...form, impact } } }),
			})
		: field === "title"
			? { model: { ...model, incidentEdit: { ...form, title: value } } }
			: withClock({ model: { ...model, incidentEdit: { ...form, [field]: value } } })
}

export const toggleIncidentEditComponent = (model: Model, componentId: StatusPageComponentId): Return => {
	const form = model.incidentEdit
	return form === null || model.isSavingIncident
		? { model }
		: {
				model: {
					...model,
					incidentEdit: {
						...form,
						componentIds: form.componentIds.includes(componentId)
							? Arr.filter(form.componentIds, (id) => id !== componentId)
							: [...form.componentIds, componentId],
					},
				},
			}
}

export const submitIncidentEdit = (model: Model, context: PageContext): Return => {
	const form = model.incidentEdit
	const incident =
		form === null
			? undefined
			: Option.getOrUndefined(Arr.findFirst(incidentsOf(model), (row) => row.id === form.incidentId))
	if (form === null || incident === undefined || model.isSavingIncident) return { model }
	const issues = incidentEditIssues(form, context.timeZone, nowOf(model))
	return issues.title !== null || issues.times !== null
		? { model }
		: {
				model: { ...model, isSavingIncident: true, incidentEditFailure: null },
				commands: [
					SaveIncident({
						incidentId: form.incidentId,
						payload: incidentEditPayload(form, incident, context.timeZone),
					}),
				],
			}
}

/** A saved edit closes the dialog; a refused one keeps it open with the reason. */
export const savedIncident = (
	model: Model,
	result: Result.Result<V2StatusPageIncident, LoadFailure>,
	context: PageContext,
): Return => {
	const settled = { ...model, isSavingIncident: false }
	return Result.match(result, {
		onSuccess: (incident): Return => ({
			...chain(
				settled,
				(next) => editIncidentDialog(next, Dialog.close(next.editIncidentDialog)),
				(next) => reread(next, context),
			),
			outMessage: toast("success", `${nounOf(incident.kind)} updated`, incident.title),
		}),
		onFailure: (incidentEditFailure): Return => ({ model: { ...settled, incidentEditFailure } }),
	})
}

// DELETE

export const deleteIncidentDialog = (model: Model, step: ReturnType<typeof Dialog.update>): Return => {
	const lifted = liftDialog(
		model,
		step,
		(next, deleteIncidentDialog) => ({ ...next, deleteIncidentDialog }),
		(message) => Message.GotDeleteIncidentDialogMessage({ message }),
	)
	return step.outMessage?._tag === "Closed"
		? { ...lifted, model: { ...lifted.model, confirmDeleteIncidentId: null } }
		: lifted
}

export const askDeleteIncident = (model: Model, incidentId: StatusPageIncidentId): Return =>
	!model.isDeletingIncident && Arr.some(incidentsOf(model), (incident) => incident.id === incidentId)
		? deleteIncidentDialog(
				{ ...model, confirmDeleteIncidentId: incidentId },
				Dialog.open(model.deleteIncidentDialog),
			)
		: { model }

export const confirmDeleteIncident = (model: Model): Return => {
	const incidentId = model.confirmDeleteIncidentId
	return incidentId === null || model.isDeletingIncident
		? { model }
		: { model: { ...model, isDeletingIncident: true }, commands: [DeleteIncident({ incidentId })] }
}

/** A deleted incident leaves the page: its panel closes and the list is read again. */
export const deletedIncident = (
	model: Model,
	removedId: StatusPageIncidentId,
	result: Result.Result<void, LoadFailure>,
	context: PageContext,
): Return => {
	const settled = { ...model, isDeletingIncident: false }
	return Result.match(result, {
		onSuccess: (): Return => {
			const removed = Arr.findFirst(incidentsOf(model), (row) => row.id === removedId)
			const closed = deleteIncidentDialog(settled, Dialog.close(settled.deleteIncidentDialog))
			const isShown =
				closed.model.panel?._tag === "Incident" && closed.model.panel.incidentId === removedId
			const refreshed = reread(isShown ? { ...closed.model, panel: null } : closed.model, context)
			return {
				model: refreshed.model,
				commands: [...(closed.commands ?? []), ...(refreshed.commands ?? [])],
				outMessage: toast(
					"success",
					`${Option.match(removed, { onNone: () => "Incident", onSome: (row) => nounOf(row.kind) })} deleted`,
					Option.match(removed, { onNone: () => "", onSome: (row) => row.title }),
				),
			}
		},
		onFailure: (failure): Return => ({
			model: settled,
			outMessage: errorToast("Couldn't delete it", failure),
		}),
	})
}
