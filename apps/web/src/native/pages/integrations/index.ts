// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../island"
import { breadcrumbsOf, IntegrationsHubPage, IntegrationsHubProps } from "./IntegrationsHubPage"

/** `/integrations` (the hub, or one integration's page with `?integration=`): the island spec, shared with the shell lab. */
export const integrationsHubPageSpec: NativePageSpec<"Integrations", typeof IntegrationsHubProps.Type> = {
	routes: ["Integrations"],
	propsSchema: IntegrationsHubProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	// The hub's trail until the page reports its own (an integration's name on its page).
	breadcrumbs: breadcrumbsOf(undefined),
}

/** One instance for the hub and every integration's page, as the Foldkit page was. */
export const page = defineNativePage("Integrations", IntegrationsHubPage, integrationsHubPageSpec)
