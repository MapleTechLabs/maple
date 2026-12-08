// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec, nativeTopbar } from "../../../island"
import { WidgetEditorProps } from "./def"
import { WidgetTopbar, WidgetTopbarProps } from "./Topbar"
import { WidgetEditorPage } from "./WidgetEditorPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const dashboardWidgetSpec: NativePageSpec<"DashboardWidget", WidgetEditorProps> = {
	routes: ["DashboardWidget"],
	// One instance per widget.
	key: (route) => `${route.dashboardId}/${route.widgetId}`,
	propsSchema: WidgetEditorProps,
	props: (route, envelope) => ({
		...envelope,
		dashboardId: route.dashboardId,
		widgetId: route.widgetId,
		search: route.search,
	}),
	breadcrumbs: [{ label: "Dashboards", href: "/dashboards" }, { label: "Loading…" }],
	topbar: nativeTopbar(WidgetTopbar, WidgetTopbarProps),
}

/** `/dashboards/$id/widgets/$widgetId`: one widget's editor; Cancel and Apply sit in the top bar. */
export const page = defineNativePage("DashboardWidget", WidgetEditorPage, dashboardWidgetSpec)
