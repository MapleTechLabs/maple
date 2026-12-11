// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../island"
import { ruleEditorPageSpec } from "../../pages/alerts/rule-editor"
import { ruleEditorIslandFixturePage } from "../../pages/alerts/rule-editor/fixtures"
import { EDITOR_STATES, type EditorAnswers } from "../../pages/alerts/rule-editor/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/rule-editor?item=<state>`: the alert rule editor (Effect UI) inside the real shell, over
// fixtures. Every state its parity test draws: `edit` is a saved two-tier error rate rule,
// `edit-open` the same with every card open (a tier's chain picker), `new` a blank new rule,
// `anomaly-new` / `edit-anomaly-scoped` / `edit-anomaly-default` anomaly rules.

const ITEMS = [
	"edit",
	"edit-open",
	"edit-changed",
	"new",
	"new-templates",
	"template",
	"service-prefill",
	"missing-rule",
	"dashboard-failed",
	"new-default-destination",
	"critical-tier",
	"critical-values",
	"anomaly-new",
	"edit-anomaly-scoped",
	"edit-anomaly-default",
	"raw-sql",
	"raw-sql-collapsed",
	"sql-kind",
	"builtin-kind",
	"split-no-data",
	"split-no-data-services",
	"save-blocked",
	"touched-name",
	"many-issues",
	"saving",
	"dry-run",
	"dry-run-healthy",
	"dry-run-skipped",
	"testing",
	"details-open",
	"notes-open",
	"edit-preview-failed",
	"edit-preview-loading",
	"new-chart-loading",
	"edit-chains-failed",
	"analyst",
	"engineer",
	"loading",
	"load-failed",
	"unreadable",
] as const

const answersOf = (item: (typeof ITEMS)[number]): EditorAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(EDITOR_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): EditorAnswers => ({}),
	)

export const lab = nativeShellLab("Rule editor", {
	path: "/lab/rule-editor",
	items: ITEMS,
	route: AppRoute.AlertsCreate({ search: {} }),
	orgId: "org_lab_rule_editor",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage("AlertsCreate", ruleEditorIslandFixturePage(answers), {
			...ruleEditorPageSpec,
			props: (_route, envelope) => ({
				search: answers.search ?? {},
				...envelope,
				// The viewer reads their grants from the session, as with Clerk.
				context: { ...envelope.context, requiresSession: true },
			}),
		})
	},
})
