// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { GcpListProps } from "./def"
import { GcpListPage } from "./GcpListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const gcpListPageSpec: NativePageSpec<"InfraGcp", GcpListProps> = {
	routes: ["InfraGcp"],
	propsSchema: GcpListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Infrastructure", href: "/infra" }, { label: "Google Cloud" }],
	hasSource: true,
}

/** `/infra/gcp`: the Google Cloud workloads by view, and the resource inventory. */
export const page = defineNativePage("InfraGcp", GcpListPage, gcpListPageSpec)
