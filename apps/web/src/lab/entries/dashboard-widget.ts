// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { DashboardId } from "@maple/domain/http"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { dashboardWidgetSpec } from "../../native/pages/dashboards/widget"
import { widgetIslandFixturePage } from "../../native/pages/dashboards/widget/fixtures"
import { type WidgetCase, WIDGET_STATES } from "../../native/pages/dashboards/widget-states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/dashboard-widget?item=<state>`: the widget editor (Effect UI) inside the real shell, one state
// at a time, over the fixtures its parity test holds to the Foldkit baselines.

const ITEMS = [
	"chart",
	...Arr.filter(
		Arr.map(WIDGET_STATES, ([name]) => name),
		(name) => name !== "chart",
	),
] as const

const caseOf = (item: string): WidgetCase =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(WIDGET_STATES, ([name]) => name === item),
			([, c]) => c,
		),
		(): WidgetCase => ({ widgetId: "throughput" }),
	)

const labPage = (item: string) => {
	const c = caseOf(item)
	return defineNativePage("DashboardWidget", widgetIslandFixturePage(c), {
		...dashboardWidgetSpec,
		props: (_route, envelope) => ({
			...envelope,
			dashboardId: DashboardId.make("dash_platform"),
			widgetId: c.widgetId,
			search: {},
			context: { ...envelope.context, requiresSession: true },
		}),
	})
}

export const lab = nativeShellLab("Dashboard widget editor", {
	path: "/lab/dashboard-widget",
	items: ITEMS,
	route: AppRoute.DashboardWidget({
		dashboardId: DashboardId.make("dash_platform"),
		widgetId: "throughput",
		search: {},
	}),
	orgId: "org_lab_dashboard_widget",
	page: (item) => labPage(item),
})
