// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import {
	NodeDetailPage,
	type NodeDetailProps,
	NodeDetailProps as NodeDetailPropsSchema,
} from "./NodeDetailPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const nodeDetailPageSpec: NativePageSpec<"InfraKubernetesNode", NodeDetailProps> = {
	routes: ["InfraKubernetesNode"],
	key: (route) => route.nodeName,
	propsSchema: NodeDetailPropsSchema,
	props: (route, envelope) => ({ nodeName: route.nodeName, search: route.search, ...envelope }),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: "Kubernetes", href: "/infra/kubernetes" },
		{ label: "Nodes", href: "/infra/kubernetes/nodes" },
	],
	hasSource: true,
}

/** `/infra/kubernetes/nodes/$nodeName`: one instance per node; a window change arrives as props. */
export const page = defineNativePage("InfraKubernetesNode", NodeDetailPage, nodeDetailPageSpec)
