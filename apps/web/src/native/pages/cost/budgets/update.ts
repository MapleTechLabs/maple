// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Budgets page's update: retry, edit, the switch and delete. */
import * as Policy from "@maple/domain/policy"
import { Array as Arr } from "effect"
import { budgetFormHref } from "../../../../page/cost/kit/budget-format"
import { Navigate, ShowToast } from "../../../app-requests"
import { RefreshCostBudgets } from "../../../queries/cost"
import { budgetById, type BudgetsDef, grantsOf, valueOf } from "./def"
import { DeleteCostBudget, SaveBudgetEnabled } from "./messages"

type Update = Parameters<typeof BudgetsDef.make>[0]["update"]

const errorToast = (title: string, description: string) =>
	ShowToast.make({ type: "error", title, description })

export const budgetsUpdate: Update = {
	ClickedRetry: ($) => $.run(RefreshCostBudgets.make({})),
	ClickedEdit: ($, { id }) =>
		$.run(Navigate.make({ url: budgetFormHref({ budgetId: id }), isReplace: false })),
	// The switch saves at once; it stays where it was until the API says what is stored.
	ToggledBudget: ($, { id }) => {
		const budget = budgetById($.queries.list, id)
		const list = valueOf($.queries.list)
		return budget === undefined ||
			list === null ||
			Arr.contains($.model.togglingIds, id) ||
			!Policy.can(grantsOf($.props, $.queries.grants), "slos:manage")
			? $.model
			: $.evolve({ togglingIds: [...$.model.togglingIds, id] }).run(
					SaveBudgetEnabled.make({
						orgId: $.props.context.orgId,
						id,
						enabled: !budget.enabled,
						list,
					}),
				)
	},
	// The switch shows what was stored at once. The answer carries no standing, and may carry what
	// another manager changed since the list was read, so the list is read again.
	SucceededToggle: ($, { id }) =>
		$.evolve({ togglingIds: Arr.filter($.model.togglingIds, (existing) => existing !== id) }).run(
			RefreshCostBudgets.make({}),
		),
	FailedToggle: ($, { id, failure }) =>
		$.evolve({ togglingIds: Arr.filter($.model.togglingIds, (existing) => existing !== id) }).run(
			errorToast("Couldn't update the budget", failure.message),
		),
	ClickedDelete: ($, { id }) =>
		budgetById($.queries.list, id) === undefined ? $.model : $.evolve({ confirmDeleteId: id }),
	// A delete in flight keeps its dialog: closing it would hide whether it went through.
	ClosedDeleteDialog: ($) => ($.model.deletingId !== null ? $.model : $.evolve({ confirmDeleteId: null })),
	ClickedConfirmDelete: ($) => {
		const id = $.model.confirmDeleteId
		const list = valueOf($.queries.list)
		return id === null || list === null || $.model.deletingId !== null
			? $.model
			: $.evolve({ deletingId: id }).run(
					DeleteCostBudget.make({ orgId: $.props.context.orgId, id, list }),
				)
	},
	SucceededDelete: ($) =>
		$.evolve({ deletingId: null, confirmDeleteId: null }).run(
			ShowToast.make({ type: "success", title: "Budget deleted", description: "" }),
		),
	FailedDelete: ($, { failure }) =>
		$.evolve({ deletingId: null }).run(errorToast("Couldn't delete the budget", failure.message)),
}
