// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { rulePageSpec } from "../../native/pages/alerts/rule"
import { fixtureRuleId, ruleIslandFixturePage } from "../../native/pages/alerts/rule/fixtures"
import { RULE_STATES, type RuleAnswers } from "../../native/pages/alerts/rule/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/alert-rule?item=<state>`: the alert rule page (Effect UI) inside the real shell, over
// fixtures. Every state its parity test draws: `loaded` is a healthy p95 rule, `firing` one with an
// open incident, `history` its History tab with times to acknowledge, `anomaly` an anomaly rule.

const ITEMS = [
	"loaded",
	"firing",
	"held",
	"disabled",
	"grouped",
	"raw-sql",
	"builder-query",
	"checks-more",
	"bucket",
	"signal-checks",
	"silenced",
	"silence-dialog",
	"analyst",
	"custom-range",
	"history",
	"history-fired",
	"history-empty",
	"anomaly",
	"checks-failed",
	"loading",
	"not-found",
] as const

const answersOf = (item: (typeof ITEMS)[number]): RuleAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(RULE_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): RuleAnswers => ({}),
	)

export const lab = nativeShellLab("Alert rule", {
	path: "/lab/alert-rule",
	items: ITEMS,
	// The shell's route; each item's page reads its own rule and search from its props.
	route: AppRoute.AlertRule({ ruleId: fixtureRuleId({}), search: {} }),
	orgId: "org_lab_alert_rule",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage("AlertRule", ruleIslandFixturePage(answers), {
			...rulePageSpec,
			props: (route, envelope) => ({
				ruleId: fixtureRuleId(answers),
				search: answers.search ?? route.search,
				...envelope,
				// The viewer reads their grants from the session, as with Clerk.
				context: { ...envelope.context, requiresSession: true },
			}),
		})
	},
})
