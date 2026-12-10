// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { CloudflareListPage } from "./CloudflareListPage"
import { CloudflareListProps } from "./def"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const cloudflareListPageSpec: NativePageSpec<"InfraCloudflare", CloudflareListProps> = {
	routes: ["InfraCloudflare"],
	propsSchema: CloudflareListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Infrastructure", href: "/infra" }, { label: "Cloudflare" }],
	hasSource: true,
}

/** `/infra/cloudflare`: zones, Workers and queues, or why there are none yet. */
export const page = defineNativePage("InfraCloudflare", CloudflareListPage, cloudflareListPageSpec)
