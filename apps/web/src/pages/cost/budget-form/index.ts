// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { budgetFormBreadcrumbs, BudgetFormProps } from "./def"
import { BudgetFormPage } from "./BudgetFormPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const budgetFormPageSpec: NativePageSpec<"CostBudgetNew", BudgetFormProps> = {
	routes: ["CostBudgetNew"],
	// One instance per budget being edited, or the new one.
	key: (route) => route.search.budgetId ?? "new",
	propsSchema: BudgetFormProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: budgetFormBreadcrumbs({}),
}

/** `/cost/budgets/new`. */
export const page = defineNativePage("CostBudgetNew", BudgetFormPage, budgetFormPageSpec)
