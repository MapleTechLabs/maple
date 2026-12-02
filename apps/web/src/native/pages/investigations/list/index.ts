// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { InvestigationsListPage, ListProps } from "./ListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const investigationsListPageSpec: NativePageSpec<"Investigations", typeof ListProps.Type> = {
	routes: ["Investigations"],
	propsSchema: ListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Investigations", isPageHeading: true }],
}

/** `/investigations`: one instance; a search change arrives as props. */
export const page = defineNativePage("InvestigationsList", InvestigationsListPage, investigationsListPageSpec)
