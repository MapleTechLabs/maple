// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { UPTIME_FORM_BREADCRUMBS, UptimeFormProps } from "./def"
import { UptimeFormPage } from "./UptimeFormPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const uptimeFormPageSpec: NativePageSpec<"AlertsUptimeNew", UptimeFormProps> = {
	routes: ["AlertsUptimeNew"],
	// One instance per monitor being edited, or the new one.
	key: (route) => route.search.monitorId ?? "new",
	propsSchema: UptimeFormProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: UPTIME_FORM_BREADCRUMBS,
}

/** `/alerts/uptime/new`. */
export const page = defineNativePage("AlertsUptimeNew", UptimeFormPage, uptimeFormPageSpec)
