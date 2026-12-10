// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import type { SourceDetailProps } from "./def"
import { SourceDetailProps as Props } from "./def"
import { SourceDetailPage } from "./SourceDetailPage"
import { preloadQuery } from "../../../queries/define"
import { ListSources } from "../../../queries/sources"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const sourceDetailPageSpec: NativePageSpec<"Source", SourceDetailProps> = {
	routes: ["Source"],
	// One instance per source; a tab link keeps it (the tab is a prop).
	key: (route) => route.sourceId,
	propsSchema: Props,
	props: (route, envelope) => ({ sourceId: route.sourceId, search: route.search, ...envelope }),
	// The page reports the source's name once the list has it.
	breadcrumbs: [{ label: "Sources", href: "/sources" }, { label: "Source" }],
	// A source link warms the list the page finds the source in.
	preload: (_route, envelope) => [preloadQuery(ListSources, { orgId: envelope.context.orgId })],
}

/** `/sources/$sourceId`: one source's overview, setup or connection, and settings. */
export const page = defineNativePage("SourceDetail", SourceDetailPage, sourceDetailPageSpec)
