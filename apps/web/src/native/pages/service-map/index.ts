// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../island"
import { ServiceMapPage, ServiceMapProps } from "./ServiceMapPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const serviceMapPageSpec: NativePageSpec<"ServiceMap", ServiceMapProps> = {
	routes: ["ServiceMap"],
	propsSchema: ServiceMapProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Service map", isPageHeading: true }],
}

/** `/service-map`: one instance per org; search changes (window, environment, focus, view) arrive as props. */
export const page = defineNativePage("ServiceMap", ServiceMapPage, serviceMapPageSpec)
