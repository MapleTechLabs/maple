// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { pullRequestsPageSpec } from "../../native/pages/code-review/pull-requests"
import { pullRequestsIslandFixturePage } from "../../native/pages/code-review/pull-requests/fixtures"
import {
	PULL_REQUESTS_STATES,
	type PullRequestsAnswers,
} from "../../native/pages/code-review/pull-requests/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/code-review-issues?item=<state>`: the Code Review Pull requests tab (Effect UI) inside the real
// shell, over the states its parity baselines are drawn from.

const ITEMS = [
	"loaded",
	"settled",
	"sorted",
	"filtered",
	"more",
	"capped",
	"ai-card",
	"review-open",
	"empty",
	"empty-filtered",
	"loading",
	"error",
] as const

const answersOf = (item: (typeof ITEMS)[number]): PullRequestsAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(PULL_REQUESTS_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): PullRequestsAnswers => ({}),
	)

export const lab = nativeShellLab("Code Review pull requests", {
	path: "/lab/code-review-issues",
	items: ITEMS,
	route: AppRoute.CodeReviewPullRequests({ search: {} }),
	orgId: "org_acme",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage("CodeReviewPullRequests", pullRequestsIslandFixturePage(answers), {
			...pullRequestsPageSpec,
			props: (_route, envelope) => ({ search: answers.search ?? {}, ...envelope }),
		})
	},
})
