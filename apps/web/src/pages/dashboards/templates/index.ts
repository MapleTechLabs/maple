// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { TemplatesProps } from "./def"
import { TemplatesPage } from "./TemplatesPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const dashboardTemplatesSpec: NativePageSpec<"DashboardsTemplates", TemplatesProps> = {
	routes: ["DashboardsTemplates"],
	propsSchema: TemplatesProps,
	props: (route, envelope) => ({ ...envelope, search: route.search }),
	breadcrumbs: [{ label: "Dashboards", href: "/dashboards" }, { label: "Templates" }],
}

/** `/dashboards/templates`: the gallery; the selected template rides in `?template=`. */
export const page = defineNativePage("DashboardTemplates", TemplatesPage, dashboardTemplatesSpec)
