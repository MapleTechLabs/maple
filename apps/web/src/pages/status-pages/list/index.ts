// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { ListPage, ListProps } from "./ListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const statusPagesListSpec: NativePageSpec<"StatusPages", typeof ListProps.Type> = {
	routes: ["StatusPages"],
	propsSchema: ListProps,
	props: (_route, envelope) => envelope,
	breadcrumbs: [{ label: "Status pages", isPageHeading: true }],
}

/** `/status-pages`: every status page of the org. */
export const page = defineNativePage("StatusPages", ListPage, statusPagesListSpec)
