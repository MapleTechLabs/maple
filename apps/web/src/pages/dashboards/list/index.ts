// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { type AppPreload, preloadQuery } from "../../../queries/define"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ListProps } from "./def"
import { ListPage } from "./ListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const dashboardsListSpec: NativePageSpec<"Dashboards", ListProps> = {
	routes: ["Dashboards"],
	propsSchema: ListProps,
	props: (route, envelope) => ({ ...envelope, search: route.search }),
	breadcrumbs: [{ label: "Dashboards", isPageHeading: true }],
	// The rows are the org's live collection; the viewer's grants gate the create and edit actions.
	preload: (_route, { context }): ReadonlyArray<AppPreload> =>
		context.requiresSession ? [preloadQuery(ReadSessionGrants, { orgId: context.orgId })] : [],
}

/** `/dashboards`: the org's dashboards. One instance per org; search changes arrive as props. */
export const page = defineNativePage("DashboardsList", ListPage, dashboardsListSpec)
