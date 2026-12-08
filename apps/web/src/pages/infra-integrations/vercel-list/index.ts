// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { VercelListPage, VercelListProps } from "./VercelListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const vercelListPageSpec: NativePageSpec<"InfraVercel", VercelListProps> = {
	routes: ["InfraVercel"],
	propsSchema: VercelListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Infrastructure", href: "/infra" }, { label: "Vercel" }],
}

/** `/infra/vercel`: Vercel projects and AI Gateway usage, or the connect prompt. Search arrives as props. */
export const page = defineNativePage("InfraVercel", VercelListPage, vercelListPageSpec)
