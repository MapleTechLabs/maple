// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { ConnectPage } from "./ConnectPage"
import { ConnectProps } from "./def"
import { preloadQuery } from "../../../queries/define"
import { ListSources } from "../../../queries/sources"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const connectPageSpec: NativePageSpec<"SourcesNew", ConnectProps> = {
	routes: ["SourcesNew"],
	// One instance per visit: `?platform=` or `?integration=` moves between the steps (a prop), so a
	// created source keeps its trail when the route moves on.
	key: () => "SourcesNew",
	propsSchema: ConnectProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	// The page reports its own once it knows the platform or integration.
	breadcrumbs: [{ label: "Sources", href: "/sources" }, { label: "Connect source" }],
	// A push form and an integration's step read the sources list.
	preload: (_route, envelope) => [preloadQuery(ListSources, { orgId: envelope.context.orgId })],
}

/** `/sources/new`: the picker, a push source's form and token, and each data integration's steps. */
export const page = defineNativePage("SourcesNew", ConnectPage, connectPageSpec)
