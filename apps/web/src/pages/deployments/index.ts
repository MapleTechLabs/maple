// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../island"
import { preloadQuery } from "../../queries/define"
import { ListDeployments } from "../../queries/deployments"
import { DeploymentsPage, DeploymentsProps } from "./DeploymentsPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const deploymentsPageSpec: NativePageSpec<"Deployments", typeof DeploymentsProps.Type> = {
	routes: ["Deployments"],
	key: () => "deployments",
	propsSchema: DeploymentsProps,
	props: (route, envelope) => ({ ...envelope, search: route.search }),
	breadcrumbs: [{ label: "Deployments", isPageHeading: true }],
	// The nav link warms the list; a viewer without the grant answers it with a 403.
	preload: (_route, envelope) => [preloadQuery(ListDeployments, { orgId: envelope.context.orgId })],
}

/** `/deployments`: deploys recorded from CI, for roles that record them. */
export const page = defineNativePage("Deployments", DeploymentsPage, deploymentsPageSpec)
