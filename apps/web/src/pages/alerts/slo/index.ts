// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { SLO_BREADCRUMBS, SloProps } from "./def"
import { SloPage } from "./SloPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const sloPageSpec: NativePageSpec<"AlertsSlo", SloProps> = {
	routes: ["AlertsSlo"],
	// One instance per SLO.
	key: (route) => route.sloId,
	propsSchema: SloProps,
	props: (route, envelope) => ({ sloId: route.sloId, ...envelope }),
	breadcrumbs: SLO_BREADCRUMBS,
}

/** `/alerts/slos/$sloId`. */
export const page = defineNativePage("AlertsSlo", SloPage, sloPageSpec)
