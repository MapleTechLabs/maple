// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { BUDGETS_BREADCRUMBS, BudgetsProps } from "./def"
import { BudgetsPage } from "./BudgetsPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const budgetsPageSpec: NativePageSpec<"CostBudgets", BudgetsProps> = {
	routes: ["CostBudgets"],
	key: () => "cost-budgets",
	propsSchema: BudgetsProps,
	props: (_route, envelope) => envelope,
	breadcrumbs: BUDGETS_BREADCRUMBS,
}

/** `/cost/budgets`. */
export const page = defineNativePage("CostBudgets", BudgetsPage, budgetsPageSpec)
