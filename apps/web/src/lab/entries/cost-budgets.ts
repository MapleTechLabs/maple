// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { budgetsPageSpec } from "../../native/pages/cost/budgets"
import { budgetsIslandFixturePage } from "../../native/pages/cost/budgets/fixtures"
import { type BudgetsAnswers, BUDGETS_STATES } from "../../native/pages/cost/budgets/states"
import { AppRoute } from "../../route"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/cost-budgets?item=<state>&data=worst`: the Budgets list (Effect UI) inside the real shell, over
// the states its parity baselines are drawn from. The editor is `/lab/cost-budget-form`.

const ITEMS = [
	"list",
	"empty",
	"loading",
	"error",
	"list-member",
	"empty-member",
	"grants-unread",
	"toggling",
	"delete",
	"deleting",
] as const

const WORST_NAME = "Production data platform spend across every AWS account in eu-central-1 and us-east-1"

const answersOf = (item: (typeof ITEMS)[number], data: LabData): BudgetsAnswers => {
	const found = Option.getOrElse(
		Option.map(
			Arr.findFirst(BUDGETS_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): BudgetsAnswers => ({}),
	)
	const { list } = found
	return data === "worst" && list !== undefined && "ok" in list
		? {
				...found,
				list: {
					ok: { budgets: Arr.map(list.ok.budgets, (budget) => ({ ...budget, name: WORST_NAME })) },
				},
			}
		: found
}

export const lab = nativeShellLab("Cloud cost budgets", {
	path: "/lab/cost-budgets",
	items: ITEMS,
	route: AppRoute.CostBudgets(),
	orgId: "org_acme",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage("CostBudgets", budgetsIslandFixturePage(answers), {
			...budgetsPageSpec,
			props: (_route, envelope) => ({
				...envelope,
				// The grants come from the session, as with Clerk.
				context: { ...envelope.context, requiresSession: true },
			}),
		})
	},
})
