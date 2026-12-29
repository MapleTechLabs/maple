/** The budget editor's component: props, Model, reads, and the form as they make it. */
import { AlertRuleId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Html } from "effect/ui/html"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Equal, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { formFromBudget, formFromSearch } from "./derive"
import { Form } from "./form"
import { CostBudgetNewSearch } from "../../../route/search"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { nativePageProps } from "../../../context"
import { AlertDestinationRows } from "../../../queries/alerts"
import { type BudgetFormOptions, GetCostBudget, ReadBudgetFormOptions } from "../../../queries/cost"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { BudgetFormMessage as Msg } from "./messages"
import { successValueOf as valueOf } from "../../../queries/result"

// `/cost/budgets/new`: the editor of one cost budget, new or (`?budgetId=`) existing. Whoever
// manages SLOs and budgets (`slos:manage`) opens it.

export const BudgetFormProps = nativePageProps({ search: CostBudgetNewSearch })
export type BudgetFormProps = typeof BudgetFormProps.Type

export const budgetFormBreadcrumbs = (search: CostBudgetNewSearch): ReadonlyArray<BreadcrumbEntry> => [
	{ label: "Cloud cost", href: "/cost" },
	{ label: "Budgets", href: "/cost/budgets" },
	{ label: search.budgetId === undefined ? "New budget" : "Edit budget", isPageHeading: true },
]

const decodeRuleId = Schema.decodeUnknownOption(AlertRuleId)

/** The budget being edited; `null` creates (or the URL names something that is not an id). */
export const editingIdOf = (props: BudgetFormProps): AlertRuleId | null =>
	props.search.budgetId === undefined ? null : Option.getOrNull(decodeRuleId(props.search.budgetId))

export const BudgetFormDef = Html.component({
	name: "CostBudgetFormPage",
	props: BudgetFormProps,
	model: Schema.Struct({
		/** The form once edited; until then it reads from the route or the edited budget. */
		form: Schema.NullOr(Form),
		/** A currency was picked: the org's main one no longer replaces it. */
		isCurrencyPicked: Schema.Boolean,
		isSaving: Schema.Boolean,
		/** The last save's failure, shown above the action bar in the server's words. */
		saveFailure: Schema.NullOr(LoadFailure),
	}),
	message: Msg,
	queries: {
		existing: {
			query: GetCostBudget,
			args: ({ props }) => {
				const id = editingIdOf(props)
				return id === null ? undefined : { orgId: props.context.orgId, id }
			},
		},
		options: { query: ReadBudgetFormOptions, args: ({ props }) => ({ orgId: props.context.orgId }) },
		destinations: { query: AlertDestinationRows, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
	},
})

export type Queries = Parameters<Parameters<typeof BudgetFormDef.view>[0]>[0]["queries"]
export type BudgetFormModel = Parameters<Parameters<typeof BudgetFormDef.view>[0]>[1]

export const ENTRY_MODEL: BudgetFormModel = {
	form: null,
	isCurrencyPicked: false,
	isSaving: false,
	saveFailure: null,
}

export { valueOf }

export const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

/** The options as the form uses them: a failure being read again is pending, as it was before it failed. */
export type OptionsRead =
	| Readonly<{ _tag: "Pending" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Loaded"; options: BudgetFormOptions }>

export const optionsReadOf = (options: Queries["options"]): OptionsRead => {
	if (AsyncResult.isSuccess(options)) return { _tag: "Loaded", options: options.value }
	const failure = failureOf(options)
	return failure === null || options.waiting ? { _tag: "Pending" } : { _tag: "Failed", failure }
}

export const optionsOf = (read: OptionsRead): BudgetFormOptions | null =>
	read._tag === "Loaded" ? read.options : null

/**
 * What the session says. An analyst holds no permission at all, so an answer without
 * `slos:manage` is a refusal; a session that could not be read refuses no one (the API decides).
 */
export const accessOf = (props: BudgetFormProps, grants: Queries["grants"]): "unknown" | "ask" | "denied" => {
	if (!props.context.requiresSession) return "ask"
	if (!AsyncResult.isSuccess(grants)) return "unknown"
	return grants.value === null || Policy.can(grants.value, "slos:manage") ? "ask" : "denied"
}

/** The URL names a budget that is not an id, or that the org does not have. */
export const isMissingOf = (props: BudgetFormProps, existing: Queries["existing"]): boolean =>
	(props.search.budgetId !== undefined && editingIdOf(props) === null) ||
	failureOf(existing)?.code === "cost_budget_not_found"

/**
 * A new budget waits for the options: until they answer its currency is a guess, and a budget in
 * a currency the org is not billed in measures nothing.
 */
export const isAwaitingOptions = (props: BudgetFormProps, read: OptionsRead): boolean =>
	editingIdOf(props) === null && read._tag === "Pending"

type Context = Readonly<{
	model: Pick<BudgetFormModel, "form" | "isCurrencyPicked">
	props: BudgetFormProps
	queries: Pick<Queries, "existing" | "options">
}>

/**
 * The form as it stands: edited, else the edited budget's once it loads, else the route's. A new
 * budget is in the currency most of the org's cost is in, until one is picked here or by the link.
 */
export const currentForm = ({ model, props, queries }: Context): Form => {
	const existing = valueOf(queries.existing)
	const base = model.form ?? (existing === null ? formFromSearch(props.search) : formFromBudget(existing))
	const options = valueOf(queries.options)
	return editingIdOf(props) === null &&
		!model.isCurrencyPicked &&
		props.search.currency === undefined &&
		options !== null &&
		options.currency !== ""
		? { ...base, currency: options.currency }
		: base
}

/** The form differs from the one it opened with. */
export const isDirty = ($: Context): boolean =>
	$.model.form !== null &&
	!Equal.equals(currentForm($), currentForm({ ...$, model: { form: null, isCurrencyPicked: false } }))
