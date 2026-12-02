import { defineShellLab } from "../shell-lab"
import { breadcrumbs, Flags, flags, init, Message, Model, update, view } from "../cost-budget-form-lab"

// `/lab/cost-budget-form`: the budget editor over fixtures (`?state=`).

export const lab = defineShellLab("Cloud cost budget form", {
	Model,
	Message,
	Flags,
	flags,
	init,
	update,
	view,
	currentPath: "/cost/budgets/new",
	breadcrumbs,
})
