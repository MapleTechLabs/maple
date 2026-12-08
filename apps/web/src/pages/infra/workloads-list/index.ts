// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { WorkloadsListPage, WorkloadsListProps, type WorkloadsListPropsType } from "./WorkloadsListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const workloadsListPageSpec: NativePageSpec<"InfraKubernetesWorkloads", WorkloadsListPropsType> = {
	routes: ["InfraKubernetesWorkloads"],
	propsSchema: WorkloadsListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: "Kubernetes", href: "/infra/kubernetes" },
		{ label: "Workloads" },
	],
}

/** `/infra/kubernetes/workloads`: one workload kind's fleet. One instance per org; search changes arrive as props. */
export const page = defineNativePage("InfraKubernetesWorkloads", WorkloadsListPage, workloadsListPageSpec)
