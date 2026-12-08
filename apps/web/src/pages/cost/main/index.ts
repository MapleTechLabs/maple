// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { CostPage } from "./CostPage"
import { COST_BREADCRUMBS, type CostProps, CostProps as CostPropsSchema } from "./def"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const costPageSpec: NativePageSpec<"Cost", CostProps> = {
	routes: ["Cost"],
	propsSchema: CostPropsSchema,
	// One instance per org: a new range, grouping, order or filter arrives as props.
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: COST_BREADCRUMBS,
}

/** `/cost`: what the org's cloud and AI accounts billed each day, by provider and service. */
export const page = defineNativePage("Cost", CostPage, costPageSpec)
