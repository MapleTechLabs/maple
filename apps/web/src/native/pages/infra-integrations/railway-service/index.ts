// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { PROVIDERS } from "../../../../page/kit/providers"
import { defineNativePage, type NativePageSpec } from "../../../island"
import { RailwayServicePage, RailwayServiceProps } from "./RailwayServicePage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const railwayServicePageSpec: NativePageSpec<"InfraRailwayService", typeof RailwayServiceProps.Type> =
	{
		routes: ["InfraRailwayService"],
		key: (route) => `InfraRailwayService:${route.serviceId}`,
		propsSchema: RailwayServiceProps,
		props: (route, envelope) => ({ serviceId: route.serviceId, search: route.search, ...envelope }),
		breadcrumbs: [
			{ label: "Infrastructure", href: "/infra" },
			{ label: PROVIDERS.railway.name, href: PROVIDERS.railway.infraHref },
		],
		hasSource: true,
	}

/** `/infra/railway/$serviceId`: one instance per service id; an environment or window change arrives as props. */
export const page = defineNativePage("InfraRailwayService", RailwayServicePage, railwayServicePageSpec)
