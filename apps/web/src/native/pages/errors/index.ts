// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../island"
import { ErrorsHubPage, ErrorsHubProps } from "./HubPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const errorsHubPageSpec: NativePageSpec<"Errors", typeof ErrorsHubProps.Type> = {
	routes: ["Errors"],
	propsSchema: ErrorsHubProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Errors", isPageHeading: true }],
}

/** `/errors`: the issues list. One instance per org; search changes arrive as props. */
export const hubPage = defineNativePage("ErrorsHub", ErrorsHubPage, errorsHubPageSpec)
