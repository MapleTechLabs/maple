// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { VercelProjectPage, VercelProjectProps } from "./VercelProjectPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const vercelProjectPageSpec: NativePageSpec<"InfraVercelProject", VercelProjectProps> = {
	routes: ["InfraVercelProject"],
	key: (route) => route.projectId,
	propsSchema: VercelProjectProps,
	props: (route, envelope) => ({ projectId: route.projectId, search: route.search, ...envelope }),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: "Vercel", href: "/infra/vercel" },
	],
}

/** `/infra/vercel/$projectId`: one project's requests, errors, deployments and AI Gateway use. */
export const page = defineNativePage("InfraVercelProject", VercelProjectPage, vercelProjectPageSpec)
