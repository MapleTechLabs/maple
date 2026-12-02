// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { budgetFormPageSpec } from "../../native/pages/cost/budget-form"
import { budgetFormIslandFixturePage } from "../../native/pages/cost/budget-form/fixtures"
import { type BudgetFormAnswers, BUDGET_FORM_STATES } from "../../native/pages/cost/budget-form/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/cost-budget-form?item=<state>`: the budget editor (Effect UI) inside the real shell, over the
// states its parity baselines are drawn from. The Budgets list is `/lab/cost-budgets`.

const ITEMS = [
	"new",
	"prefilled",
	"edit",
	"invalid",
	"one-currency",
	"awaiting-options",
	"options-failed",
	"destinations-syncing",
	"saving",
	"save-failed",
	"denied",
	"edit-loading",
	"edit-failed",
	"edit-gone",
	"loading",
] as const

const answersOf = (item: (typeof ITEMS)[number]): BudgetFormAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(BUDGET_FORM_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): BudgetFormAnswers => ({}),
	)

export const lab = nativeShellLab("Cloud cost budget form", {
	path: "/lab/cost-budget-form",
	items: ITEMS,
	route: AppRoute.CostBudgetNew({ search: {} }),
	orgId: "org_acme",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage("CostBudgetNew", budgetFormIslandFixturePage(answers), {
			...budgetFormPageSpec,
			props: (_route, envelope) => ({
				search: answers.search ?? {},
				...envelope,
				// The grants come from the session, as with Clerk.
				context: { ...envelope.context, requiresSession: true },
			}),
		})
	},
})
