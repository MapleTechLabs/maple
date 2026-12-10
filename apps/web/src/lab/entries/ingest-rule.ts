// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { ingestRuleLabPage, ingestRuleState } from "./ingest-rules"

// `/lab/ingest-rule?item=<state>`: the ingest rule editor (Effect UI) building a parse rule over
// fixture logs: JSON with severity, grok on access logs, and several steps.

const ITEMS = ["parse-json", "parse-grok", "parse-steps"] as const

export const lab = nativeShellLab("Ingest rule editor", {
	path: "/lab/ingest-rule",
	items: ITEMS,
	route: AppRoute.IngestRuleNew({ search: { template: "parse-json-logs" } }),
	orgId: "org_lab",
	page: (item) => ingestRuleLabPage(ingestRuleState(item)),
})
