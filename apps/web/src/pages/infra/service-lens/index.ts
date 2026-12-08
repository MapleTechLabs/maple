// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import {
	ServiceLensPage,
	type ServiceLensProps,
	ServiceLensProps as ServiceLensPropsSchema,
} from "./ServiceLensPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const serviceLensPageSpec: NativePageSpec<
	"InfraKubernetesServices" | "InfraKubernetesService",
	ServiceLensProps
> = {
	routes: ["InfraKubernetesServices", "InfraKubernetesService"],
	// One instance spans both routes, so picking a service keeps the rail.
	key: () => "lens",
	propsSchema: ServiceLensPropsSchema,
	props: (route, envelope) => ({
		serviceName: route._tag === "InfraKubernetesService" ? route.serviceName : null,
		search: route.search,
		...envelope,
	}),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: "Kubernetes", href: "/infra/kubernetes" },
		{ label: "Services", href: "/infra/kubernetes/services" },
	],
}

/** `/infra/kubernetes/services` and `/infra/kubernetes/services/$serviceName`: the service lens. */
export const page = defineNativePage("InfraKubernetesServiceLens", ServiceLensPage, serviceLensPageSpec)
