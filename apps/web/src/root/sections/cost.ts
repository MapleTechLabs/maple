import type { NativePageEntry } from "../pages"
import * as CostBudgetNew from "../../pages/cost/budget-form"
import * as CostBudgets from "../../pages/cost/budgets"
import * as Cost from "../../pages/cost/main"

export const entries: ReadonlyArray<NativePageEntry> = [
	Cost.page.native,
	CostBudgets.page.native,
	CostBudgetNew.page.native,
]
