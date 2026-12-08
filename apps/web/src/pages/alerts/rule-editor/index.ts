// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { encodeJson } from "@maple/views/data/request-key"
import { defineNativePage, type NativePageSpec } from "../../../island"
import { RuleEditorPage } from "./RuleEditorPage"
import { RuleEditorProps } from "./def"
import { breadcrumbsOf } from "./view"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const ruleEditorPageSpec: NativePageSpec<"AlertsCreate", RuleEditorProps> = {
	routes: ["AlertsCreate"],
	// A different rule or prefill source is a different draft, which remounts the surface.
	key: (route) => encodeJson(route.search),
	propsSchema: RuleEditorProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: breadcrumbsOf(false),
}

/** `/alerts/create`. */
export const page = defineNativePage("AlertsCreate", RuleEditorPage, ruleEditorPageSpec)
