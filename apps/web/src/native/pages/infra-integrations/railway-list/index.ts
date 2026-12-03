// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { RailwayListPage, RailwayListProps } from "./RailwayListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const railwayListPageSpec: NativePageSpec<"InfraRailway", typeof RailwayListProps.Type> = {
	routes: ["InfraRailway"],
	propsSchema: RailwayListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Infrastructure", href: "/infra" }, { label: "Railway" }],
	hasSource: true,
}

/** `/infra/railway`: Railway services, or the connect card. One instance per org; search arrives as props. */
export const page = defineNativePage("InfraRailway", RailwayListPage, railwayListPageSpec)
