// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import {
	WorkloadDetailPage,
	type WorkloadDetailProps,
	WorkloadDetailProps as WorkloadDetailPropsSchema,
} from "./WorkloadDetailPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const workloadDetailPageSpec: NativePageSpec<"InfraKubernetesWorkload", WorkloadDetailProps> = {
	routes: ["InfraKubernetesWorkload"],
	key: (route) => `${route.kind}/${route.workloadName}`,
	propsSchema: WorkloadDetailPropsSchema,
	props: (route, envelope) => ({
		kind: route.kind,
		workloadName: route.workloadName,
		search: route.search,
		...envelope,
	}),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: "Kubernetes", href: "/infra/kubernetes" },
		{ label: "Workloads", href: "/infra/kubernetes/workloads" },
	],
	hasSource: true,
}

/** `/infra/kubernetes/workloads/$kind/$workloadName`: one instance per workload; a window change arrives as props. */
export const page = defineNativePage("InfraKubernetesWorkload", WorkloadDetailPage, workloadDetailPageSpec)
