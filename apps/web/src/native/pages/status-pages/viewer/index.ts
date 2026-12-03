// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { statusPagesHref } from "../api"
import { ViewerPage, ViewerProps } from "./ViewerPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const statusPageViewSpec: NativePageSpec<"StatusPageView", typeof ViewerProps.Type> = {
	routes: ["StatusPageView"],
	key: (route) => route.pageId,
	propsSchema: ViewerProps,
	props: (route, envelope) => ({ pageId: route.pageId, ...envelope }),
	breadcrumbs: [{ label: "Status pages", href: statusPagesHref() }],
}

/** `/status-pages/$pageId/view`: one instance per page. */
export const page = defineNativePage("StatusPageView", ViewerPage, statusPageViewSpec)
