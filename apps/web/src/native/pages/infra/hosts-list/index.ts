// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { HostsListPage, HostsListProps } from "./HostsListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const hostsListPageSpec: NativePageSpec<"InfraHosts", typeof HostsListProps.Type> = {
	routes: ["InfraHosts"],
	propsSchema: HostsListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Infrastructure", href: "/infra" }, { label: "Hosts" }],
}

/** `/infra/hosts`: the host fleet. One instance per org; search changes arrive as props. */
export const page = defineNativePage("InfraHosts", HostsListPage, hostsListPageSpec)
