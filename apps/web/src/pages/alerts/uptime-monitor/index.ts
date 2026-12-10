// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { UPTIME_MONITOR_BREADCRUMBS, UptimeMonitorProps } from "./def"
import { UptimeMonitorPage } from "./UptimeMonitorPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const uptimeMonitorPageSpec: NativePageSpec<"AlertsUptimeMonitor", UptimeMonitorProps> = {
	routes: ["AlertsUptimeMonitor"],
	// One instance per monitor.
	key: (route) => route.monitorId,
	propsSchema: UptimeMonitorProps,
	props: (route, envelope) => ({ monitorId: route.monitorId, ...envelope }),
	breadcrumbs: UPTIME_MONITOR_BREADCRUMBS,
}

/** `/alerts/uptime/$monitorId`. */
export const page = defineNativePage("AlertsUptimeMonitor", UptimeMonitorPage, uptimeMonitorPageSpec)
