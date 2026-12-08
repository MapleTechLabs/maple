// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { PodDetailPage, type PodDetailProps, PodDetailProps as PodDetailPropsSchema } from "./PodDetailPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const podDetailPageSpec: NativePageSpec<"InfraKubernetesPod", PodDetailProps> = {
	routes: ["InfraKubernetesPod"],
	key: (route) => route.podName,
	propsSchema: PodDetailPropsSchema,
	props: (route, envelope) => ({ podName: route.podName, search: route.search, ...envelope }),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: "Kubernetes", href: "/infra/kubernetes" },
		{ label: "Pods", href: "/infra/kubernetes/pods" },
	],
	hasSource: true,
}

/** `/infra/kubernetes/pods/$podName`: one instance per pod name; a window change arrives as props. */
export const page = defineNativePage("InfraKubernetesPod", PodDetailPage, podDetailPageSpec)
