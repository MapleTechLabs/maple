// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { ingestRulePageSpec } from "../../native/pages/settings/ingest-rule"
import { DROP_DEBUG } from "../../native/pages/settings/ingest-rule/fixture-rules"
import {
	type IngestRuleAnswers,
	ingestRuleIslandFixturePage,
} from "../../native/pages/settings/ingest-rule/fixtures"
import { INGEST_RULE_STATES } from "../../native/pages/settings/ingest-rule/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/ingest-rules?item=<state>`: the ingest rule editor (Effect UI) inside the real shell, over the
// answers its parity baselines are drawn from: a saved rule's Impact panel (drop, sampling, redact,
// idle, a week) and a new rule's 24 hour estimate. The Ingestion tab's rule list is in
// `/lab/settings-native-ingestion`.

const ITEMS = [
	"rule",
	"rule-sampled",
	"rule-redact",
	"rule-empty",
	"new-drop",
	"new-sampled",
	"rule-week",
] as const

/** One of the parity states by name, shared with the parse lab. */
export const ingestRuleState = (name: string): IngestRuleAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(INGEST_RULE_STATES, ([state]) => state === name),
			([, answers]) => answers,
		),
		(): IngestRuleAnswers => ({}),
	)

/** The editor on `answers`, mounted as the root mounts it. */
export const ingestRuleLabPage = (answers: IngestRuleAnswers) =>
	defineNativePage("IngestRuleEditor", ingestRuleIslandFixturePage(answers), {
		...ingestRulePageSpec,
		props: (_route, envelope) => ({
			ruleId: answers.ruleId ?? null,
			search: answers.search ?? {},
			...envelope,
		}),
	})

export const lab = nativeShellLab("Ingest rules", {
	path: "/lab/ingest-rules",
	items: ITEMS,
	route: AppRoute.IngestRule({ ruleId: DROP_DEBUG.id }),
	orgId: "org_lab",
	page: (item) => ingestRuleLabPage(ingestRuleState(item)),
})
