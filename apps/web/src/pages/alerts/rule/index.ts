// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { RulePage, RuleProps } from "./RulePage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const rulePageSpec: NativePageSpec<"AlertRule", RuleProps> = {
	routes: ["AlertRule"],
	// One instance per rule; the tab and window are search.
	key: (route) => route.ruleId,
	propsSchema: RuleProps,
	props: (route, envelope) => ({ ruleId: route.ruleId, search: route.search, ...envelope }),
	breadcrumbs: [
		{ label: "Alerts", href: "/alerts" },
		{ label: "Rules", href: "/alerts/rules" },
		{ label: "Loading…" },
	],
}

/** `/alerts/rules/$ruleId`. */
export const page = defineNativePage("AlertRule", RulePage, rulePageSpec)
