// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { PROVIDERS } from "../../../../page/kit/providers"
import { defineNativePage, type NativePageSpec } from "../../../island"
import { ZoneProps } from "./def"
import { ZonePage } from "./ZonePage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const zonePageSpec: NativePageSpec<"InfraCloudflareZone", ZoneProps> = {
	routes: ["InfraCloudflareZone"],
	key: (route) => route.zoneName,
	propsSchema: ZoneProps,
	props: (route, envelope) => ({ zoneName: route.zoneName, search: route.search, ...envelope }),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: PROVIDERS.cloudflare.name, href: PROVIDERS.cloudflare.infraHref },
	],
	hasSource: true,
}

/** `/infra/cloudflare/$zoneName`: one zone's traffic, DNS and security; another zone is another instance. */
export const page = defineNativePage("InfraCloudflareZone", ZonePage, zonePageSpec)
