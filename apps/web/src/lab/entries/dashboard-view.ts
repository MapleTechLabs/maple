// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { dashboardViewSpec } from "../../native/pages/dashboards/view"
import { VIEW_DASHBOARD_ID, viewIslandFixturePage } from "../../native/pages/dashboards/view/fixtures"
import { type ViewCase, VIEW_STATES } from "../../native/pages/dashboards/view-states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/dashboard-view?item=<state>`: one dashboard (Effect UI) inside the real shell, one state at
// a time, over the fixtures its parity test holds to the Foldkit baselines. Its grips, keys and
// menus work here; writes land nowhere.

const ITEMS = [
	"loaded",
	...Arr.filter(
		Arr.map(VIEW_STATES, ([name]) => name),
		(name) => name !== "loaded",
	),
] as const

const caseOf = (item: string): ViewCase =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(VIEW_STATES, ([name]) => name === item),
			([, c]) => c,
		),
		(): ViewCase => ({}),
	)

const labPage = (item: string) => {
	const c = caseOf(item)
	return defineNativePage("DashboardView", viewIslandFixturePage(c, { isChartReady: true }), {
		...dashboardViewSpec,
		props: (route, envelope) => ({
			...envelope,
			dashboardId: VIEW_DASHBOARD_ID,
			search: route.search,
			context: { ...envelope.context, requiresSession: true },
		}),
	})
}

export const lab = nativeShellLab("Dashboard view", {
	path: "/lab/dashboard-view",
	items: ITEMS,
	route: (item) =>
		AppRoute.Dashboard({
			dashboardId: AppRoute.Dashboard.fields.dashboardId.make(VIEW_DASHBOARD_ID),
			search: caseOf(item).search ?? {},
		}),
	orgId: "org_lab_dashboard_view",
	page: (item) => labPage(item),
})
