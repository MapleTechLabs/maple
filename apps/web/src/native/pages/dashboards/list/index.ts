// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { ListProps } from "./def"
import { ListPage } from "./ListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const dashboardsListSpec: NativePageSpec<"Dashboards", typeof ListProps.Type> = {
	routes: ["Dashboards"],
	propsSchema: ListProps,
	props: (route, envelope) => ({ ...envelope, search: route.search }),
	breadcrumbs: [{ label: "Dashboards", isPageHeading: true }],
}

/** `/dashboards`: the org's dashboards. One instance per org; search changes arrive as props. */
export const page = defineNativePage("DashboardsList", ListPage, dashboardsListSpec)
