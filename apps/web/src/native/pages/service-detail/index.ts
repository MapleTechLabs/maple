// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../island"
import { ServiceDetailPage } from "./ServiceDetailPage"
import { ServiceDetailProps } from "./state"

/** The island spec, shared with the shell labs, which mount the page on fixtures under it. */
export const serviceDetailPageSpec: NativePageSpec<"Service", ServiceDetailProps> = {
	routes: ["Service"],
	// One instance per service; tab, environment and window changes arrive as props.
	key: (route) => route.serviceName,
	propsSchema: ServiceDetailProps,
	props: (route, envelope) => ({ serviceName: route.serviceName, search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Services", href: "/services" }],
}

/** `/services/$serviceName`. */
export const detailPage = defineNativePage("ServiceDetail", ServiceDetailPage, serviceDetailPageSpec)
