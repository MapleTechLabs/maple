// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { PodsListProps } from "./def"
import type { PodsListProps as PodsListPropsType } from "./def"
import { PodsListPage } from "./PodsListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const podsListPageSpec: NativePageSpec<"InfraKubernetesPods", PodsListPropsType> = {
	routes: ["InfraKubernetesPods"],
	propsSchema: PodsListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: "Kubernetes", href: "/infra/kubernetes" },
		{ label: "Pods" },
	],
}

/** `/infra/kubernetes/pods`: the pod fleet. One instance per org; search changes (and the peek) arrive as props. */
export const page = defineNativePage("InfraKubernetesPods", PodsListPage, podsListPageSpec)
