// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { DashboardId } from "@maple/domain/http"
import { defineNativePage } from "../../native/island"
import { dashboardWidgetSpec } from "../../native/pages/dashboards/widget"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { PROMQL_LAB_ITEMS, type PromqlLabItem, promqlLabPage } from "../promql-widget-lab"

// `/lab/promql-widget?item=<state>`: the widget editor (Effect UI) over a PromQL line chart inside the
// real shell: `error` for a parse error, `metrics` and `values` for the autocomplete's lists.

const labPage = (item: PromqlLabItem) =>
	defineNativePage("DashboardWidget", promqlLabPage(item), {
		...dashboardWidgetSpec,
		props: (_route, envelope) => ({
			...envelope,
			dashboardId: DashboardId.make("dash_platform"),
			widgetId: "rate",
			search: {},
			context: { ...envelope.context, requiresSession: true },
		}),
	})

export const lab = nativeShellLab("PromQL widget", {
	path: "/lab/promql-widget",
	items: PROMQL_LAB_ITEMS,
	route: AppRoute.DashboardWidget({
		dashboardId: DashboardId.make("dash_platform"),
		widgetId: "rate",
		search: {},
	}),
	orgId: "org_lab_promql_widget",
	page: (item) => labPage(item),
})
