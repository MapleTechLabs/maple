// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { OverviewPage, type OverviewProps, OverviewProps as OverviewPropsSchema } from "./OverviewPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const overviewPageSpec: NativePageSpec<"Infra", OverviewProps> = {
	routes: ["Infra"],
	// One instance per org: a window change arrives as props.
	key: () => "infra",
	propsSchema: OverviewPropsSchema,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Infrastructure", isPageHeading: true }],
}

/** `/infra`: every source's health, what needs a look first. */
export const page = defineNativePage("InfraOverview", OverviewPage, overviewPageSpec)
