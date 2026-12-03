// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { issuesPageSpec } from "../../native/pages/code-review/issues"
import { issuesIslandFixturePage } from "../../native/pages/code-review/issues/fixtures"
import { ISSUES_STATES, type IssuesAnswers } from "../../native/pages/code-review/issues/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/code-review-issues?item=<state>`: the Code Review Issues tab (Effect UI) inside the real
// shell, over the states its parity baselines are drawn from.

const ITEMS = [
	"loaded",
	"filtered",
	"more",
	"capped",
	"review-open",
	"empty",
	"empty-filtered",
	"loading",
	"error",
] as const

const answersOf = (item: (typeof ITEMS)[number]): IssuesAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(ISSUES_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): IssuesAnswers => ({}),
	)

export const lab = nativeShellLab("Code Review issues", {
	path: "/lab/code-review-issues",
	items: ITEMS,
	route: AppRoute.CodeReviewIssues({ search: {} }),
	orgId: "org_acme",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage("CodeReviewIssues", issuesIslandFixturePage(answers), {
			...issuesPageSpec,
			props: (_route, envelope) => ({ search: answers.search ?? {}, ...envelope }),
		})
	},
})
