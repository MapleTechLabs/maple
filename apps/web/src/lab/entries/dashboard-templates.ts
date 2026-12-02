// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { dashboardTemplatesSpec } from "../../native/pages/dashboards/templates"
import { templatesIslandFixturePage } from "../../native/pages/dashboards/templates/fixtures"
import { type TemplatesCase, TEMPLATES_STATES } from "../../native/pages/dashboards/templates-states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/dashboard-templates?item=<state>`: the template gallery (Effect UI) inside the real shell, one
// state at a time, over the fixtures its parity test holds to the Foldkit baselines.

const ITEMS = [
	"list",
	...Arr.filter(
		Arr.map(TEMPLATES_STATES, ([name]) => name),
		(name) => name !== "list",
	),
] as const

const caseOf = (item: string): TemplatesCase =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(TEMPLATES_STATES, ([name]) => name === item),
			([, c]) => c,
		),
		(): TemplatesCase => ({}),
	)

const labPage = (item: string) => {
	const c = caseOf(item)
	return defineNativePage("DashboardTemplates", templatesIslandFixturePage(c), {
		...dashboardTemplatesSpec,
		props: (_route, envelope) => ({
			...envelope,
			search: c.template === undefined ? {} : { template: c.template },
			context: { ...envelope.context, requiresSession: true },
		}),
	})
}

export const lab = nativeShellLab("Dashboard templates", {
	path: "/lab/dashboard-templates",
	items: ITEMS,
	route: AppRoute.DashboardsTemplates({ search: {} }),
	orgId: "org_lab_dashboard_templates",
	page: (item) => labPage(item),
})
