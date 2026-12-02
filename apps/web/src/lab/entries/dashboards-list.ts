// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { dashboardsListSpec } from "../../native/pages/dashboards/list"
import { listIslandFixturePage } from "../../native/pages/dashboards/list/fixtures"
import { type ListCase, LIST_STATES } from "../../native/pages/dashboards/list-states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/dashboards-list?item=<state>`: the dashboards list (Effect UI) inside the real shell, one state
// at a time, over the fixtures its parity test holds to the Foldkit baselines. Its row keys work here:
// J / K / arrows move the focus, Enter opens, Escape clears.

const ITEMS = [
	"rows",
	...Arr.filter(
		Arr.map(LIST_STATES, ([name]) => name),
		(name) => name !== "rows",
	),
] as const

const caseOf = (item: string): ListCase =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(LIST_STATES, ([name]) => name === item),
			([, c]) => c,
		),
		(): ListCase => ({}),
	)

const labPage = (item: string) => {
	const c = caseOf(item)
	return defineNativePage("DashboardsList", listIslandFixturePage(c), {
		...dashboardsListSpec,
		props: (_route, envelope) => ({
			...envelope,
			search: c.search ?? {},
			context: { ...envelope.context, requiresSession: true },
		}),
	})
}

export const lab = nativeShellLab("Dashboards list", {
	path: "/lab/dashboards-list",
	items: ITEMS,
	route: AppRoute.Dashboards({ search: {} }),
	orgId: "org_lab_dashboards_list",
	page: (item) => labPage(item),
})
