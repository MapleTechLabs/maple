// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../island"
import { analyticsPageSpec } from "../../pages/code-review/analytics"
import { analyticsIslandFixturePage } from "../../pages/code-review/analytics/fixtures"
import { ANALYTICS_STATES, type AnalyticsAnswers } from "../../pages/code-review/analytics/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/code-review-analytics?item=<state>`: the Code Review Analytics tab (Effect UI) inside the real
// shell, over the states its parity baselines are drawn from, and the review opportunity's states.

const ITEMS = [
	"loaded",
	"filtered",
	"custom-range",
	"empty",
	"empty-filtered",
	"loading",
	"error",
	"github-failed",
	"empty-no-activity",
	"empty-not-connected",
	"empty-opportunity",
	"opportunity",
	"opportunity-trial",
	"opportunity-saving",
	"opportunity-failed",
] as const

const answersOf = (item: (typeof ITEMS)[number]): AnalyticsAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(ANALYTICS_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): AnalyticsAnswers => ({}),
	)

export const lab = nativeShellLab("Code Review analytics", {
	path: "/lab/code-review-analytics",
	items: ITEMS,
	route: AppRoute.CodeReview({ search: {} }),
	orgId: "org_acme",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage("CodeReviewAnalytics", analyticsIslandFixturePage(answers), {
			...analyticsPageSpec,
			props: (_route, envelope) => ({
				search: answers.search ?? {},
				...envelope,
				context: {
					...envelope.context,
					aiCardGate: answers.aiCardGate ?? envelope.context.aiCardGate,
				},
			}),
		})
	},
})
