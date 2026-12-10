// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { NodesListPage, NodesListProps } from "./NodesListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const nodesListPageSpec: NativePageSpec<"InfraKubernetesNodes", typeof NodesListProps.Type> = {
	routes: ["InfraKubernetesNodes"],
	propsSchema: NodesListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: "Kubernetes", href: "/infra/kubernetes" },
		{ label: "Nodes" },
	],
}

/** `/infra/kubernetes/nodes`: the node fleet. One instance per org; search changes arrive as props. */
export const page = defineNativePage("InfraKubernetesNodes", NodesListPage, nodesListPageSpec)
