import { defineShellLab } from "../shell-lab"
import { breadcrumbs, Flags, flags, init, Message, Model, update, view } from "../anomaly-alerts-lab"

// `/lab/anomaly-alerts`: the Overview's alert banner with open anomalies; the Inbox's Anomalies view
// is in `/lab/alerts-hub`.

export const lab = defineShellLab("Anomaly alerts", {
	Model,
	Message,
	Flags,
	flags,
	init,
	update,
	view,
	currentPath: "/lab/anomaly-alerts",
	breadcrumbs,
})
