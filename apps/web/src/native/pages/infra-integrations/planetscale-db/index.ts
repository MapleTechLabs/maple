// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { PROVIDERS } from "../../../../page/kit/providers"
import { defineNativePage, type NativePageSpec } from "../../../island"
import { PlanetscaleDatabasePage, PlanetscaleDatabaseProps } from "./PlanetscaleDatabasePage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const planetscaleDatabasePageSpec: NativePageSpec<
	"InfraPlanetscaleDatabase",
	PlanetscaleDatabaseProps
> = {
	routes: ["InfraPlanetscaleDatabase"],
	key: (route) => `InfraPlanetscaleDatabase:${route.dbName}`,
	propsSchema: PlanetscaleDatabaseProps,
	props: (route, envelope) => ({ dbName: route.dbName, search: route.search, ...envelope }),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: PROVIDERS.planetscale.name, href: PROVIDERS.planetscale.infraHref },
	],
	hasSource: true,
}

/** `/infra/planetscale/$dbName`: one instance per database; branch filters and the window arrive as props. */
export const page = defineNativePage(
	"InfraPlanetscaleDatabase",
	PlanetscaleDatabasePage,
	planetscaleDatabasePageSpec,
)
