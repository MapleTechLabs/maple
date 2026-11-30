import { defineShellLab } from "../shell-lab"
import { breadcrumbs, Flags, flags, init, Message, Model, update, view } from "../traces-lab"

// `/lab/traces`: the traces list over fixtures (`?q=` starts a span name search).

export const lab = defineShellLab("Traces", {
	Model,
	Message,
	Flags,
	flags,
	init,
	update,
	view,
	currentPath: "/traces",
	breadcrumbs,
})
