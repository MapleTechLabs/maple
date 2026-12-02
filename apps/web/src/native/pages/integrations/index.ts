// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { NativePageSpec } from "../../island"
import { IntegrationsHubProps } from "./IntegrationsHubPage"

/**
 * The hub's island spec, shared with the shell lab. Not registered yet: `/integrations?integration=`
 * (each provider's card) is still the Foldkit page's, and the route is one page.
 */
export const integrationsHubPageSpec: NativePageSpec<"Integrations", typeof IntegrationsHubProps.Type> = {
	routes: ["Integrations"],
	propsSchema: IntegrationsHubProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Settings", href: "/settings" }, { label: "Integrations" }],
}
