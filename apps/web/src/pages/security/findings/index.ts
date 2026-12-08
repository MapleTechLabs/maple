// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../sources"
import { FindingsPage, FindingsProps } from "./FindingsPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const findingsPageSpec: NativePageSpec<"SecurityFindings", typeof FindingsProps.Type> = {
	routes: ["SecurityFindings"],
	// One instance across filters: the URL is the state, so the list follows it.
	key: () => "security-findings",
	propsSchema: FindingsProps,
	props: (route, envelope) => ({ ...envelope, search: route.search }),
	breadcrumbs: breadcrumbsOf("findings"),
}

/** `/security/findings`: every Security source's findings on one list, worst first, in the Security frame. */
export const page = defineNativePage("SecurityFindings", FindingsPage, findingsPageSpec)
