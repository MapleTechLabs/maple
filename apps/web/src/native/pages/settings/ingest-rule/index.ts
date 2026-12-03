// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { ingestRuleBreadcrumbs, IngestRulePage } from "./IngestRulePage"
import { IngestRuleProps } from "./model"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const ingestRulePageSpec: NativePageSpec<"IngestRuleNew" | "IngestRule", IngestRuleProps> = {
	routes: ["IngestRuleNew", "IngestRule"],
	// One instance per rule, or per new rule's template or suggestion.
	key: (route) =>
		route._tag === "IngestRule"
			? route.ruleId
			: `new:${route.search.template ?? ""}:${route.search.service ?? ""}:${route.search.level ?? ""}:${route.search.span ?? ""}:${route.search.keep ?? ""}`,
	propsSchema: IngestRuleProps,
	props: (route, envelope) =>
		route._tag === "IngestRule"
			? { ruleId: route.ruleId, search: {}, ...envelope }
			: { ruleId: null, search: route.search, ...envelope },
	breadcrumbs: ingestRuleBreadcrumbs,
}

/** `/settings/ingestion/rules/new` and `/settings/ingestion/rules/:id`. */
export const page = defineNativePage("IngestRuleEditor", IngestRulePage, ingestRulePageSpec)
