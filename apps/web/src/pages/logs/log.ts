// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { decodeLogKey } from "@maple/views/lib/log-key"
import { defineNativePage, type NativePageSpec } from "../../island"
import { logArgsOf, LogPage, LogPageProps } from "./LogPage"
import { preloadQuery } from "../../queries/define"
import { GetLog } from "../../queries/logs"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const logPageSpec: NativePageSpec<"Log", LogPageProps> = {
	routes: ["Log"],
	// One instance per log key, so picking another log mounts a fresh page.
	key: (route) => route.logId,
	propsSchema: LogPageProps,
	props: (route, envelope) => ({ logId: route.logId, ...envelope }),
	breadcrumbs: [{ label: "Logs", href: "/logs" }, { label: "Loading…" }],
	// A log link warms the one read the page shows.
	preload: (route, envelope) => {
		const key = decodeLogKey(route.logId)
		return key === null ? [] : [preloadQuery(GetLog, logArgsOf(envelope.context.orgId, key))]
	},
}

/** `/logs/$logId`. */
export const page = defineNativePage("Log", LogPage, logPageSpec)
