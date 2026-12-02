// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { InvestigationPage, InvestigationProps } from "./InvestigationPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const investigationPageSpec: NativePageSpec<"Investigation", InvestigationProps> = {
	routes: ["Investigation"],
	// One instance per investigation; the tab and the open action arrive as props.
	key: (route) => route.id,
	propsSchema: InvestigationProps,
	props: (route, envelope) => ({ id: route.id, search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Investigations", href: "/investigations" }, { label: "Loading…" }],
}

/** `/investigations/$id`. */
export const page = defineNativePage("Investigation", InvestigationPage, investigationPageSpec)
