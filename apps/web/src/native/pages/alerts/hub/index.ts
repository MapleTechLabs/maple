// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import type { AlertsTab } from "../../../../route/search"
import { ListMonitors } from "../../../queries/alerts-core"
import {
	ListEscalationChains,
	ListHubDeliveries,
	ListHubSchedules,
	ListMaintenanceWindows,
	ListRoutingDeliveries,
	ListServiceNamespaces,
	ListSloRows,
} from "../../../queries/alerts-hub"
import { type AppPreload, preloadQuery } from "../../../queries/define"
import { ListOrgMembers } from "../../../queries/oncall"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { byOrg, onTab } from "./def"
import { HubPage, HubProps } from "./HubPage"

/** The hub's HTTP reads for `props.tab`, with the tab gates its queries use; rules and incidents are live. */
export const alertsHubPreload = (props: HubProps): ReadonlyArray<AppPreload> => {
	const on = (...tabs: ReadonlyArray<AlertsTab>) => onTab(...tabs)({ props })
	const org = byOrg(props)
	const routing = on("routing")
	const uptime = on("uptime")
	const slos = on("slos")
	const chains = on("routing", "on-call")
	const members = on("inbox", "on-call", "routing")
	const windows = on("maintenance", "silences")
	return [
		preloadQuery(ListHubDeliveries, org),
		preloadQuery(ListHubSchedules, org),
		...(props.context.requiresSession ? [preloadQuery(ReadSessionGrants, org)] : []),
		...(routing === undefined ? [] : [preloadQuery(ListRoutingDeliveries, routing)]),
		...(uptime === undefined
			? []
			: [preloadQuery(ListMonitors, uptime), preloadQuery(ListServiceNamespaces, uptime)]),
		...(slos === undefined ? [] : [preloadQuery(ListSloRows, slos)]),
		...(chains === undefined ? [] : [preloadQuery(ListEscalationChains, chains)]),
		...(members === undefined ? [] : [preloadQuery(ListOrgMembers, members)]),
		...(windows === undefined ? [] : [preloadQuery(ListMaintenanceWindows, windows)]),
	]
}

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const hubPageSpec: NativePageSpec<"Alerts" | "AlertsSection", HubProps> = {
	routes: ["Alerts", "AlertsSection"],
	// One instance per org: a section change keeps what the last one read.
	key: () => "alerts",
	propsSchema: HubProps,
	props: (route, envelope) => hubPropsOf(route, envelope),
	breadcrumbs: [{ label: "Alerts", href: "/alerts" }, { label: "Inbox" }],
	preload: (route, envelope) => alertsHubPreload(hubPropsOf(route, envelope)),
}

const hubPropsOf = (
	route: Parameters<NativePageSpec<"Alerts" | "AlertsSection", HubProps>["props"]>[0],
	envelope: Parameters<NativePageSpec<"Alerts" | "AlertsSection", HubProps>["props"]>[1],
): HubProps =>
	route._tag === "AlertsSection"
		? { tab: route.section, search: route.search, ...envelope }
		: { tab: "inbox", search: withoutLegacyTab(route.search), ...envelope }

/** `/alerts`' legacy `tab` redirects to its section's own path; it is no hub filter. */
const withoutLegacyTab = <S extends { readonly tab?: string | undefined }>({ tab: _legacy, ...search }: S) =>
	search

/** `/alerts` and `/alerts/<section>`. */
export const page = defineNativePage("AlertsHub", HubPage, hubPageSpec)
