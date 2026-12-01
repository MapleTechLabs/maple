import { defineShellLab } from "../shell-lab"
import {
	breadcrumbs,
	currentPath,
	Flags,
	flags,
	init,
	Message,
	Model,
	update,
	view,
} from "../alert-flows-lab"

// `/lab/alert-flows`: the alert flow list, canvas editor and run pages over fixtures (`?state=`).

export const lab = defineShellLab("Alert flows", {
	Model,
	Message,
	Flags,
	flags,
	init,
	update,
	view,
	currentPath,
	breadcrumbs,
})
