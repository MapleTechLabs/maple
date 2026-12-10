// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { PlanetscaleListPage, PlanetscaleListProps } from "./PlanetscaleListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const planetscaleListPageSpec: NativePageSpec<"InfraPlanetscale", typeof PlanetscaleListProps.Type> = {
	routes: ["InfraPlanetscale"],
	propsSchema: PlanetscaleListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Infrastructure", href: "/infra" }, { label: "PlanetScale" }],
	hasSource: true,
}

/** `/infra/planetscale`: the database fleet, or the connect prompt. One instance per org; search arrives as props. */
export const page = defineNativePage("InfraPlanetscale", PlanetscaleListPage, planetscaleListPageSpec)
