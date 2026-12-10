// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../island"
import { SourcesListPage, SourcesListProps } from "./SourcesListPage"
import { preloadQuery } from "../../queries/define"
import { ListSources } from "../../queries/sources"
import { ListSourcesUsage } from "../../queries/sources"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const sourcesListPageSpec: NativePageSpec<"Sources", typeof SourcesListProps.Type> = {
	routes: ["Sources"],
	// Another `/sources?q=` link on the open list (the sidebar's, a hub row's) enters it again with
	// that search, as the Foldkit page's `routeChanged` replaced it; typing never changes the URL.
	key: (route) => `Sources:${route.search.q ?? ""}`,
	propsSchema: SourcesListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Sources", isPageHeading: true }],
	// A sources link warms the list and the volumes the page reads.
	preload: (_route, envelope) => [
		preloadQuery(ListSources, { orgId: envelope.context.orgId }),
		preloadQuery(ListSourcesUsage, { orgId: envelope.context.orgId }),
	],
}

/** `/sources`: every source the org sends from. */
export const page = defineNativePage("SourcesList", SourcesListPage, sourcesListPageSpec)
