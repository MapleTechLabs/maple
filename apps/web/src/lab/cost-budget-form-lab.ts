import { OrgId } from "@maple/domain"
import { CloudCostPersistenceError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Result, Schema } from "effect"
import { Command, type Update } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import * as FormPage from "../page/cost/budget-form/model"
import * as FormUpdate from "../page/cost/budget-form/update"
import { view as formView } from "../page/cost/budget-form/view"
import type { PageContext } from "../page/contract"
import type { Resources } from "../platform/resources"
import { AppRoute } from "../route"
import type { CostBudgetNewSearch } from "../route/search"
import { budgetDestinationsOf, budgetFormOptions, budgetsOf } from "./cost-budgets-fixture"
import { keepLocal } from "./local-commands"

// `/lab/cost-budget-form`: the budget editor over fixtures. `?state=` picks one; the Budgets list is
// `/lab/cost-budgets` (Effect UI).

export const LabState = Schema.Literals([
	"form-new",
	"form-prefilled",
	"form-edit",
	"form-invalid",
	"form-options-failed",
	"form-denied",
])
export type LabState = typeof LabState.Type

export const Flags = Schema.Struct({ state: LabState })
export type Flags = typeof Flags.Type

export const flags: Effect.Effect<Flags> = Effect.sync(() => ({
	state: Option.getOrElse(
		Schema.decodeUnknownOption(LabState)(new URLSearchParams(window.location.search).get("state")),
		(): LabState => "form-new",
	),
}))

export const Model = Schema.Struct({
	state: LabState,
	form: FormPage.Model,
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	GotFormMessage: { message: FormPage.Message },
})
export type Message = typeof Message.Type

type Return = Update.Return<Model, Message, Resources>

const ORG = "org_acme"
const CONTEXT: PageContext = {
	orgId: Schema.decodeSync(OrgId)(ORG),
	pinnedNamespace: null,
	timeZone: "Europe/Berlin",
}
/** Mid November: fifteen complete days of the month have passed. */
const NOW = Date.UTC(2026, 10, 16, 10, 0)
const ENGINEER = Policy.grantsOf(["org:engineer"])
const MEMBER = Policy.grantsOf(["org:member"])

const BUDGETS = budgetsOf(NOW)

type Step<PageModel, PageMessage> = Readonly<{
	model: PageModel
	commands: ReadonlyArray<Command.Command<PageMessage, never, Resources>>
}>

/** Runs messages through a page, keeping only its local commands (a dialog's open animation). */
const fold = <PageModel, PageMessage>(
	start: PageModel,
	step: (
		model: PageModel,
		message: PageMessage,
	) => Readonly<{
		model: PageModel
		commands?: ReadonlyArray<Command.Command<PageMessage, never, Resources>>
	}>,
	messages: ReadonlyArray<(model: PageModel) => PageMessage>,
): Step<PageModel, PageMessage> =>
	Arr.reduce<(model: PageModel) => PageMessage, Step<PageModel, PageMessage>>(
		messages,
		{ model: start, commands: [] },
		(current, toMessage) => {
			const next = step(current.model, toMessage(current.model))
			return { model: next.model, commands: [...current.commands, ...keepLocal(next.commands)] }
		},
	)

const formStep = (model: FormPage.Model, message: FormPage.Message) =>
	FormUpdate.update(model, message, CONTEXT)

const searchFor = (state: LabState): CostBudgetNewSearch =>
	state === "form-edit"
		? { budgetId: BUDGETS.budgets[1]?.id }
		: state === "form-prefilled"
			? { provider: ["aws"], region: ["us-east-1"] }
			: {}

const formFor = (state: LabState): Step<FormPage.Model, FormPage.Message> => {
	const entered = FormUpdate.enter(
		AppRoute.CostBudgetNew({ search: searchFor(state) }),
		CONTEXT,
		true,
	).model
	const edited = BUDGETS.budgets[1]
	return fold(entered, formStep, [
		() =>
			FormPage.Message.CompletedReadGrants({
				orgId: ORG,
				grants: state === "form-denied" ? MEMBER : ENGINEER,
			}),
		() => FormPage.Message.UpdatedDestinations({ orgId: ORG, rows: [...budgetDestinationsOf(ORG, NOW)] }),
		() =>
			FormPage.Message.CompletedFetchOptions({
				result:
					state === "form-options-failed"
						? Result.fail(
								toLoadFailure(
									new CloudCostPersistenceError({ message: "Cost could not be read" }),
								),
							)
						: Result.succeed(budgetFormOptions),
			}),
		...(state === "form-edit" && edited !== undefined
			? [
					(model: FormPage.Model) =>
						FormPage.Message.CompletedFetchExisting({
							key: model.existing.key ?? "",
							result: Result.succeed(edited),
						}),
				]
			: []),
		...(state === "form-prefilled"
			? [
					() => FormPage.Message.ChangedText({ field: "name", value: "AWS us-east-1" }),
					() => FormPage.Message.ChangedText({ field: "amount", value: "4000" }),
				]
			: []),
		...(state === "form-invalid"
			? [
					() => FormPage.Message.ChangedText({ field: "amount", value: "-20" }),
					() => FormPage.Message.ChangedPercent({ severity: "warning", value: "0" }),
					() => FormPage.Message.ToggledAlert({ severity: "critical" }),
				]
			: []),
	])
}

export const init = (flags: Flags): Return => {
	const form = formFor(flags.state)
	return {
		model: { state: flags.state, form: form.model },
		commands: Command.mapMessages(form.commands, (message) => Message.GotFormMessage({ message })),
	}
}

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		GotFormMessage: ({ message: child }) => {
			const next = formStep(model.form, child)
			return {
				model: { ...model, form: next.model },
				commands: Command.mapMessages(keepLocal(next.commands), (inner) =>
					Message.GotFormMessage({ message: inner }),
				),
			}
		},
	})

export const breadcrumbs = (model: Model) => [
	{ label: "Cloud cost", href: "/cost" },
	{ label: "Budgets", href: "/cost/budgets" },
	{ label: model.form.editingId === null ? "New budget" : "Edit budget", isPageHeading: true },
]

export const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.submodel({
		slotId: "lab-cost-budget-form",
		model: model.form,
		view: formView,
		viewInputs: { context: CONTEXT },
		toParentMessage: (message: FormPage.Message) => Message.GotFormMessage({ message }),
	})
