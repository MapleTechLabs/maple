// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { WorkloadProps } from "./def"
import { WorkloadPage } from "./WorkloadPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const workloadPageSpec: NativePageSpec<"InfraGcpResource", WorkloadProps> = {
	routes: ["InfraGcpResource"],
	key: (route) => `${route.service}:${route.name}`,
	propsSchema: WorkloadProps,
	props: (route, envelope) => ({
		service: route.service,
		name: route.name,
		search: route.search,
		...envelope,
	}),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: "Google Cloud", href: "/infra/gcp" },
	],
	hasSource: true,
}

/** `/infra/gcp/$service/$name`: one workload, or a Cloud SQL instance; each is its own instance. */
export const page = defineNativePage("InfraGcpResource", WorkloadPage, workloadPageSpec)
