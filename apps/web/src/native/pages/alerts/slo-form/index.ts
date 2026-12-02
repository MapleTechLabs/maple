// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { SLO_FORM_BREADCRUMBS, SloFormPage, SloFormProps } from "./SloFormPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const sloFormPageSpec: NativePageSpec<"AlertsSloNew", typeof SloFormProps.Type> = {
	routes: ["AlertsSloNew"],
	// One instance per SLO being edited, or the new one.
	key: (route) => route.search.sloId ?? "new",
	propsSchema: SloFormProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: SLO_FORM_BREADCRUMBS,
}

/** `/alerts/slos/new`. */
export const page = defineNativePage("AlertsSloNew", SloFormPage, sloFormPageSpec)
