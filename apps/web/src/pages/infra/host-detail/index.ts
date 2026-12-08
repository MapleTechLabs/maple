// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { HostDetailPage, HostDetailProps } from "./HostDetailPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const hostDetailPageSpec: NativePageSpec<"InfraHost", HostDetailProps> = {
	routes: ["InfraHost"],
	key: (route) => route.hostName,
	propsSchema: HostDetailProps,
	props: (route, envelope) => ({ hostName: route.hostName, search: route.search, ...envelope }),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: "Hosts", href: "/infra/hosts" },
	],
	hasSource: true,
}

/** `/infra/hosts/$hostName`: one instance per host; a window change arrives as props. */
export const page = defineNativePage("InfraHost", HostDetailPage, hostDetailPageSpec)
