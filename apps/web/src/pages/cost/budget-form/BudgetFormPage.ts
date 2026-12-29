/** `/cost/budgets/new`: creates a cost budget, or edits the one `?budgetId=` names. */
import { AlertDestinationId, type AlertSeverity } from "@maple/domain/http"
import { Component } from "effect/ui"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { failureMessage, type LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Schema } from "effect"
import { formIssues, scopeItemOf, wirePayload } from "./derive"
import { type AlertForm, type Form, SEVERITIES } from "./form"
import { budgetsHref, isForbidden } from "../shared/budget-format"
import { appRequestsLayer, Navigate } from "../../../app-requests"
import { confirmUnsavedEdits, reportBreadcrumbs } from "../../../chrome"
import { DashboardPage } from "../../../kit/DashboardPage"
import { FormActionBar, FormCard, FormScrollArea, ManagersOnlyPage } from "../../../kit/FormSection"
import { pickedDestination } from "../../../kit/PickList"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { AlertDestinationRows } from "../../../queries/alerts"
import {
	GetCostBudget,
	ReadBudgetFormOptions,
	RefreshBudgetFormOptions,
	RefreshCostBudget,
} from "../../../queries/cost"
import { ReadSessionGrants } from "../../../queries/session-grants"
import {
	accessOf,
	BudgetFormDef,
	type BudgetFormModel,
	budgetFormBreadcrumbs,
	currentForm,
	editingIdOf,
	ENTRY_MODEL,
	failureOf,
	isAwaitingOptions,
	isMissingOf,
	optionsOf,
	isDirty,
	optionsReadOf,
	valueOf,
} from "./def"
import { BudgetFormMessage as Msg, SaveCostBudget } from "./messages"
import {
	AlertSection,
	AmountSection,
	EnabledSection,
	FORM_WIDTH,
	type FormView,
	type H,
	NameSection,
	ScopeSection,
} from "./view"

type Update = Parameters<typeof BudgetFormDef.make>[0]["update"]
type Dollar = Parameters<typeof currentForm>[0]

const decodeDestinationId = Schema.decodeUnknownOption(AlertDestinationId)

// A change answers the server's last refusal: its message is about the form as it was.
const withForm = (
	$: Dollar,
	patch: Partial<Form>,
	fields: Partial<BudgetFormModel> = {},
): Partial<BudgetFormModel> => ({ form: { ...currentForm($), ...patch }, saveFailure: null, ...fields })

const withAlert = (
	$: Dollar,
	severity: AlertSeverity,
	patch: (alert: AlertForm) => Partial<AlertForm>,
): Partial<BudgetFormModel> => {
	const form = currentForm($)
	const alert = form.alerts[severity]
	return withForm($, { alerts: { ...form.alerts, [severity]: { ...alert, ...patch(alert) } } })
}

const budgetFormUpdate: Update = {
	ClickedRetry: ($) => $.run(RefreshCostBudget.make({})),
	ClickedRetryOptions: ($) => $.run(RefreshBudgetFormOptions.make({})),
	ChangedText: ($, { field, value }) => $.evolve(withForm($, { [field]: value })),
	PickedCurrency: ($, { currency }) => $.evolve(withForm($, { currency }, { isCurrencyPicked: true })),
	PickedPeriod: ($, { period }) => $.evolve(withForm($, { period })),
	RemovedScope: ($, { dimension, value }) => {
		const form = currentForm($)
		const scope = {
			...form.scope,
			[dimension]: Arr.filter(form.scope[dimension], (existing) => existing !== value),
		}
		return $.evolve(withForm($, { scope }))
	},
	PickedScope: ($, { value: picked }) =>
		Option.match(scopeItemOf(picked), {
			onNone: () => $.model,
			onSome: ({ dimension, value }) => {
				const form = currentForm($)
				const values = form.scope[dimension]
				return Arr.contains(values, value)
					? $.model
					: $.evolve(withForm($, { scope: { ...form.scope, [dimension]: [...values, value] } }))
			},
		}),
	ToggledAlert: ($, { severity }) => $.evolve(withAlert($, severity, (alert) => ({ isOn: !alert.isOn }))),
	ChangedPercent: ($, { severity, value }) => $.evolve(withAlert($, severity, () => ({ percent: value }))),
	PickedBasis: ($, { severity, basis }) => $.evolve(withAlert($, severity, () => ({ basis }))),
	RemovedDestination: ($, { severity, id }) =>
		$.evolve(
			withAlert($, severity, (alert) => ({
				destinationIds: Arr.filter(alert.destinationIds, (existing) => existing !== id),
			})),
		),
	PickedDestination: ($, { severity, id }) => {
		const ids = currentForm($).alerts[severity].destinationIds
		return Option.match(
			Option.flatMap(pickedDestination(id, valueOf($.queries.destinations), ids), decodeDestinationId),
			{
				onNone: () => $.model,
				onSome: (picked) =>
					$.evolve(withAlert($, severity, () => ({ destinationIds: [...ids, picked] }))),
			},
		)
	},
	ToggledEnabled: ($) => $.evolve(withForm($, { enabled: !currentForm($).enabled })),
	ClickedSave: ($) => {
		const form = currentForm($)
		const payload = wirePayload(form)
		return $.model.isSaving ||
			isMissingOf($.props, $.queries.existing) ||
			isAwaitingOptions($.props, optionsReadOf($.queries.options)) ||
			formIssues(form).length > 0 ||
			Option.isNone(payload)
			? $.model
			: $.evolve({ form, isSaving: true, saveFailure: null }).run(
					SaveCostBudget.make({ editingId: editingIdOf($.props), payload: payload.value }),
				)
	},
	// The list is read again on arrival.
	SucceededSave: ($) =>
		$.evolve({ isSaving: false }).run(
			Navigate.make({
				url: budgetsHref(),
				isReplace: true,
				toast: {
					type: "success",
					title: editingIdOf($.props) === null ? "Budget created" : "Changes saved",
					description: "",
				},
			}),
		),
	// Inline above the action bar, in the server's words: a taken name, the cap.
	FailedSave: ($, { failure }) => $.evolve({ isSaving: false, saveFailure: failure }),
}

const DESCRIPTION =
	"Opens an alert incident when a slice of spend, or its forecast, reaches a percent of an amount."
const BACK = { href: budgetsHref(), label: "Back to budgets" }

/** The options read failed: what the form could not fill from the org's spend, and a way to ask again. */
const OptionsNotice = (h: H, isNew: boolean, form: Form, failure: LoadFailure) =>
	ErrorState(h, {
		failure,
		title: "Couldn't read your organization's spend",
		variant: "inline",
		note: isNew
			? `The currency is a guess (${form.currency}), and the filter menu is empty. A budget in a currency your organization is not billed in measures nothing.`
			: "The filter menu is empty. The budget itself is as stored.",
		onRetry: Msg.ClickedRetryOptions(),
		className: `mb-3 ${FORM_WIDTH}`,
	})

const ActionBar = (h: H, model: BudgetFormModel, form: Form, isNew: boolean, isAwaiting: boolean) => {
	const issues = [
		...formIssues(form),
		// A new budget's currency comes from the org's spend: until that answers it is a guess.
		...(isAwaiting ? ["Wait for your organization's currencies to load."] : []),
	]
	return FormActionBar(h, {
		issues,
		widthClass: FORM_WIDTH,
		notice:
			model.saveFailure === null
				? null
				: Alert(h, { variant: "crit", size: "sm", className: `mb-3 ${FORM_WIDTH}` }).children(
						Icon(h, "CircleXmarkIcon"),
						AlertTitle(h).children("Couldn't save the budget"),
						AlertDescription(h).children(failureMessage(model.saveFailure)),
					),
		actions: [
			LinkButton(h, { variant: "outline", href: budgetsHref() }, ["Cancel"]),
			Button(h, { isDisabled: issues.length > 0, isLoading: model.isSaving }, [
				isNew ? "Create budget" : "Save changes",
			]).on("click", Msg.ClickedSave()),
		],
	})
}

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const budgetFormImpl: Parameters<typeof BudgetFormDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL),
	update: budgetFormUpdate,
	subscriptions: ($) => [
		reportBreadcrumbs(budgetFormBreadcrumbs($.props.search)),
		confirmUnsavedEdits(
			!$.model.isSaving && isDirty($),
			"This budget has changes you have not saved. Leave without saving them?",
		),
	],
	view: (h, model) => {
		const props = h.props
		const editingId = editingIdOf(props)
		const isMissing = isMissingOf(props, h.queries.existing)
		const header = {
			// An id that is not one is still a link to a budget, not the start of a new one.
			title: editingId !== null || isMissing ? "Edit budget" : "New budget",
			description: DESCRIPTION,
		}
		const loading = () =>
			DashboardPage(h, header, [
				Skeleton(h, { className: "h-24 w-full" }),
				Skeleton(h, { className: "h-80 w-full" }),
			])
		const access = accessOf(props, h.queries.grants)
		if (access === "unknown") return loading()
		// The session, or the API when the session could not say, refused the viewer.
		if (access === "denied" || (model.saveFailure !== null && isForbidden(model.saveFailure)))
			return ManagersOnlyPage(h, { header, permission: "slos:manage", back: BACK })
		if (isMissing)
			return DashboardPage(h, header, [
				ResourceNotFound(h, {
					title: "Budget not found",
					description:
						"It may have been deleted. The list shows the ones your organization has now.",
					back: BACK,
				}),
			])
		const existingFailure = editingId === null ? null : failureOf(h.queries.existing)
		if (existingFailure !== null)
			return DashboardPage(h, header, [
				ErrorState(h, {
					failure: existingFailure,
					title: "Couldn't load the budget",
					onRetry: Msg.ClickedRetry(),
				}),
			])
		if (editingId !== null && valueOf(h.queries.existing) === null) return loading()
		const read = optionsReadOf(h.queries.options)
		const form = currentForm({ model, props, queries: h.queries })
		const v: FormView = {
			form,
			options: optionsOf(read),
			destinations: valueOf(h.queries.destinations),
			isSaving: model.isSaving,
		}
		return DashboardPage(h, { ...header, fill: true }, [
			FormScrollArea(h, [
				read._tag === "Failed" && OptionsNotice(h, editingId === null, form, read.failure),
				FormCard(
					h,
					[
						NameSection(h, v),
						ScopeSection(h, v),
						AmountSection(h, v),
						...Arr.map(SEVERITIES, (severity) => AlertSection(h, v, severity)),
						EnabledSection(h, v),
					],
					FORM_WIDTH,
				),
			]),
			ActionBar(h, model, form, editingId === null, isAwaitingOptions(props, read)),
		])
	},
}

export const BudgetFormPageNoDeps = BudgetFormDef.make(budgetFormImpl)

export const BudgetFormPage = BudgetFormPageNoDeps.pipe(
	Component.provide([
		GetCostBudget.layer,
		ReadBudgetFormOptions.layer,
		AlertDestinationRows.layer,
		ReadSessionGrants.layer,
		RefreshCostBudget.layer,
		RefreshBudgetFormOptions.layer,
		SaveCostBudget.layer,
		...appRequestsLayer,
	]),
)
