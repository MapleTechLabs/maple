// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The budget editor on fixture data, for its tests and lab entries: no API, no writes. */
import { Component } from "@effect/ui"
import { Array as Arr, Effect, Layer, Stream } from "effect"
import { formFromBudget, formFromSearch } from "../../../../page/cost/budget-form/derive"
import type { Form } from "../../../../page/cost/budget-form/form"
import { appRequestsLayer, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { AlertDestinationRows } from "../../../queries/alerts"
import {
	GetCostBudget,
	ReadBudgetFormOptions,
	RefreshBudgetFormOptions,
	RefreshCostBudget,
} from "../../../queries/cost"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { BudgetFormDef, type BudgetFormModel, ENTRY_MODEL } from "./def"
import { budgetFormImpl } from "./BudgetFormPage"
import { SaveCostBudget } from "./messages"
import type { BudgetFormAnswers, BudgetFormEdit } from "./states"

const read = <A, E>(answer: Readonly<{ ok: A }> | Readonly<{ failed: E }> | undefined) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(answer.failed)

const fixtureData = (answers: BudgetFormAnswers) =>
	Layer.mergeAll(
		GetCostBudget.toLayer(() => read(answers.existing)),
		ReadBudgetFormOptions.toLayer(() => read(answers.options)),
		AlertDestinationRows.toLayer(() =>
			answers.destinations === undefined ? Stream.never : Stream.make(answers.destinations),
		),
		ReadSessionGrants.toLayer(() =>
			answers.grants === undefined ? Effect.never : Effect.succeed(answers.grants),
		),
		RefreshCostBudget.toLayer(() => Effect.void),
		RefreshBudgetFormOptions.toLayer(() => Effect.void),
		SaveCostBudget.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const budgetFormFixtureLayer = (answers: BudgetFormAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport; on a session unless self-hosted. */
export const budgetFormFixtureProps = (orgId: string, answers: BudgetFormAnswers) => ({
	search: answers.search ?? {},
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: answers.isSelfHosted !== true }),
	media: DESKTOP_MEDIA,
})

/** The form the answers make before any edit, as the page derives it. */
const answeredForm = (answers: BudgetFormAnswers): Form => {
	const { existing, options } = answers
	if (existing !== undefined && "ok" in existing) return formFromBudget(existing.ok)
	const form = formFromSearch(answers.search ?? {})
	return options !== undefined && "ok" in options && options.ok.currency !== ""
		? { ...form, currency: options.ok.currency }
		: form
}

const applied = (model: BudgetFormModel, form: Form, edit: BudgetFormEdit): BudgetFormModel => {
	switch (edit._tag) {
		case "Text":
			return { ...model, form: { ...form, [edit.field]: edit.value } }
		case "Percent":
			return {
				...model,
				form: {
					...form,
					alerts: {
						...form.alerts,
						[edit.severity]: { ...form.alerts[edit.severity], percent: edit.value },
					},
				},
			}
		case "ToggleAlert": {
			const alert = form.alerts[edit.severity]
			return {
				...model,
				form: {
					...form,
					alerts: { ...form.alerts, [edit.severity]: { ...alert, isOn: !alert.isOn } },
				},
			}
		}
		case "Save":
			return { ...model, form, isSaving: true, saveFailure: null }
		case "SaveFailed":
			return { ...model, form, isSaving: false, saveFailure: edit.failure }
	}
}

/** The Model the answers' edits leave. */
export const budgetFormSeed = (answers: BudgetFormAnswers): BudgetFormModel =>
	Arr.reduce(answers.edits ?? [], ENTRY_MODEL, (model, edit) =>
		applied(model, model.form ?? answeredForm(answers), edit),
	)

/** The page entered over `seed`. */
export const seededBudgetFormPage = (seed: BudgetFormModel) =>
	BudgetFormDef.make({ ...budgetFormImpl, init: ($) => $.set(seed) })

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const budgetFormIslandFixturePage = (answers: BudgetFormAnswers) =>
	seededBudgetFormPage(budgetFormSeed(answers)).pipe(
		Component.provide([fixtureData(answers), ...appRequestsLayer]),
	)
