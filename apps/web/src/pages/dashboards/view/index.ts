// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { LoadChartRuntime } from "../../../queries/chart-env"
import { ReadDashboardShares } from "../../../queries/dashboard-view"
import { type AppPreload, preloadQuery } from "../../../queries/define"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ViewProps } from "./def"
import { ViewPage } from "./ViewPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const dashboardViewSpec: NativePageSpec<"Dashboard", ViewProps> = {
	routes: ["Dashboard"],
	key: (route) => route.dashboardId,
	propsSchema: ViewProps,
	props: (route, envelope) => ({ ...envelope, dashboardId: route.dashboardId, search: route.search }),
	breadcrumbs: [{ label: "Dashboards", href: "/dashboards" }, { label: "Loading…" }],
	// The board is the live collection; the chart library, the shares and the grants load beside it.
	preload: (route, { context }): ReadonlyArray<AppPreload> => [
		preloadQuery(LoadChartRuntime, {}),
		preloadQuery(ReadDashboardShares, { dashboardId: route.dashboardId, generation: 0 }),
		...(context.requiresSession ? [preloadQuery(ReadSessionGrants, { orgId: context.orgId })] : []),
	],
}

/** `/dashboards/$id`: one instance per dashboard; `mode=edit` and the viewer's controls are search. */
export const page = defineNativePage("DashboardView", ViewPage, dashboardViewSpec)
